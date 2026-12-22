// Session switch performance harness (Playwright + dev/prod app).
//
// Usage:
//   node tests/session-switch-perf-test.mjs [--runs=30] [--suite=core] [--mode=dev] [--out=file.json]
//
// Defaults to Vite dev server on 5173 + local backend on 8788 (isolated temp data/agent dirs).
// Only spawns/kills its own child processes and never touches the global :8787 service.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { portUp } from "./lib/port-utils.mjs";

if (!CHROME_PATH) {
	console.log("SKIP: 未找到 Chrome 可执行文件");
	process.exit(0);
}

const REPO = fileURLToPath(new URL("../", import.meta.url));
const argv = Object.fromEntries(
	process.argv.slice(2).map((arg) => {
		const [k, ...rest] = arg.replace(/^--/, "").split("=");
		return [k, rest.length ? rest.join("=") : "true"];
	}),
);
const RUNS = Number(argv.runs || 10);
const SUITE = argv.suite || "core";
const MODE = argv.mode || "dev";
const OUT = argv.out || "";
const SERVER_PORT = MODE === "dev" ? 8788 : Number(argv.port || 8977);
const WEB_PORT = MODE === "dev" ? 5173 : SERVER_PORT;
const ORIGIN = `http://127.0.0.1:${WEB_PORT}`;

