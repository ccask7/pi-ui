// Session switch performance harness (Playwright + dev/prod app).
//
// Usage:
//   node tests/session-switch-perf-test.mjs [--runs=30] [--suite=core] [--mode=dev] [--out=file.json]
//
// Defaults to Vite dev server on 5173 + local backend on 8788 (isolated temp data/agent dirs).
// Only spawns/kills its own child processes and never touches the global :8787 service.
import { spawn, execFileSync } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statfsSync,
	writeFileSync,
	writeSync,
} from "node:fs";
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
const VALID_SUITES = new Set(["core", "large", "single", "rapid", "memory", "images"]);
if (!VALID_SUITES.has(SUITE)) {
	console.error(`Unknown suite: ${SUITE} (expected ${[...VALID_SUITES].join(", ")})`);
	process.exit(2);
}
const GROUP = (argv.group || "b").toLowerCase();
if (SUITE === "images" && !["a", "b", "c"].includes(GROUP)) {
	console.error(`Unknown images group: ${GROUP} (expected a, b, c)`);
	process.exit(2);
}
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

let seeded = [];
let other = null;
let targets = [];
let perfExtra = {};
let probeFile = null;
let probeQuery = "";

// ---------- images / stress datasets (phase 0) ----------

const IMAGE_DIM = 420;
const IMAGE_MIN_BYTES = 460 * 1024;
const IMAGE_MAX_BYTES = 620 * 1024;
let imageSequence = 0;

function imageUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function sdkAssistant(text, timestamp, extra = {}) {
	return {
		role: "assistant",
		content: Array.isArray(extra.content) ? extra.content : [{ type: "text", text }],
		api: "openai-completions",
		provider: "perf",
		model: "perf-mock",
		usage: imageUsage(),
		stopReason: extra.stopReason ?? "stop",
		timestamp,
	};
}

async function generateCanvasImages(page, count, width = IMAGE_DIM, height = IMAGE_DIM) {
	const startIndex = imageSequence;
	imageSequence += count;
	const out = [];
	for (let offset = 0; offset < count; offset += 10) {
		const batchCount = Math.min(10, count - offset);
		const batch = await page.evaluate(
			async ({ start, count: n, width: w, height: h }) => {
				const result = [];
				for (let j = 0; j < n; j++) {
					const idx = start + j;
					const canvas = document.createElement("canvas");
					canvas.width = w;
					canvas.height = h;
					const ctx = canvas.getContext("2d", { willReadFrequently: true });
					const data = ctx.createImageData(w, h);
					let s = (0x9e3779b9 ^ Math.imul(idx + 1, 0x85ebca6b)) >>> 0 || 1;
					const next = () => {
						s ^= s << 13;
						s ^= s >>> 17;
						s ^= s << 5;
						return s >>> 0;
					};
					for (let i = 0; i < data.data.length; i += 4) {
						const a = next();
						const b = next();
						data.data[i] = a & 255;
						data.data[i + 1] = (a >>> 8) & 255;
						data.data[i + 2] = b & 255;
						data.data[i + 3] = 255;
					}
					ctx.putImageData(data, 0, 0);
					const gradient = ctx.createLinearGradient(0, 0, w, h);
					gradient.addColorStop(0, `hsla(${(idx * 47) % 360}, 80%, 55%, 0.20)`);
					gradient.addColorStop(1, "rgba(0,0,0,0)");
					ctx.fillStyle = gradient;
					ctx.fillRect(0, 0, w, h);
					ctx.fillStyle = "rgba(0,0,0,0.68)";
					ctx.fillRect(0, 0, 230, 58);
					ctx.fillStyle = "#fff";
					ctx.font = "bold 28px sans-serif";
					ctx.fillText(`IMG-${idx}`, 12, 40);
					const dataUrl = canvas.toDataURL("image/jpeg", 1);
					if (!dataUrl.startsWith("data:image/jpeg;base64,") || canvas.width !== w || canvas.height !== h) {
						throw new Error(`image ${idx} encode failed`);
					}
					const probe = new Image();
					probe.src = dataUrl;
					await probe.decode();
					if (probe.naturalWidth !== w || probe.naturalHeight !== h) {
						throw new Error(`image ${idx} decode size mismatch`);
					}
					const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
					result.push({
						dataUrl,
						b64,
						mimeType: "image/jpeg",
						bytes: Math.floor((b64.length * 3) / 4),
						width: probe.naturalWidth,
						height: probe.naturalHeight,
					});
				}
				return result;
			},
			{ start: startIndex + offset, count: batchCount, width, height },
		);
		for (const img of batch) {
			if (img.bytes < IMAGE_MIN_BYTES || img.bytes > IMAGE_MAX_BYTES) {
				throw new Error(`image size ${img.bytes} bytes outside 460-620 KiB target window`);
			}
			out.push(img);
		}
	}
	return out;
}

