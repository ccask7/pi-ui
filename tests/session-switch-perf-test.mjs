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
		const asstId = `m${sequence + 1}`;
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
		// A small visible tail plus a large body on the final turn; targetBytes targets JSONL size.
		const turnsCount = Math.max(1, turns);
		for (let t = 0; t < turnsCount; t++) {
			pushEntry({
				role: "user",
				content: [{ type: "text", text: `${title} question-${t}-end` }],
				timestamp: 1722700800000 + t * 2000,
			});
			const last = t === turnsCount - 1;
			let text;
			if (last) {
				const approx = Math.max(20000, targetBytes - lines.join("").length - 2000);
				const unit = `large-body-${t}-end\n\n` + codeBlock(t, 40) + "\n\n";
				text = unit.repeat(Math.max(1, Math.ceil(approx / (unit.length + 4))));
			} else {
				text = `answer-${t}-end`;
			}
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
		seedSession({ id: "perf-normal", title: "PERF-normal-12", turns: 6 }),
		seedSession({ id: "perf-medium", title: "PERF-medium-76", turns: 38 }),
		seedSession({ id: "perf-long", title: "PERF-long-130", turns: 65 }),
		seedSession({ id: "perf-heavy", title: "PERF-heavy-60", turns: 15, heavy: true }),
	],
	large: () => [
		seedSession({ id: "perf-5mb", title: "PERF-large-5MB", turns: 4, targetBytes: 5 * 1024 * 1024 }),
		seedSession({ id: "perf-10mb", title: "PERF-large-10MB", turns: 4, targetBytes: 10 * 1024 * 1024 }),
		seedSession({ id: "perf-20mb", title: "PERF-large-20MB", turns: 4, targetBytes: 20 * 1024 * 1024 }),
	],
	single: () => [
		seedSession({ id: "perf-single", title: "PERF-single-long", turns: 1, singleTurn: true }),
		seedSession({ id: "perf-plain", title: "PERF-plain-small", turns: 2 }),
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

async function clickAndWaitTrace(page, target, beforeLogCount) {
	const row = await sessionRow(page, target.title);
	await row.waitFor({ state: "visible", timeout: 15000 });
	const t0 = Date.now();
	await row.click();
	await page.waitForFunction((n) => (window.__ccuiPerfLogs?.length ?? 0) > n, beforeLogCount, { timeout: 15000 });
	const clickMs = Date.now() - t0;
	const raw = await page.evaluate(() => window.__ccuiPerfLogs?.at(-1) ?? null);
	const domNodes = await page.evaluate(() => document.querySelectorAll(".messages [data-msg-id]").length);
	return { log: raw ? JSON.parse(raw) : null, queryMs: clickMs, domNodes };
}

async function waitIdle(page) {
	await sleep(40);
}

async function main() {
	await startApp();
	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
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
	});
	await page.goto(`${ORIGIN}/?perf=1`, { waitUntil: "domcontentloaded" });
	// Wait for history list of our seeded sessions (also proves WS hello/snapshot completed).
	await page.waitForFunction(() => document.querySelectorAll(".panel-left .session-item").length > 0, {
		timeout: 30000,
	});
	if (!(await sessionRow(page, other.title)).count()) {
		throw new Error("seeded sessions not visible in history list");
	}

	// Prime: open/close each seeded session once (warming server caches/plugin state), then settle.
	let logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);
	for (const s of seeded) {
		const res = await clickAndWaitTrace(page, s, logs);
		logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);
		if (!res.log) throw new Error(`no perf trace after priming ${s.title}`);
		await waitIdle(page);
	}
	// Switch back to small other to start every measured target switch from the same baseline.
	await clickAndWaitTrace(page, other, logs);
	logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);

	const results = {};
	for (const target of targets) {
		const cold = await clickAndWaitTrace(page, target, logs);
		logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);
		await waitIdle(page);
		// go back to other (hot/cold irrelevant; resets view)
		await clickAndWaitTrace(page, other, logs);
		logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);
		await waitIdle(page);

		const coldLogs = [cold.log];
		const warmLogs = [];
		for (let i = 0; i < RUNS; i++) {
			const res = await clickAndWaitTrace(page, target, logs);
			logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);
			if (res.log) {
				warmLogs.push(res.log);
				coldLogs.push(res.log);
			}
			await waitIdle(page);
			await clickAndWaitTrace(page, other, logs);
			logs = await page.evaluate(() => window.__ccuiPerfLogs?.length ?? 0);
			await waitIdle(page);
		}
		const get = (pick) => coldLogs.map(pick).filter((v) => typeof v === "number");
		const first = warmLogs[0] || coldLogs[0];
		results[target.title] = {
			fileBytes: target.bytes,
			messages: first?.metrics?.messageCount ?? null,
			markdownChars: first?.metrics?.markdownChars ?? null,
			mountedMessages: first?.metrics?.mountedMessages ?? null,
			domNodes: warmLogs[0]
				? await page.evaluate(() => document.querySelectorAll(".messages [data-msg-id]").length)
				: null,
			firstSwitch: cold.log
				? {
						clickToPaintMs: cold.log.clientMs?.clickToPaint,
						serverTotalMs: cold.log.server?.totalMs,
						sendToPaintMs: cold.log.clientMs?.sendToPaint,
					}
				: null,
			repeatSwitch: {
				clickToPaintMs: stats(get((l) => l.clientMs?.clickToPaint)),
				sendToPaintMs: stats(get((l) => l.clientMs?.sendToPaint)),
				receiveToCommitMs: stats(get((l) => l.clientMs?.receiveToCommit)),
				commitToPaintMs: stats(get((l) => l.clientMs?.commitToPaint)),
				serverTotalMs: stats(get((l) => l.server?.totalMs)),
				serverReadyMs: stats(get((l) => l.server?.readyMs)),
				serverEmitMs: stats(get((l) => l.server?.emitMs)),
				longTasks: stats(get((l) => l.metrics?.longTaskCount)),
				longTaskMaxMs: stats(get((l) => l.metrics?.longTaskMaxMs)),
				mountedMessages: stats(get((l) => l.metrics?.mountedMessages)),
			},
		};
		console.log(`\n== ${target.title} (${(target.bytes / 1024).toFixed(0)} KB) ==`);
		console.log(JSON.stringify(results[target.title], null, 2));
	}

	if (pageErrors.length) console.error("PAGE ERRORS:", pageErrors.slice(0, 5));
	await browser.close();
	browser = null;
	if (OUT) {
		writeFileSync(OUT, JSON.stringify({ mode: MODE, runs: RUNS, results, pageErrors }, null, 2), "utf8");
		console.log(`\nwrote ${OUT}`);
	}
	if (pageErrors.length) process.exitCode = 1;
}

try {
	await main();
} catch (err) {
	console.error(err);
	process.exitCode = 1;
} finally {
	cleanup();
}