const base = mkdtempSync(join(tmpdir(), "pi-switch-perf-"));
const WORK = join(base, "work");
const DATA = join(base, "data");
const AGENT = join(base, "agent");
const SESSIONS = join(AGENT, "sessions");
mkdirSync(WORK, { recursive: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(SESSIONS, { recursive: true });

const children = [];
let browser = null;

function killTree(child) {
	if (!child || child.exitCode !== null) return;
	try {
		if (process.platform === "win32") {
			execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
		} else {
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch {
				child.kill("SIGTERM");
			}
		}
	} catch {
		/* already gone */
	}
}

function cleanup() {
	try {
		browser?.close();
	} catch {}
	browser = null;
	for (const c of children) killTree(c);
	children.length = 0;
	try {
		rmSync(base, { recursive: true, force: true });
	} catch {}
}

process.on("exit", cleanup);
process.on("SIGINT", () => {
	cleanup();
	process.exit(130);
});

async function waitPort(port, timeoutMs = 30000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (await portUp(port)) return;
		await sleep(150);
	}
	throw new Error(`port ${port} did not open in ${timeoutMs}ms`);
}

function spawnChecked(label, cmd, args, env) {
	const child = spawn(cmd, args, { cwd: REPO, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let log = "";
	child.stdout?.on("data", (d) => {
		log = (log + d.toString()).slice(-4000);
	});
	child.stderr?.on("data", (d) => {
		log = (log + d.toString()).slice(-4000);
	});
	child.once("exit", (code) => {
		if (code && code !== 0) console.error(`[${label}] exited ${code}\n${log}`);
	});
	children.push(child);
	return child;
}

// ---------- synthetic session builder ----------

function makeMessageEntry(id, parentId, message) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(1722700800000 + Number(id.replace(/\D/g, "")) * 1000).toISOString(),
		message,
	};
}

function codeBlock(n, lines = 18) {
	return (
		"```ts\n" +
		Array.from({ length: lines }, (_, i) => `export const v${n}_${i} = ${i}; // code-${n}-${i}`).join("\n") +
		"\n```"
	);
}

function richMarkdown(turn, heavy) {
	if (!heavy) {
		return `answer-${turn}-end\n\n- item ${turn}.1\n- item ${turn}.2\n\n\`inline-${turn}\` and **bold-${turn}**`;
	}
	return [
		`## Analysis ${turn}`,
		`answer-${turn}-end`,
		"",
		"| col A | col B | col C |",
		"| --- | --- | --- |",
		Array.from({ length: 6 }, (_, i) => `| r${turn}-${i} | value-${i} | ${i * i} |`).join("\n"),
		"",
		codeBlock(turn, 24),
		"",
		`Formula: $$x_${turn} = \\sum_{i=1}^{n} i^2$$`,
		"",
		`> quote ${turn}\n\nMore prose ${"lorem ipsum ".repeat(20)}`,
	].join("\n");
}

/**
 * Seed one synthetic session. totalTurns = user/assistant turn pairs.
 * heavy adds tables/code/math/tool calls + long tool output.
 */
function seedSession({ id, title, turns, heavy = false, singleTurn = false, targetBytes = 0 }) {
	const file = join(SESSIONS, `2026-08-04T00-00-00-000Z_${id}.jsonl`);
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id,
			timestamp: "2026-08-04T00:00:00.000Z",
			cwd: WORK,
		}),
	];
	let parentId = null;
	const push = (message) => {
		sequence += 1;
		const eid = `m${sequence}`;
		lines.push(JSON.stringify(makeMessageEntry(eid, parentId, message)));
		parentId = eid;
	};
	let sequence = 0;
	const pushEntry = (message) => push(message);
	if (singleTurn) {
		pushEntry({
			role: "user",
			content: [{ type: "text", text: `${title} question-0-end` }],
			timestamp: 1722700800000,
		});
		const blocks = [];
		for (let i = 0; i < 48; i++) {
			if (i % 3 === 0) {
				blocks.push({
					type: "toolCall",
					id: `call-${id}-${i}`,
					name: "bash",
					arguments: { command: `echo tool-${i}` },
				});
			} else if (i % 3 === 1) {
				blocks.push({ type: "text", text: `segment-${i}-${title}\n\n${codeBlock(i, 12)}` });
			} else {
				blocks.push({ type: "thinking", thinking: `reasoning-${i} `.repeat(20) });
			}
		}
		// Provide matching tool results right after the assistant message so it is not dangling.
		pushEntry({
			role: "assistant",
			content: blocks,
			api: "openai-completions",
			provider: "perf",
			model: "perf-mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1722700801000,
		});
		for (let i = 0; i < 48; i += 3) {
			pushEntry({
				role: "toolResult",
				toolCallId: `call-${id}-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `tool-output-${i} ` + "x".repeat(200) }],
				isError: false,
				timestamp: 1722700802000 + i,
			});
		}
	} else if (targetBytes > 0) {
		// Spread the target bytes over many turns (each text block under serialize cap)
		// so the snapshot itself is genuinely MB-scale, not one truncated block.
		const perTurn = 48 * 1024;
		const turnsCount = Math.max(turns, Math.ceil(targetBytes / perTurn));
		for (let t = 0; t < turnsCount; t++) {
			pushEntry({
				role: "user",
				content: [{ type: "text", text: `${title} question-${t}-end` }],
				timestamp: 1722700800000 + t * 2000,
			});
			const unit = `answer-${t}-end\n\n` + codeBlock(t, 12) + "\n\n";
			const approx = Math.min(120000, Math.max(8000, Math.floor(perTurn * 0.92)));
			const text = unit.repeat(Math.max(1, Math.ceil(approx / (unit.length + 2)))) + `tail-${t}-end`;
			pushEntry({
				role: "assistant",
				content: [{ type: "text", text }],
				api: "openai-completions",
				provider: "perf",
				model: "perf-mock",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1722700801000 + t * 2000,
			});
		}
	} else {
		for (let t = 0; t < turns; t++) {
			pushEntry({
				role: "user",
				content: [{ type: "text", text: `${title} question-${t}-end` }],
				timestamp: 1722700800000 + t * 2000,
			});
			const assistantContent = [];
			if (heavy) {
				const callId = `call-${id}-${t}`;
				assistantContent.push({
					type: "toolCall",
					id: callId,
					name: "bash",
					arguments: { command: `echo heavy-${t}` },
				});
				pushEntry({
					role: "assistant",
					content: assistantContent,
					api: "openai-completions",
					provider: "perf",
					model: "perf-mock",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 1722700801000 + t * 2000,
				});
				pushEntry({
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `output-${t}-` + "y".repeat(600) }],
					isError: false,
					timestamp: 1722700801500 + t * 2000,
				});
				pushEntry({
					role: "assistant",
					content: [{ type: "text", text: richMarkdown(t, true) }],
					api: "openai-completions",
					provider: "perf",
					model: "perf-mock",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1722700801800 + t * 2000,
				});
			} else {
				pushEntry({
					role: "assistant",
					content: [{ type: "text", text: richMarkdown(t, false) }],
					api: "openai-completions",
					provider: "perf",
					model: "perf-mock",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1722700801000 + t * 2000,
				});
			}
		}
	}
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return { id, title, file, bytes: readFileSync(file).length };
}

const suiteDefinitions = {
	core: () => [
		seedSession({ id: "perf-other", title: "PERF-other-small", turns: 2 }),
		seedSession({ id: "perf-normal", title: "PERF-normal-12", turns: 6 }),
		seedSession({ id: "perf-medium", title: "PERF-medium-76", turns: 38 }),
		seedSession({ id: "perf-long", title: "PERF-long-130", turns: 65 }),
		seedSession({ id: "perf-heavy", title: "PERF-heavy-60", turns: 15, heavy: true }),
	],
	large: () => [
		seedSession({ id: "perf-large-other", title: "PERF-large-other", turns: 2 }),
		seedSession({ id: "perf-5mb", title: "PERF-large-5MB", turns: 4, targetBytes: 5 * 1024 * 1024 }),
		seedSession({ id: "perf-10mb", title: "PERF-large-10MB", turns: 4, targetBytes: 10 * 1024 * 1024 }),
		seedSession({ id: "perf-20mb", title: "PERF-large-20MB", turns: 4, targetBytes: 20 * 1024 * 1024 }),
	],
	single: () => [
		seedSession({ id: "perf-plain", title: "PERF-plain-small", turns: 2 }),
		seedSession({ id: "perf-single", title: "PERF-single-long", turns: 1, singleTurn: true }),
	],
	rapid: () => [
		seedSession({ id: "perf-rapid-other", title: "PERF-rapid-other", turns: 4 }),
		seedSession({ id: "perf-rapid-a", title: "PERF-rapid-a", turns: 30 }),
		seedSession({ id: "perf-rapid-b", title: "PERF-rapid-b", turns: 30, heavy: true }),
		seedSession({ id: "perf-rapid-c", title: "PERF-rapid-c", turns: 45 }),
	],
	memory: () => [
		seedSession({ id: "perf-mem-other", title: "PERF-mem-other", turns: 3 }),
		seedSession({ id: "perf-mem-normal", title: "PERF-mem-normal", turns: 6 }),
		seedSession({ id: "perf-mem-medium", title: "PERF-mem-medium", turns: 38 }),
		seedSession({ id: "perf-mem-heavy", title: "PERF-mem-heavy", turns: 12, heavy: true }),
	],
};

const seeded = (suiteDefinitions[SUITE] || suiteDefinitions.core)();
const other = seeded[0];
const targets = seeded.slice(1);

// ---------- start app ----------

async function startApp() {
	for (const port of MODE === "dev" ? [SERVER_PORT, WEB_PORT] : [SERVER_PORT]) {
		if (await portUp(port)) throw new Error(`port ${port} is already in use — refusing to kill unknown process`);
	}
	if (MODE === "prod") {
		execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "web/vite.config.ts"], {
			cwd: REPO,
			stdio: "ignore",
		});
		execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.server.json"], {
			cwd: REPO,
			stdio: "ignore",
		});
	}
	const env = {
		PI_WEB_PORT: String(SERVER_PORT),
		PI_WEB_CWD: WORK,
		PI_WEB_DATA_DIR: DATA,
		PI_CODING_AGENT_DIR: AGENT,
		PI_CODING_AGENT_SESSION_DIR: SESSIONS,
		PI_WEB_ALLOW_ORIGINS: `http://localhost:${WEB_PORT},http://127.0.0.1:${WEB_PORT}`,
	};
	if (MODE === "dev") {
		spawnChecked("server", process.execPath, ["--import", "tsx", "server/index.ts"], env);
		spawnChecked(
			"vite",
			process.execPath,
			[
				"node_modules/vite/bin/vite.js",
				"--config",
				"web/vite.config.ts",
				"--host",
				"127.0.0.1",
				"--port",
				String(WEB_PORT),
				"--strictPort",
			],
			{ ...env, NODE_OPTIONS: "--dns-result-order=ipv4first" },
		);
		await waitPort(SERVER_PORT);
		await waitPort(WEB_PORT);
	} else {
		spawnChecked("server", process.execPath, ["dist/server/index.js"], env);
		await waitPort(SERVER_PORT);
	}
}

function quantile(values, q) {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	return sorted[idx];
}

function stats(values) {
	const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
	if (!nums.length) return null;
	return {
		n: nums.length,
		p50: Number(quantile(nums, 0.5)?.toFixed(2)),
		p95: Number(quantile(nums, 0.95)?.toFixed(2)),
		max: Number(Math.max(...nums).toFixed(2)),
		avg: Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)),
	};
}

