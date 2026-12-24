/**
 * Browser E2E: 100 rapid image-bearing session switches.
 * Verifies final session/image bytes (no cross-session or stale image), bounded
 * cache/queue, no explicit image errors/timeouts, and clean pending state.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { portUp } from "./lib/port-utils.mjs";

if (!CHROME_PATH) {
	console.log("SKIP: Chrome executable not found");
	process.exit(0);
}

const REPO = fileURLToPath(new URL("../", import.meta.url));
const PORT = Number(process.env.IMAGE_RAPID_TEST_PORT || 8979);
const base = mkdtempSync(join(tmpdir(), "piweb-image-rapid-"));
const WORK = join(base, "work");
const DATA = join(base, "data");
const AGENT = join(base, "agent");
const SESSIONS = join(AGENT, "sessions");
mkdirSync(WORK, { recursive: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(SESSIONS, { recursive: true });

const crcTable = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();
function crc32(buf) {
	let c = 0xffffffff;
	for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(td), 0);
	return Buffer.concat([len, td, crc]);
}
function makePng(r, g, b) {
	const w = 8;
	const h = 8;
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const raw = Buffer.alloc((w * 3 + 1) * h);
	for (let y = 0; y < h; y++) {
		const row = y * (w * 3 + 1);
		raw[row] = 0;
		for (let x = 0; x < w; x++) {
			raw[row + 1 + x * 3] = (r + x * 7) & 255;
			raw[row + 2 + x * 3] = (g + y * 5) & 255;
			raw[row + 3 + x * 3] = b & 255;
		}
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function seed(id, title, imageBuf, isOther = false) {
	const b64 = imageBuf.toString("base64");
	const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-08-04T00:00:00.000Z", cwd: WORK })];
	let parent = null;
	let seq = 0;
	const add = (message) => {
		seq++;
		const eid = `${id}-m${seq}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: eid,
				parentId: parent,
				timestamp: new Date(message.timestamp).toISOString(),
				message,
			}),
		);
		parent = eid;
	};
	for (let t = 0; t < (isOther ? 2 : 5); t++) {
		const ts = 1722700800000 + t * 2000;
		add({ role: "user", content: [{ type: "text", text: `${title} q${t}` }], timestamp: ts });
		add({
			role: "assistant",
			content: [{ type: "text", text: `answer ${t}` }],
			api: "openai-completions",
			provider: "perf",
			model: "mock",
			stopReason: "stop",
			timestamp: ts + 500,
		});
	}
	const ts = 1722700800000 + 5 * 2000;
	add({
		role: "user",
		content: [
			{ type: "text", text: `${title} final` },
			{ type: "image", data: b64, mimeType: "image/png" },
		],
		timestamp: ts,
	});
	add({
		role: "assistant",
		content: [{ type: "text", text: "final answer" }],
		api: "openai-completions",
		provider: "perf",
		model: "mock",
		stopReason: "stop",
		timestamp: ts + 500,
	});
	const file = join(SESSIONS, `2026-08-04T00-00-00-000Z_${id}.jsonl`);
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return { id, title, file, bytes: imageBuf.toString("base64") };
}

const pngOther = makePng(10, 20, 30);
const pngA = makePng(180, 30, 30);
const pngB = makePng(30, 170, 40);
const pngC = makePng(40, 60, 210);
seed("rapid-other", "IMG-RAPID-other", pngOther, true);
seed("rapid-a", "IMG-RAPID-A", pngA);
seed("rapid-b", "IMG-RAPID-B", pngB);
seed("rapid-c", "IMG-RAPID-C", pngC);

let server = null;
let browser = null;
function cleanup() {
	try {
		browser?.close();
	} catch {}
	browser = null;
	try {
		server?.kill();
	} catch {}
	server = null;
	try {
		rmSync(base, { recursive: true, force: true });
	} catch {}
}
process.on("exit", cleanup);
process.on("SIGINT", () => {
	cleanup();
	process.exit(130);
});

let failed = false;
function check(name, ok, extra = "") {
	console.log(`${ok ? "✓" : "✗"} ${name}${extra ? ` — ${extra}` : ""}`);
	if (!ok) failed = true;
}

try {
	if (await portUp(PORT)) throw new Error(`port ${PORT} in use`);
	server = spawn(process.execPath, ["dist/server/index.js"], {
		cwd: REPO,
		env: {
			...process.env,
			PI_WEB_PORT: String(PORT),
			PI_WEB_CWD: WORK,
			PI_WEB_DATA_DIR: DATA,
			PI_CODING_AGENT_DIR: AGENT,
			PI_CODING_AGENT_SESSION_DIR: SESSIONS,
			PI_WEB_ALLOW_ORIGINS: `http://localhost:${PORT},http://127.0.0.1:${PORT}`,
		},
		stdio: "ignore",
	});
	const start = Date.now();
	while (Date.now() - start < 20000) {
		if (await portUp(PORT)) break;
		await sleep(150);
	}
	if (!(await portUp(PORT))) throw new Error("server did not start");

	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
	const page = await context.newPage();
	const pageErrors = [];
	page.on("pageerror", (e) => pageErrors.push(e.message));
	page.on("console", (m) => {
		if (m.type() === "error" && !m.text().includes('Each child in a list should have a unique "key" prop')) {
			pageErrors.push(m.text());
		}
	});
	await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => document.querySelectorAll(".panel-left .session-item").length >= 4, {
		timeout: 30000,
	});
	const rows = page.locator(".panel-left .session-item");
	const rowTitle = async (title) => rows.filter({ hasText: title }).first();
	const titles = ["IMG-RAPID-A", "IMG-RAPID-B", "IMG-RAPID-C"];
	const serverRssBytes = () => {
		try {
			if (process.platform === "win32") {
				const out = execFileSync(
					"powershell",
					["-NoProfile", "-Command", `(Get-Process -Id ${server.pid}).WorkingSet64`],
					{ encoding: "utf8", timeout: 5000 },
				).trim();
				const n = Number(out);
				return Number.isFinite(n) ? n : null;
			}
			const status = readFileSync(`/proc/${server.pid}/status`, "utf8");
			const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
			return m ? Number(m[1]) * 1024 : null;
		} catch {
			return null;
		}
	};
	const checkpoint = async (step) => {
		await sleep(200);
		const stats = await page.evaluate(() => ({
			imageStats: window.__ccuiImageStats ?? null,
			pendingRows: document.querySelectorAll(".panel-left .session-item.pending").length,
			active: document.querySelector(".panel-left .session-item.active .session-title")?.textContent ?? null,
		}));
		const cdp = await context.newCDPSession(page);
		await cdp.send("Performance.enable");
		const { metrics } = await cdp.send("Performance.getMetrics");
		const heap = metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? null;
		await cdp.detach().catch(() => {});
		return { step, heap, serverRss: serverRssBytes(), ...stats };
	};
	const checkpoints = [];
	for (let i = 0; i < 100; i++) {
		const title = titles[i % 3];
		await (await rowTitle(title)).click({ noWaitAfter: true });
		await sleep(18);
		if (i === 19 || i === 49 || i === 99) checkpoints.push(await checkpoint(i + 1));
	}
	// Final guaranteed target C; allow navigation + image fetch to settle.
	await (await rowTitle("IMG-RAPID-C")).click();
	await page.waitForFunction(
		() =>
			document.querySelector(".panel-left .session-item.pending") === null &&
			document.querySelector(".messages")?.textContent?.includes("IMG-RAPID-C final"),
		{ timeout: 20000 },
	);
	await page.waitForFunction(
		() => {
			const msg = [...document.querySelectorAll(".msg-user")].find((el) =>
				el.textContent?.includes("IMG-RAPID-C final"),
			);
			const img = msg?.querySelector("[data-image-ref] img");
			return !!img && img.complete && img.naturalWidth > 0;
		},
		{ timeout: 15000 },
	);
	await sleep(400);
	const finalState = await page.evaluate(async () => {
		const msg = [...document.querySelectorAll(".msg-user")].find((el) => el.textContent?.includes("IMG-RAPID-C final"));
		const img = msg?.querySelector("[data-image-ref] img");
		let bytes = null;
		if (img?.src) {
			const buf = await (await fetch(img.src)).arrayBuffer();
			const arr = new Uint8Array(buf);
			let binary = "";
			for (const b of arr) binary += String.fromCharCode(b);
			bytes = btoa(binary);
		}
		return {
			bytes,
			active: document.querySelector(".panel-left .session-item.active .session-title")?.textContent ?? null,
			pending: document.querySelectorAll(".panel-left .session-item.pending").length,
			hasC: document.querySelector(".messages")?.textContent?.includes("IMG-RAPID-C") ?? false,
			asText: document.querySelector(".messages")?.textContent ?? "",
			imageStats: window.__ccuiImageStats ?? null,
		};
	});
	check("final active session is C", finalState.active?.includes("IMG-RAPID-C") && !finalState.hasC === false);
	check("pending state cleared", finalState.pending === 0);
	check("final image bytes match session C", finalState.bytes === pngC.toString("base64"));
	check(
		"no stale session A/B content",
		!finalState.asText.includes("IMG-RAPID-A final") && !finalState.asText.includes("IMG-RAPID-B final"),
	);
	const stats = finalState.imageStats;
	check("no image errors or timeouts", stats && stats.responsesError === 0 && stats.cancelled >= 0);
	check(
		"queue/inflight drained and cache bounded",
		stats &&
			stats.queue === 0 &&
			stats.inflightRequests === 0 &&
			stats.cacheEntries <= stats.cacheMaxEntries &&
			stats.cacheBytes <= stats.cacheMaxBytes,
		JSON.stringify({
			queue: stats?.queue,
			inflight: stats?.inflightRequests,
			entries: stats?.cacheEntries,
			bytes: stats?.cacheBytes,
		}),
	);
	check("at least one cached image retained for C", stats && stats.cacheEntries >= 1);
	check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
	// Export preview must contain loaded image bytes (blob URL), not a ref placeholder.
	const exportMsg = page.locator(".msg-user").filter({ hasText: "IMG-RAPID-C final" });
	await exportMsg.hover();
	await exportMsg.locator(".msg-more").click();
	await page
		.locator(".msg-action-panel button")
		.filter({ hasText: /复制为图片|Copy as image/i })
		.click();
	await page.waitForSelector(".saveimg-dock", { timeout: 5000 });
	await page.waitForFunction(
		() => {
			const dock = document.querySelector(".saveimg-dock");
			if (!dock) return false;
			if (dock.querySelector(".saveimg-error")) return true;
			return (
				!!dock.querySelector(".saveimg-card-md img") &&
				!dock.querySelector(".saveimg-card-md [data-image-pending='true']")
			);
		},
		{ timeout: 15000 },
	);
	const preview = await page.evaluate(() => {
		const dock = document.querySelector(".saveimg-dock");
		const img = dock?.querySelector(".saveimg-card-md img");
		return {
			src: img?.getAttribute("src") ?? "",
			pending: dock?.querySelectorAll(".saveimg-card-md [data-image-pending='true']").length ?? 0,
			refs: dock?.querySelectorAll(".saveimg-card-md [data-image-ref]").length ?? 0,
			error: dock?.querySelector(".saveimg-error")?.textContent ?? null,
		};
	});
	check(
		"export preview contains loaded image bytes, not references",
		preview.src.startsWith("blob:") && preview.pending === 0 && preview.refs === 0 && !preview.error,
		JSON.stringify({
			src: preview.src.slice(0, 20),
			pending: preview.pending,
			refs: preview.refs,
			error: preview.error,
		}),
	);
	const cp20 = checkpoints.find((c) => c.step === 20);
	const cp50 = checkpoints.find((c) => c.step === 50);
	const cp100 = checkpoints.find((c) => c.step === 100);
	check(
		"checkpoints 20/50/100 recorded",
		!!cp20 && !!cp50 && !!cp100 && cp20.pendingRows === 0 && cp50.pendingRows === 0 && cp100.pendingRows === 0,
	);
	console.log(
		"CHECKPOINTS",
		JSON.stringify(
			checkpoints.map((c) => ({
				step: c.step,
				heapMB: c.heap ? Number((c.heap / 1048576).toFixed(1)) : null,
				serverRssMB: c.serverRss ? Number((c.serverRss / 1048576).toFixed(1)) : null,
				queue: c.imageStats?.queue ?? null,
				inflight: c.imageStats?.inflightRequests ?? null,
				cacheEntries: c.imageStats?.cacheEntries ?? null,
				cacheBytes: c.imageStats?.cacheBytes ?? null,
				responsesError: c.imageStats?.responsesError ?? null,
			})),
		),
	);
} catch (err) {
	console.error(err);
	failed = true;
} finally {
	cleanup();
}
if (failed) process.exit(1);
console.log("PASS: image rapid switching (100 switches)");