function sdkImageContent(img) {
	return { type: "image", data: img.b64, mimeType: img.mimeType };
}

async function seedImageSession({ page, id, title, kind }) {
	const imageCount = kind === "other" ? 2 : 50;
	const file = join(SESSIONS, `2026-08-04T00-00-00-000Z_${id}.jsonl`);
	// Generate images first; timing starts only after all seeding completes.
	const images =
		kind === "visible"
			? [...(await generateCanvasImages(page, 48)), ...(await generateCanvasImages(page, 2, 760, 235))]
			: await generateCanvasImages(page, imageCount);
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id,
			timestamp: "2026-08-04T00:00:00.000Z",
			cwd: WORK,
		}),
	];
	let seq = 0;
	let parentId = null;
	let clock = 1722700800000;
	const add = (message) => {
		seq += 1;
		const eid = `m${seq}`;
		lines.push(JSON.stringify(makeMessageEntry(eid, parentId, message)));
		parentId = eid;
	};
	const addTextTurn = (t) => {
		clock += 2000;
		add({ role: "user", content: [{ type: "text", text: `${title} question-${t}-end` }], timestamp: clock });
		add(sdkAssistant(`answer-${t}-end\n\n- item ${t}.1\n- item ${t}.2`, clock + 500));
	};
	if (kind === "other") {
		for (let t = 0; t < 50; t++) {
			if (t === 10) {
				clock += 2000;
				add({
					role: "user",
					content: [{ type: "text", text: `${title} question-${t}-end` }, sdkImageContent(images[0])],
					timestamp: clock,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else if (t === 40) {
				clock += 2000;
				add({ role: "user", content: [{ type: "text", text: `${title} question-${t}-end` }], timestamp: clock });
				add({
					role: "custom",
					customType: "file",
					display: true,
					content: [
						{ type: "text", text: `<file path="attach-${id}.jpg" size="${images[1].bytes}" />` },
						sdkImageContent(images[1]),
					],
					details: { name: `other-${id}.jpg`, mode: "image", size: images[1].bytes },
					timestamp: clock + 100,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else {
				addTextTurn(t);
			}
		}
	} else if (kind === "history") {
		let imgIdx = 0;
		for (let t = 0; t < 50; t++) {
			clock += 2000;
			if (t < 15) {
				const blocks = [{ type: "text", text: `${title} question-${t}-end` }];
				for (let k = 0; k < 2; k++) blocks.push(sdkImageContent(images[imgIdx++]));
				add({ role: "user", content: blocks, timestamp: clock });
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else if (t < 25) {
				add({ role: "user", content: [{ type: "text", text: `${title} question-${t}-end` }], timestamp: clock });
				const img = images[imgIdx++];
				add({
					role: "custom",
					customType: "file",
					display: true,
					content: [
						{ type: "text", text: `<file path="attach-${id}-${t}.jpg" size="${img.bytes}" />` },
						sdkImageContent(img),
					],
					details: { name: `history-${t}.jpg`, mode: "image", size: img.bytes },
					timestamp: clock + 100,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else if (t < 35) {
				const img = images[imgIdx++];
				const callId = `call-img-${id}-${t}`;
				add({ role: "user", content: [{ type: "text", text: `${title} question-${t}-end` }], timestamp: clock });
				add(
					sdkAssistant("", clock + 200, {
						content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `echo image-${t}` } }],
						stopReason: "toolUse",
					}),
				);
				add({
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `tool-output-${t}` }, sdkImageContent(img)],
					isError: false,
					timestamp: clock + 350,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else {
				addTextTurn(t);
			}
		}
	} else if (kind === "visible") {
		let imgIdx = 0;
		for (let t = 0; t < 50; t++) {
			clock += 2000;
			if (t < 15) {
				const blocks = [{ type: "text", text: `${title} question-${t}-end` }];
				for (let k = 0; k < 2; k++) blocks.push(sdkImageContent(images[imgIdx++]));
				add({ role: "user", content: blocks, timestamp: clock });
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else if (t < 23) {
				add({ role: "user", content: [{ type: "text", text: `${title} question-${t}-end` }], timestamp: clock });
				const img = images[imgIdx++];
				add({
					role: "custom",
					customType: "file",
					display: true,
					content: [
						{ type: "text", text: `<file path="attach-${id}-${t}.jpg" size="${img.bytes}" />` },
						sdkImageContent(img),
					],
					details: { name: `visible-${t}.jpg`, mode: "image", size: img.bytes },
					timestamp: clock + 100,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else if (t < 33) {
				const img = images[imgIdx++];
				const callId = `call-img-${id}-${t}`;
				add({ role: "user", content: [{ type: "text", text: `${title} question-${t}-end` }], timestamp: clock });
				add(
					sdkAssistant("", clock + 200, {
						content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `echo image-${t}` } }],
						stopReason: "toolUse",
					}),
				);
				add({
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `tool-output-${t}` }, sdkImageContent(img)],
					isError: false,
					timestamp: clock + 350,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else if (t < 49) {
				addTextTurn(t);
			} else {
				// Final turn: two wide images in the user message + a short reply so
				// both images intersect the bottom viewport at once.
				const lastTwo = images.slice(48, 50);
				add({
					role: "user",
					content: [{ type: "text", text: `${title} question-${t}-end` }, ...lastTwo.map(sdkImageContent)],
					timestamp: clock,
				});
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			}
		}
	} else if (kind === "same-turn") {
		for (let t = 0; t < 50; t++) {
			clock += 2000;
			if (t === 10) {
				const blocks = [{ type: "text", text: `${title} question-${t}-end` }];
				for (const img of images) blocks.push(sdkImageContent(img));
				add({ role: "user", content: blocks, timestamp: clock });
				add(sdkAssistant(`answer-${t}-end`, clock + 500));
			} else {
				addTextTurn(t);
			}
		}
	}
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return { id, title, file, bytes: readFileSync(file).length, imageCount };
}

async function seedStressGroup(page) {
	const totalTarget = 2 * 1024 * 1024 * 1024 + 16 * 1024 * 1024;
	const perFile = Math.ceil(totalTarget / 100);
	try {
		const st = statfsSync(tmpdir());
		const free = Number(st.bavail) * Number(st.bsize);
		if (!Number.isFinite(free) || free < totalTarget * 1.2) {
			return { skippedReason: `insufficient disk space: free=${free}, need=${Math.ceil(totalTarget * 1.2)}` };
		}
	} catch (err) {
		return { skippedReason: `statfs failed: ${err.message}` };
	}
	// Image-heavy stress sessions (valid, decodable JPEG from the browser canvas)
	// so the SDK list scan is exercised without retaining 2 GiB of text.
	const stressImage = (await generateCanvasImages(page, 1))[0];
	const sessions = [];
	let totalBytes = 0;
	let imageCount = 0;
	for (let i = 0; i < 100; i++) {
		const id = `stress-${String(i).padStart(3, "0")}`;
		const title = i === 99 ? "STRESS-target-21MB" : i === 98 ? "STRESS-other-21MB" : `STRESS-${id}`;
		const file = join(SESSIONS, `2026-08-04T00-00-00-000Z_${id}.jsonl`);
		const fd = openSync(file, "w");
		let written = 0;
		let seq = 0;
		let parentId = null;
		const writeEntry = (entry) => {
			seq += 1;
			const eid = `m${seq}`;
			const line = JSON.stringify(makeMessageEntry(eid, parentId, entry)) + "\n";
			writeSync(fd, line);
			parentId = eid;
			written += Buffer.byteLength(line);
		};
		try {
			const header = JSON.stringify({
				type: "session",
				version: 3,
				id,
				timestamp: "2026-08-04T00:00:00.000Z",
				cwd: WORK,
			});
			writeSync(fd, header + "\n");
			written += Buffer.byteLength(header) + 1;
			let t = 0;
			while (written < perFile) {
				const clock = 1722700800000 + t * 2000;
				writeEntry({
					role: "user",
					content: [{ type: "text", text: `${title} question-${t}-end` }, sdkImageContent(stressImage)],
					timestamp: clock,
				});
				writeEntry(sdkAssistant(`answer-${t}-end`, clock + 500));
				imageCount += 1;
				t++;
			}
		} finally {
			closeSync(fd);
		}
		const bytes = written;
		totalBytes += bytes;
		if (i === 98 || i === 99) sessions.push({ id, title, file, bytes });
	}
	return { sessions, totalBytes, imageCount };
}

async function prepareSeeded(page) {
	if (SUITE !== "images") {
		seeded = suiteDefinitions[SUITE]();
		other = seeded[0];
		targets = seeded.slice(1);
		return;
	}
	perfExtra = { group: GROUP };
	if (GROUP === "a") {
		const created = [];
		for (let i = 0; i < 100; i++) {
			const isOther = i === 0;
			const isTarget = i === 99;
			const title = isOther ? "IMG-A-other-text" : isTarget ? "IMG-A-target-text-50" : `IMG-A-text-${i}`;
			created.push(seedSession({ id: `img-a-${i}`, title, turns: 50 }));
		}
		other = created[0];
		targets = [created[99]];
		seeded = [other, ...targets];
		probeFile = created[1]?.file ?? null;
		probeQuery = targets[0].title;
		perfExtra.datasetCount = created.length;
		perfExtra.datasetBytes = created.reduce((n, s) => n + s.bytes, 0);
		perfExtra.imageCount = 0;
	} else if (GROUP === "b") {
		const created = [];
		for (let i = 0; i < 97; i++) {
			const isOther = i === 0;
			const title = isOther ? "IMG-B-other-2" : `IMG-B-other-${i}`;
			created.push(await seedImageSession({ page, id: `img-b-${i}`, title, kind: "other" }));
		}
		const targetsCreated = [];
		targetsCreated.push(
			await seedImageSession({ page, id: "img-b-history", title: "IMG-B-history-50", kind: "history" }),
		);
		targetsCreated.push(
			await seedImageSession({ page, id: "img-b-visible", title: "IMG-B-visible-2", kind: "visible" }),
		);
		targetsCreated.push(
			await seedImageSession({ page, id: "img-b-same-turn", title: "IMG-B-same-turn-50", kind: "same-turn" }),
		);
		created.push(...targetsCreated);
		other = created[0];
		targets = targetsCreated;
		seeded = [other, ...targets];
		probeFile = created[1]?.file ?? null;
		probeQuery = targets[0].title;
		perfExtra.datasetCount = created.length;
		perfExtra.datasetBytes = created.reduce((n, s) => n + s.bytes, 0);
		perfExtra.imageCount = 97 * 2 + 3 * 50;
	} else {
		const stress = await seedStressGroup(page);
		if (stress.skippedReason) {
			perfExtra = { group: GROUP, stressSkipped: stress.skippedReason };
			console.log(`STRESS SKIPPED: ${stress.skippedReason}`);
			other = seedSession({ id: "img-c-fallback-other", title: "IMG-C-other-fallback", turns: 2 });
			targets = [seedSession({ id: "img-c-fallback-target", title: "STRESS-target-fallback", turns: 4 })];
			seeded = [other, ...targets];
		} else {
			perfExtra = {
				group: GROUP,
				datasetCount: 100,
				datasetBytes: stress.totalBytes,
				stressSkipped: null,
				imageCount: stress.imageCount,
			};
			other = stress.sessions[0];
			targets = [stress.sessions[1]];
			seeded = [other, ...targets];
			probeFile = seeded[0].file;
			probeQuery = targets[0].title;
		}
	}
}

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
	let imageReady = null;
	if (SUITE === "images") {
		const startedAt = Date.now();
		let snapshot = null;
		while (Date.now() - startedAt < 5000) {
			snapshot = await page.evaluate(() => {
				const vw = window.innerWidth;
				const vh = window.innerHeight;
				const intersects = (el) => {
					const r = el.getBoundingClientRect();
					return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw && r.width > 0 && r.height > 0;
				};
				const refs = Array.from(document.querySelectorAll(".messages [data-image-ref]"));
				const visibleRefs = refs.filter(intersects).map((el) => ({
					pending: el.getAttribute("data-image-pending") === "true",
					hasImg: !!el.querySelector("img"),
					w: Math.round(el.getBoundingClientRect().width),
					h: Math.round(el.getBoundingClientRect().height),
				}));
				const imgs = Array.from(document.querySelectorAll(".messages img"));
				const visibleImgs = imgs.filter(intersects).map((img) => ({
					complete: img.complete,
					naturalWidth: img.naturalWidth,
				}));
				return {
					refNodes: refs.length,
					visibleRefs,
					visibleImgs,
					pendingVisibleRefs: visibleRefs.filter((r) => r.pending).length,
					loadedVisibleRefs: visibleRefs.filter((r) => r.hasImg).length,
					incompleteVisibleImgs: visibleImgs.filter((i) => !i.complete || i.naturalWidth === 0).length,
				};
			});
			if (
				snapshot.pendingVisibleRefs === 0 &&
				snapshot.loadedVisibleRefs === snapshot.visibleRefs.length &&
				snapshot.incompleteVisibleImgs === 0 &&
				(snapshot.visibleRefs.length > 0 || snapshot.visibleImgs.length > 0 || snapshot.refNodes === 0)
			) {
				break;
			}
			await sleep(50);
		}
		const now = await page.evaluate(() => performance.now());
		const rawLog = await page.evaluate(() => window.__ccuiPerfLogs?.at(-1) ?? null);
		let startT0 = null;
		try {
			startT0 = rawLog ? (JSON.parse(rawLog)?.t0 ?? null) : null;
		} catch {}
		imageReady = {
			...snapshot,
			waitMs: Date.now() - startedAt,
			readyMs: typeof startT0 === "number" && Number.isFinite(startT0) ? Number((now - startT0).toFixed(2)) : null,
		};
	}
	const raw = await page.evaluate(() => window.__ccuiPerfLogs?.at(-1) ?? null);
	const parsedLog = raw ? JSON.parse(raw) : null;
	if (imageReady && parsedLog) imageReady.placeholderMs = parsedLog.clientMs?.clickToPaint ?? null;
	const snap = await page.evaluate(() => ({
		stats: window.__ccuiMarkdownCacheStats ?? null,
		imageStats: window.__ccuiImageStats ?? null,
		mountedMessages: document.querySelectorAll(".messages [data-msg-id]").length,
		domNodes: document.querySelectorAll(".messages *").length,
		wsSent: window.__wsSentTypes ?? {},
	}));
	return {
		log: parsedLog,
		feedback,
		imageReady,
		stats: snap.stats,
		imageStats: snap.imageStats,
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

async function measureListProbe(origin, targetTitle) {
	if (!probeFile) return null;
	const { WebSocket } = await import("ws");
	const url = origin.replace(/^http/, "ws") + "/ws";
	const ws = new WebSocket(url);
	const listeners = new Set();
	ws.on("message", (data) => {
		let msg;
		try {
			msg = JSON.parse(data.toString());
		} catch {
			return;
		}
		for (const fn of [...listeners]) fn(msg);
	});
	const waitMsg = (type, pred = () => true, timeoutMs = 120000) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				listeners.delete(fn);
				reject(new Error(`probe timeout waiting for ${type}`));
			}, timeoutMs);
			const fn = (msg) => {
				if (msg.type !== type || !pred(msg)) return;
				clearTimeout(timer);
				listeners.delete(fn);
				resolve(msg);
			};
			listeners.add(fn);
		});
	await new Promise((resolve, reject) => {
		ws.once("open", resolve);
		ws.once("error", reject);
	});
	const clientId = `perf-list-probe-${Date.now()}`;
	const readyP = waitMsg("ready", (m) => m.clientId === clientId, 30000);
	ws.send(JSON.stringify({ type: "hello", clientId, protocolVersion: 30, imageRefs: true }));
	const ready = await readyP;
	const listOnce = async () => {
		const t0 = performance.now();
		const p = waitMsg("sessions", () => true, 120000);
		ws.send(JSON.stringify({ type: "list_sessions" }));
		const msg = await p;
		return { ms: Number((performance.now() - t0).toFixed(2)), count: msg.sessions?.length ?? 0 };
	};
	const cold = await listOnce();
	const warm = await listOnce();
	await sleep(3200);
	const expired = await listOnce();
	let changed = null;
	try {
		const raw = readFileSync(probeFile, "utf8");
		const lines = raw.split("\n").filter((line) => line.trim());
		let lastId = null;
		for (let i = lines.length - 1; i >= 0; i--) {
			try {
				const entry = JSON.parse(lines[i]);
				if (typeof entry.id === "string") {
					lastId = entry.id;
					break;
				}
			} catch {}
		}
		const rename = `IMG-PROBE-RENAMED-${Date.now()}`;
		const info = JSON.stringify({
			type: "session_info",
			id: `probe-si-${Date.now()}`,
			parentId: lastId,
			timestamp: new Date().toISOString(),
			name: rename,
		});
		writeFileSync(probeFile, raw + (raw.endsWith("\n") ? "" : "\n") + info + "\n", "utf8");
		await sleep(3200);
		const t0 = performance.now();
		const p = waitMsg("sessions", () => true, 120000);
		ws.send(JSON.stringify({ type: "list_sessions" }));
		const msg = await p;
		changed = {
			ms: Number((performance.now() - t0).toFixed(2)),
			count: msg.sessions?.length ?? 0,
			verified: (msg.sessions ?? []).some((s) => s.name === rename || s.title === rename),
		};
	} catch (err) {
		changed = { error: err instanceof Error ? err.message : String(err) };
	}
	let search = null;
	try {
		const t0 = performance.now();
		const p = waitMsg("session_search_results", (m) => m.reqId === 77, 120000);
		ws.send(JSON.stringify({ type: "search_sessions", reqId: 77, query: targetTitle }));
		const msg = await p;
		search = {
			ms: Number((performance.now() - t0).toFixed(2)),
			hits: msg.results?.length ?? 0,
			ok: msg.ok !== false,
		};
	} catch (err) {
		search = { error: err instanceof Error ? err.message : String(err) };
	}
	const projectsOnce = async () => {
		const t0 = performance.now();
		const p = waitMsg("projects", () => true, 120000);
		ws.send(JSON.stringify({ type: "list_projects" }));
		const msg = await p;
		return { ms: Number((performance.now() - t0).toFixed(2)), count: msg.projects?.length ?? 0 };
	};
	let projectsCold = null;
	let projectsWarm = null;
	try {
		projectsCold = await projectsOnce();
		projectsWarm = await projectsOnce();
	} catch (err) {
		projectsCold = { error: err instanceof Error ? err.message : String(err) };
	}
	ws.close();
	return {
		capability: ready.imageRefs === true,
		coldMs: cold.ms,
		coldCount: cold.count,
		warmMs: warm.ms,
		expiredMs: expired.ms,
		singleChange: changed,
		search,
		projectsCold,
		projectsWarm,
	};
}

async function main() {
	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
	const seedPage = await context.newPage();
	await prepareSeeded(seedPage);
	await seedPage.close();
	await startApp();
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
		wsSent: await page.evaluate(() => window.__wsSentTypes ?? {}),
		imageStats: await page.evaluate(() => window.__ccuiImageStats ?? null),
	};
	const doClick = async (target, measureFeedback = false) => {
		const beforeCache = runtime.cache;
		const beforeWs = runtime.wsSent;
		const beforeImageStats = runtime.imageStats;
		const res = await clickAndWaitTrace(page, target, runtime.logs, measureFeedback);
		runtime.logs = await page.evaluate(() => window.__ccuiPerfCount ?? window.__ccuiPerfLogs?.length ?? 0);
		runtime.cache = res.stats ?? runtime.cache;
		const wsSent = res.wsSent ?? {};
		const wsDelta = {};
		for (const [k, v] of Object.entries(wsSent)) {
			const d = v - (beforeWs[k] ?? 0);
			if (d > 0) wsDelta[k] = d;
		}
		runtime.wsSent = wsSent;
		runtime.imageStats = res.imageStats ?? runtime.imageStats;
		const imageStatsDelta =
			beforeImageStats && runtime.imageStats
				? {
						requestsSent: runtime.imageStats.requestsSent - beforeImageStats.requestsSent,
						responsesOk: runtime.imageStats.responsesOk - beforeImageStats.responsesOk,
						responsesError: runtime.imageStats.responsesError - beforeImageStats.responsesError,
						charsReceived: runtime.imageStats.charsReceived - beforeImageStats.charsReceived,
					}
				: null;
		return {
			...res,
			cacheDelta: cacheHitDelta(beforeCache, res.stats),
			wsSent,
			wsDelta,
			imageStatsBefore: beforeImageStats,
			imageStats: runtime.imageStats,
			imageStatsDelta,
			imageReady: res.imageReady,
		};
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
					wsDelta: res.wsDelta,
					imageStatsBefore: res.imageStatsBefore,
					imageStats: res.imageStats,
					imageStatsDelta: res.imageStatsDelta,
					imageReady: res.imageReady,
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
			"IMG-A-target-text-50": 300,
			"IMG-B-history-50": 500,
			"IMG-B-visible-2": 500,
			"IMG-B-same-turn-50": 500,
			"STRESS-target-21MB": 1500,
			"STRESS-target-fallback": 500,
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
						snapshotBytes: firstLog.metrics?.snapshotBytes ?? null,
						reused: firstLog.server?.reused ?? null,
						imageRequests: firstExtra?.wsDelta?.get_image ?? 0,
						imageReady: firstExtra?.imageReady ?? null,
					}
				: null,
			repeatSwitch: {
				snapshotBytes: stats(get((l) => l.metrics?.snapshotBytes)),
				imageRequests: stats(warmExtras.map((e) => e.wsDelta?.get_image ?? 0)),
				reused: stats(get((l) => (l.server?.reused === true ? 1 : l.server?.reused === false ? 0 : undefined))),
				imageStats: warmExtras.length ? (warmExtras.at(-1)?.imageStats ?? null) : null,
				imageResponseChars: stats(warmExtras.map((e) => e.imageStatsDelta?.charsReceived ?? 0)),
				placeholderMs: stats(warmExtras.map((e) => e.imageReady?.placeholderMs)),
				screenImagesReadyMs: stats(warmExtras.map((e) => e.imageReady?.readyMs)),
				visibleImageCount: stats(
					warmExtras.map((e) => e.imageReady?.visibleRefs?.length ?? e.imageReady?.visibleImgs?.length ?? 0),
				),
				visibleImageLoadedAll: warmExtras.every(
					(e) => !e.imageReady || (e.imageReady.pendingVisibleRefs === 0 && e.imageReady.incompleteVisibleImgs === 0),
				),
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
		if (SUITE === "images" && GROUP === "b") {
			const visible = target.title === "IMG-B-visible-2";
			const reqs = warmExtras.map((e) => e.wsDelta?.get_image ?? 0);
			const lastStats = warmExtras.at(-1)?.imageStats;
			Object.assign(result.assertions, {
				imageRefsNegotiated: lastStats?.supported === true,
				imageRequestsExpected: visible ? reqs.every((n) => n === 2) : reqs.every((n) => n === 0),
				visibleImagesLoaded:
					!visible ||
					warmExtras.every((e) => e.imageReady?.pendingVisibleRefs === 0 && e.imageReady?.incompleteVisibleImgs === 0),
				snapshotReferenceReduced: (firstLog?.metrics?.snapshotBytes ?? Number.POSITIVE_INFINITY) < 2 * 1024 * 1024,
				imageQueueBounded:
					!lastStats ||
					(lastStats.queue === 0 &&
						lastStats.inflightRequests === 0 &&
						lastStats.cacheEntries <= lastStats.cacheMaxEntries &&
						lastStats.cacheBytes <= lastStats.cacheMaxBytes),
			});
		}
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
	if (SUITE === "images") {
		try {
			perfExtra.listProbe = await measureListProbe(ORIGIN, targets[0]?.title ?? "");
		} catch (err) {
			perfExtra.listProbe = { error: err instanceof Error ? err.message : String(err) };
		}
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
					r.assertions.lspProbesZero === false ||
					r.assertions.imageRefsNegotiated === false ||
					r.assertions.imageRequestsExpected === false ||
					r.assertions.visibleImagesLoaded === false ||
					r.assertions.snapshotReferenceReduced === false ||
					r.assertions.imageQueueBounded === false),
		) || pageErrors.length > 0;
	if (OUT) {
		writeFileSync(
			OUT,
			JSON.stringify(
				{ mode: MODE, suite: SUITE, group: GROUP, runs: RUNS, dataset: perfExtra, results, pageErrors },
				null,
				2,
			),
			"utf8",
		);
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