async function sessionRow(page, title) {
	const row = page.locator(".panel-left .session-item", { hasText: title }).first();
	if (await row.count()) return row;
	// 展开“显示更多”直到目标出现。
	for (let i = 0; i < 4; i++) {
		const more = page.locator(".panel-left .lp-tree-more").first();
		if (!(await more.count())) break;
		await more.click().catch(() => {});
		await sleep(100);
		if (await row.count()) return row;
	}
	return row;
}

async function clickAndWaitTrace(page, target, beforeLogCount, measureFeedback = false) {
	const row = await sessionRow(page, target.title);
	await row.waitFor({ state: "visible", timeout: 15000 });
	let feedback = null;
	if (measureFeedback) {
		feedback = await row.evaluate(
			(el) =>
				new Promise((resolve) => {
					const t0 = performance.now();
					let settled = false;
					const finish = (pending) => {
						if (settled) return;
						settled = true;
						observer.disconnect();
						clearTimeout(timer);
						resolve({
							pending: !!pending,
							pendingTitle: pending?.querySelector(".session-title")?.textContent ?? null,
							ms: performance.now() - t0,
						});
					};
					const check = () => {
						const pending = document.querySelector(".panel-left .session-item.pending");
						if (pending) finish(pending);
					};
					const observer = new MutationObserver(check);
					observer.observe(document.body, {
						subtree: true,
						childList: true,
						attributes: true,
						attributeFilter: ["class"],
					});
					const timer = setTimeout(() => finish(null), 50);
					el.click();
					check();
				}),
		);
	} else {
		await row.click();
	}
	await page.waitForFunction(
		(n) => (window.__ccuiPerfCount ?? window.__ccuiPerfLogs?.length ?? 0) > n,
		beforeLogCount,
		{ timeout: 15000 },
	);
	const raw = await page.evaluate(() => window.__ccuiPerfLogs?.at(-1) ?? null);
	const snap = await page.evaluate(() => ({
		stats: window.__ccuiMarkdownCacheStats ?? null,
		mountedMessages: document.querySelectorAll(".messages [data-msg-id]").length,
		domNodes: document.querySelectorAll(".messages *").length,
		wsSent: window.__wsSentTypes ?? {},
	}));
	return {
		log: raw ? JSON.parse(raw) : null,
		feedback,
		stats: snap.stats,
		mountedMessages: snap.mountedMessages,
		domNodes: snap.domNodes,
		wsSent: snap.wsSent,
	};
}

async function waitIdle(_page) {
	await sleep(40);
}

function cacheHitDelta(before, after) {
	if (!after) return null;
	const hits = Math.max(0, (after.hits ?? 0) - (before?.hits ?? 0));
	const misses = Math.max(0, (after.misses ?? 0) - (before?.misses ?? 0));
	const total = hits + misses;
	return { hits, misses, hitRate: total > 0 ? hits / total : null };
}

function combineDelta(prev, next) {
	if (!prev || !next) return null;
	const hits = prev.hits + next.hits;
	const misses = prev.misses + next.misses;
	const total = hits + misses;
	return { hits, misses, hitRate: total > 0 ? hits / total : null };
}

async function main() {
	await startApp();
	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
	const page = await context.newPage();
	const pageErrors = [];
	page.on("pageerror", (e) => {
		console.error("PAGEERROR:", e.message);
		pageErrors.push(`pageerror: ${e.message}`);
	});
	page.on("console", (m) => {
		if (m.type() === "error") {
			// 既有 dev-only React 警告（PlainCodeBlock 高亮子节点 key），与切换性能无关。
			if (m.text().includes('Each child in a list should have a unique "key" prop')) return;
			console.error("CONSOLE ERROR:", m.text());
			pageErrors.push(`console: ${m.text()}`);
		}
	});
	await page.addInitScript(() => {
		try {
			localStorage.setItem("ccui:perf-switch", "1");
		} catch {}
		window.__CCUI_SWITCH_PERF__ = true;
		// 统计 WS 发出的消息类型（确认切换期间不会触发 LSP 探测）。
		window.__wsSentTypes = {};
		const OrigWS = window.WebSocket;
		window.WebSocket = class extends OrigWS {
			send(data) {
				try {
					const msg = JSON.parse(String(data));
					if (msg?.type) window.__wsSentTypes[msg.type] = (window.__wsSentTypes[msg.type] ?? 0) + 1;
				} catch {}
				return super.send(data);
			}
		};
	});
	await page.goto(`${ORIGIN}/?perf=1`, { waitUntil: "domcontentloaded" });
	// Wait for history list of our seeded sessions (also proves WS hello/snapshot completed).
	await page.waitForFunction(() => document.querySelectorAll(".panel-left .session-item").length > 0, {
		timeout: 30000,
	});
	if (!(await sessionRow(page, other.title)).count()) {
		throw new Error("seeded sessions not visible in history list");
	}

	const runtime = {
		logs: await page.evaluate(() => window.__ccuiPerfCount ?? window.__ccuiPerfLogs?.length ?? 0),
		cache: await page.evaluate(() => window.__ccuiMarkdownCacheStats ?? null),
	};
	const doClick = async (target, measureFeedback = false) => {
		const beforeCache = runtime.cache;
		const res = await clickAndWaitTrace(page, target, runtime.logs, measureFeedback);
		runtime.logs = await page.evaluate(() => window.__ccuiPerfCount ?? window.__ccuiPerfLogs?.length ?? 0);
		runtime.cache = res.stats ?? runtime.cache;
		const wsSent = res.wsSent ?? {};
		return { ...res, cacheDelta: cacheHitDelta(beforeCache, res.stats), wsSent };
	};

	if (SUITE === "rapid") {
		await runRapid(page, doClick, pageErrors);
		return;
	}
	if (SUITE === "memory") {
		const mem = await runMemory(page, context, doClick);
		await finish(page, pageErrors, { memory: mem });
		return;
	}

	// Prime: open/close each seeded session once (warming server caches/plugin state), then settle.
	const primeLogs = new Map();
	for (const s of seeded) {
		const res = await doClick(s);
		runtime.logs = await page.evaluate(() => window.__ccuiPerfCount ?? window.__ccuiPerfLogs?.length ?? 0);
		if (!res.log) throw new Error(`no perf trace after priming ${s.title}`);
		primeLogs.set(s.title, res);
		await waitIdle(page);
	}
	if (seeded.at(-1)?.title !== other.title) {
		await doClick(other);
		await waitIdle(page);
	}
	// Extra warmup: let dev-mode JIT and V8 heap thresholds stabilize before sampling.
	const warmup = Number(argv.warmup ?? 5);
	for (let i = 0; i < warmup; i++) {
		for (const target of targets) {
			await doClick(target);
			await waitIdle(page);
			await doClick(other);
			await waitIdle(page);
		}
	}
	// Warmup ends on other, which is the baseline before every measured target switch.
	const results = {};
	const lspBefore = await page.evaluate(() => window.__wsSentTypes?.check_lsp_availability ?? 0);
	for (const target of targets) {
		const first = primeLogs.get(target.title);
		const warm = [];
		const warmExtras = [];
		for (let i = 0; i < RUNS; i++) {
			const res = await doClick(target, true);
			if (res.log) {
				warm.push(res.log);
				warmExtras.push({
					feedback: res.feedback,
					cacheDelta: res.cacheDelta,
					mountedMessages: res.mountedMessages,
					domNodes: res.domNodes,
				});
			}
			await waitIdle(page);
			await doClick(other);
			await waitIdle(page);
		}
		const get = (pick) => warm.map(pick).filter((v) => typeof v === "number");
		const getExtra = (pick) => warmExtras.map(pick).filter((v) => typeof v === "number");
		const firstLog = first?.log;
		const firstExtra = first;
		const cacheAll = warmExtras.reduce(
			(acc, e) => combineDelta(e.cacheDelta, acc ?? { hits: 0, misses: 0, hitRate: null }),
			null,
		);
		const thresholds = {
			"PERF-normal-12": 100,
			"PERF-medium-76": 150,
			"PERF-long-130": 200,
			"PERF-heavy-60": 150,
			"PERF-plain-small": 100,
			"PERF-single-long": 300,
			"PERF-large-5MB": 500,
			"PERF-large-10MB": 800,
			"PERF-large-20MB": 1500,
		};
		const threshold = thresholds[target.title] ?? 300;
		const repeatP95 = Number(
			quantile(
				get((l) => l.clientMs?.clickToPaint),
				0.95,
			)?.toFixed(2),
		);
		const feedbackP95 = Number(
			quantile(
				getExtra((e) => e.feedback?.ms),
				0.95,
			)?.toFixed(2),
		);
		const allPending = warmExtras.every((e) => e.feedback?.pending);
		const result = {
			fileBytes: target.bytes,
			messages: firstLog?.metrics?.messageCount ?? null,
			markdownChars: firstLog?.metrics?.markdownChars ?? null,
			firstSwitch: firstLog
				? {
						clickToPaintMs: firstLog.clientMs?.clickToPaint,
						screenFilledMs: firstLog.clientMs?.clickToScreenFilled,
						firstScreenFilled: firstLog.metrics?.firstScreenFilled,
						contentHeight: firstLog.metrics?.contentHeight,
						visibleHeight: firstLog.metrics?.visibleHeight,
						fillRatio: firstLog.metrics?.firstScreenFillRatio,
						sendToPaintMs: firstLog.clientMs?.sendToPaint,
						receiveToCommitMs: firstLog.clientMs?.receiveToCommit,
						commitToPaintMs: firstLog.clientMs?.commitToPaint,
						serverTotalMs: firstLog.server?.totalMs,
						serverReadyMs: firstLog.server?.readyMs,
						serverEmitMs: firstLog.server?.emitMs,
						mountedMessages: firstExtra?.mountedMessages ?? firstLog.metrics?.mountedMessages,
						domNodes: firstExtra?.domNodes ?? null,
						cacheHitRate: firstExtra?.cacheDelta?.hitRate ?? null,
						longTaskMaxMs: firstLog.metrics?.longTaskMaxMs,
					}
				: null,
			repeatSwitch: {
				clickToPaintMs: stats(get((l) => l.clientMs?.clickToPaint)),
				screenFilledMs: stats(get((l) => l.clientMs?.clickToScreenFilled)),
				sendToScreenFilledMs: stats(get((l) => l.clientMs?.sendToScreenFilled)),
				firstScreenFilledAll: warm.every((l) => l.metrics?.firstScreenFilled === true),
				firstScreenFillRatio: stats(get((l) => l.metrics?.firstScreenFillRatio)),
				sendToPaintMs: stats(get((l) => l.clientMs?.sendToPaint)),
				sendToReceiveMs: stats(get((l) => l.clientMs?.sendToReceive)),
				receiveToPaintMs: stats(warm.map((l) => (l.clientMs?.receiveToCommit ?? 0) + (l.clientMs?.commitToPaint ?? 0))),
				receiveToCommitMs: stats(get((l) => l.clientMs?.receiveToCommit)),
				commitToPaintMs: stats(get((l) => l.clientMs?.commitToPaint)),
				serverTotalMs: stats(get((l) => l.server?.totalMs)),
				serverReadyMs: stats(get((l) => l.server?.readyMs)),
				serverEmitMs: stats(get((l) => l.server?.emitMs)),
				longTasks: stats(get((l) => l.metrics?.longTaskCount)),
				longTaskMaxMs: stats(get((l) => l.metrics?.longTaskMaxMs)),
				mountedMessages: stats(get((l) => l.metrics?.mountedMessages)),
				domNodes: stats(warmExtras.map((e) => e.domNodes)),
				feedbackMs: stats(warmExtras.map((e) => e.feedback?.ms)),
				feedbackPendingAll: allPending,
				cacheHitRate: stats(warmExtras.map((e) => e.cacheDelta?.hitRate)),
				cacheTotals: cacheAll
					? {
							hits: cacheAll.hits,
							misses: cacheAll.misses,
							hitRate: cacheAll.hitRate,
							entries: runtime.cache?.entries ?? null,
							estimatedBytes: runtime.cache?.estimatedBytes ?? null,
							evictions: runtime.cache?.evictions ?? null,
						}
					: null,
				samples: warm.map((l) => ({
					clickToPaintMs: l.clientMs?.clickToPaint ?? null,
					screenFilledMs: l.clientMs?.clickToScreenFilled ?? null,
					receiveToCommitMs: l.clientMs?.receiveToCommit ?? null,
					commitToPaintMs: l.clientMs?.commitToPaint ?? null,
					serverTotalMs: l.server?.totalMs ?? null,
					longTaskMaxMs: l.metrics?.longTaskMaxMs ?? null,
					firstScreenFilled: l.metrics?.firstScreenFilled ?? null,
				})),
			},
			assertions: {
				thresholdP95Ms: threshold,
				repeatP95Pass: repeatP95 <= threshold,
				feedbackP95Pass: feedbackP95 <= 32,
				feedbackPendingAll: allPending,
				firstScreenFilledAll: warm.every((l) => l.metrics?.firstScreenFilled === true),
			},
		};
		results[target.title] = result;
		console.log(`\n== ${target.title} (${(target.bytes / 1024).toFixed(0)} KB) ==`);
		console.log(
			JSON.stringify(
				{
					first: result.firstSwitch,
					repeat: result.repeatSwitch,
					assertions: result.assertions,
				},
				null,
				2,
			),
		);
	}
	const lspAfter = await page.evaluate(() => window.__wsSentTypes?.check_lsp_availability ?? 0);
	const lspProbes = lspAfter - lspBefore;
	for (const r of Object.values(results)) r.assertions.lspProbesZero = lspProbes === 0;
	console.log(`\nLSP probes during switches: ${lspProbes}`);
	await finish(page, pageErrors, results);
}

async function finish(_page, pageErrors, results) {
	if (pageErrors.length) console.error("PAGE ERRORS:", pageErrors.slice(0, 5));
	await browser.close();
	browser = null;
	const failed =
		Object.values(results).some(
			(r) =>
				r?.assertions &&
				(!r.assertions.repeatP95Pass ||
					!r.assertions.feedbackP95Pass ||
					!r.assertions.feedbackPendingAll ||
					r.assertions.firstScreenFilledAll === false ||
					r.assertions.lspProbesZero === false),
		) || pageErrors.length > 0;
	if (OUT) {
		writeFileSync(OUT, JSON.stringify({ mode: MODE, suite: SUITE, runs: RUNS, results, pageErrors }, null, 2), "utf8");
		console.log(`\nwrote ${OUT}`);
	}
	if (failed) process.exitCode = 1;
}

async function runRapid(page, doClick, pageErrors) {
	const [otherRow, a, b, c] = seeded;
	await doClick(otherRow);
	await waitIdle(page);
	// 点击 A 后立刻连续点击 B、C：验证每次点击的即时反馈与最终只显示 C。
	const clickEval = async (target) => {
		const row = await sessionRow(page, target.title);
		await row.waitFor({ state: "visible", timeout: 15000 });
		return row.evaluate(
			(el) =>
				new Promise((resolve) => {
					const t0 = performance.now();
					let settled = false;
					const finish = (pending) => {
						if (settled) return;
						settled = true;
						observer.disconnect();
						clearTimeout(timer);
						resolve({
							ms: performance.now() - t0,
							pendingCount: pending ? 1 : 0,
							pendingTitle: pending?.querySelector(".session-title")?.textContent ?? null,
						});
					};
					const check = () => {
						const pending = document.querySelector(".panel-left .session-item.pending");
						if (pending) finish(pending);
					};
					const observer = new MutationObserver(check);
					observer.observe(document.body, {
						subtree: true,
						childList: true,
						attributes: true,
						attributeFilter: ["class"],
					});
					const timer = setTimeout(() => finish(null), 50);
					el.click();
					check();
				}),
		);
	};
	const feedback = [];
	feedback.push(await clickEval(a));
	feedback.push(await clickEval(b));
	feedback.push(await clickEval(c));
	const targetText = c.title;
	await page.waitForFunction((text) => document.querySelector(".messages")?.textContent?.includes(text), targetText, {
		timeout: 15000,
	});
	await page.waitForFunction(() => document.querySelectorAll(".panel-left .session-item.pending").length === 0, null, {
		timeout: 15000,
	});
	await sleep(400);
	const state = await page.evaluate(() => ({
		hasC: document.querySelector(".messages")?.textContent?.includes("PERF-rapid-c"),
		hasPending: document.querySelectorAll(".panel-left .session-item.pending").length,
		active: document.querySelector(".panel-left .session-item.active .session-title")?.textContent ?? null,
		lastPerf: window.__ccuiLastSwitchPerf ? JSON.parse(JSON.stringify(window.__ccuiLastSwitchPerf)) : null,
		wsSent: window.__wsSentTypes ?? {},
	}));
	const passed = state.hasC && state.hasPending === 0 && state.active?.includes("PERF-rapid-c");
	const results = {
		rapid: {
			feedback,
			state,
			passed,
			lspProbesZero: (state.wsSent?.check_lsp_availability ?? 0) === 0,
		},
	};
	console.log("RAPID RESULT", JSON.stringify(results.rapid, null, 2));
	if (passed) {
		// reuse finish assertions shape
		results.rapid.assertions = {
			repeatP95Pass: true,
			feedbackP95Pass: feedback.every((f) => f.ms <= 32),
			feedbackPendingAll: feedback.every((f) => f.pendingCount > 0),
			firstScreenFilledAll: true,
			lspProbesZero: results.rapid.lspProbesZero,
		};
	} else {
		results.rapid.assertions = {
			repeatP95Pass: false,
			feedbackP95Pass: false,
			feedbackPendingAll: false,
			firstScreenFilledAll: false,
			lspProbesZero: false,
		};
	}
	await finish(page, pageErrors, results);
}

async function runMemory(page, context, doClick) {
	const cdp = await context.newCDPSession(page);
	await cdp.send("Performance.enable");
	const heap = async () => {
		const { metrics } = await cdp.send("Performance.getMetrics");
		const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
		return { jsHeapUsed: map.JSHeapUsedSize ?? null, nodes: map.Nodes ?? null };
	};
	const targets = seeded.slice(1);
	const samples = [{ step: 0, ...(await heap()) }];
	for (let i = 0; i < 100; i++) {
		await doClick(targets[i % targets.length]);
		await waitIdle(page);
		await doClick(seeded[0]);
		await waitIdle(page);
		if ((i + 1) % 10 === 0) {
			const h = await heap();
			const cache = await page.evaluate(() => window.__ccuiMarkdownCacheStats ?? null);
			samples.push({
				step: i + 1,
				...h,
				cacheEntries: cache?.entries ?? null,
				cacheBytes: cache?.estimatedBytes ?? null,
			});
		}
	}
	const cache = await page.evaluate(() => window.__ccuiMarkdownCacheStats ?? null);
	const start = samples[0]?.jsHeapUsed ?? 0;
	const end = samples.at(-1)?.jsHeapUsed ?? 0;
	const result = {
		samples,
		cache,
		startHeap: start,
		endHeap: end,
		heapGrowthBytes: end - start,
		cacheBounded: !!cache && cache.entries <= 200 && cache.estimatedBytes <= 32 * 1024 * 1024,
	};
	console.log("MEMORY RESULT", JSON.stringify(result, null, 2));
	result.assertions = {
		repeatP95Pass: result.cacheBounded,
		feedbackP95Pass: true,
		feedbackPendingAll: true,
		firstScreenFilledAll: true,
		lspProbesZero: true,
	};
	return result;
}

try {
	await main();
} catch (err) {
	console.error(err);
	process.exitCode = 1;
} finally {
	cleanup();
}
