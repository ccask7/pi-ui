// Isolated browser + WebSocket regression. No in-place build or real SDK sessions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "vite";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { portUp } from "./lib/port-utils.mjs";

const port = 30000 + Math.floor(Math.random() * 9000);
assert(CHROME_PATH && !(await portUp(port)) && !(await portUp(port + 1)));
const root = fileURLToPath(new URL("../", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "ccui-left-"));
const [p, q, data, agent] = ["ProjectP", "ProjectQ", "data", "agent"].map((dir) => join(base, dir));
const model = "sidebar-mock";
let server,
	browser,
	page,
	log = "",
	release;
const mock = createServer(async (req, res) => {
	if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
	let body = "";
	for await (const chunk of req) body += chunk;
	const answer = body.includes("FIRST_A") ? "ANSWER_A" : "ANSWER_B";
	if (answer === "ANSWER_A")
		await new Promise((r) => {
			release = r;
		});
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [delta, finish_reason] of [
		[{ content: answer }, null],
		[{}, "stop"],
	]) {
		res.write(
			"data: " +
				JSON.stringify({
					id: "test",
					object: "chat.completion.chunk",
					created: Date.now(),
					model,
					choices: [{ index: 0, delta, finish_reason }],
				}) +
				"\n\n",
		);
	}
	res.end("data: [DONE]\n\n");
});
const wait = async (fn) => {
	for (let i = 0; i < 200; i++) {
		if (await fn()) return;
		await sleep(75);
	}
	throw Error("Timed out: " + fn.toString());
};
try {
	for (const dir of [p, q, data, agent]) mkdirSync(dir);
	await build({
		configFile: join(root, "web/vite.config.ts"),
		logLevel: "error",
		build: { outDir: join(base, "web/dist") },
	});
	await new Promise((r) => mock.listen(port + 1, "127.0.0.1", r));
	process.env.PI_CODING_AGENT_DIR = agent;
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const seed = SessionManager.create(q);
	assert(seed.getSessionFile().startsWith(agent));
	seed.appendMessage({ role: "user", content: "OTHER_X", timestamp: Date.now() });
	seed.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "OTHER_REPLY" }],
		api: "openai-completions",
		provider: "mock",
		model,
		stopReason: "stop",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	});
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "local-only" } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: model }));
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					api: "openai-completions",
					apiKey: "local-only",
					baseUrl: "http://127.0.0.1:" + (port + 1),
					models: [{ id: model, name: model, input: ["text"], contextWindow: 32000, maxTokens: 4096 }],
				},
			},
		}),
	);
	server = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
		cwd: root,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, PI_WEB_CWD: p, PI_WEB_DATA_DIR: data, PI_WEB_PKG_ROOT: base, PI_WEB_PORT: String(port) },
	});
	for (const stream of [server.stdout, server.stderr])
		stream.on("data", (d) => {
			log = (log + String(d)).slice(-1300);
		});
	await wait(async () => {
		assert.equal(server.exitCode, null);
		return portUp(port);
	});
	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	page = await browser.newPage({ viewport: { width: 1440, height: 880 }, locale: "zh-CN" });
	page.setDefaultTimeout(12000);
	const errors = [],
		nav = [],
		acks = [],
		history = new Map();
	page.on("pageerror", (e) => errors.push(e.message));
	page.on("websocket", (ws) => {
		ws.on("framesent", ({ payload }) => {
			const m = JSON.parse(String(payload));
			if (m.type.startsWith("switch_")) nav.push(m);
		});
		ws.on("framereceived", ({ payload }) => {
			const m = JSON.parse(String(payload));
			if (m.switchAck) acks.push(m.switchAck);
			if (m.type === "project_sessions" || m.type === "sessions") history.set(m.path, m.sessions);
		});
	});
	await page.goto("http://127.0.0.1:" + port);
	const input = page.locator(".inputbar textarea").last();
	const row = (name) => page.locator(".lp-tree-session-row").filter({ hasText: name });
	const current = (name) => row(name).locator(".session-item.active");
	const send = async (text) => {
		await input.fill(text);
		await input.press("Enter");
	};
	await page.locator(".lp-tree-project .project-item.active").waitFor();
	await send("FIRST_A");
	await wait(() => release);
	await current("FIRST_A").waitFor();
	assert(!history.get(p)?.some((r) => r.firstMessage === "FIRST_A"));
	release();
	await wait(() => history.get(p)?.some((r) => r.firstMessage === "FIRST_A"));
	assert.equal(await row("FIRST_A").count(), 1);
	console.log("First prompt visible before write, single row after write");
	await page.locator(".lp-tree-project .project-item.active").hover();
	await page.locator(".lp-project-new-chat").click();
	await wait(async () => (await page.locator(".chat-tab.active").count()) === 0);
	await send("SECOND_B");
	await wait(() => history.get(p)?.some((r) => r.firstMessage === "SECOND_B"));
	await current("SECOND_B").waitFor();
	// Deliver both clicks before any server response can reach the browser.
	for (const side of ["left", "top"]) {
		const n = nav.length;
		await page.evaluate(async (side) => {
			const hit = (sel, name) => [...document.querySelectorAll(sel)].find((el) => el.textContent.includes(name));
			hit(".session-item", "FIRST_A").click();
			await Promise.resolve();
			if (!hit(".session-item", "FIRST_A").hasAttribute("aria-busy")) throw Error("missing pending row");
			if (!hit(".chat-tab-main", "FIRST_A").hasAttribute("aria-busy")) throw Error("missing pending tab");
			hit(side === "left" ? ".session-item" : ".chat-tab-main", "SECOND_B").click();
		}, side);
		await wait(() => nav.length === n + 2 && acks.some((a) => a.requestId === nav[n + 1].requestId && a.ok));
		await current("SECOND_B").waitFor();
		await wait(async () => (await page.locator(".session-item.pending,.chat-tab.pending").count()) === 0);
		assert.equal(await page.locator(".chat-tab.active .chat-tab-title").textContent(), "SECOND_B");
	}
	console.log("Fast reverse clicks from both entry points confirmed by server");
	const action = async (name, cls) => {
		await row(name).hover();
		await row(name).locator(cls).click();
	};
	await action("SECOND_B", ".lp-pin");
	await page.locator(".pinned-sessions-list").getByText("SECOND_B", { exact: true }).waitFor();
	await action("SECOND_B", ".lp-archive");
	await row("SECOND_B").waitFor({ state: "detached" });
	assert.equal(await page.locator(".chat-tab.active .chat-tab-title").textContent(), "SECOND_B");
	await page.locator(".lp-undo-toast-btn").click();
	await page.locator(".pinned-sessions-list").getByText("SECOND_B", { exact: true }).waitFor();
	assert.equal(await row("SECOND_B").count(), 1);
	console.log("Archive keeps the open tab, undo restores one pin");
	const projectQ = page
		.locator(".lp-tree-project")
		.filter({ has: page.locator(".project-name", { hasText: "ProjectQ" }) });
	await projectQ.locator(".project-item").click();
	await row("OTHER_X").locator(".session-item").click();
	await current("OTHER_X").waitFor();
	await projectQ.locator(".project-item.active").waitFor();
	assert.deepEqual(await projectQ.locator(".session-title").allTextContents(), ["OTHER_X"]);
	await action("OTHER_X", ".lp-pin");
	const pinned = page.locator(".pinned-sessions-list .session-title");
	await wait(async () => (await pinned.count()) === 2);
	await row("FIRST_A").locator(".session-item").click();
	await current("FIRST_A").waitFor();
	await action("FIRST_A", ".lp-pin");
	await wait(async () => (await pinned.count()) === 3);
	assert.deepEqual(await pinned.allTextContents(), ["FIRST_A", "OTHER_X", "SECOND_B"]);
	await action("FIRST_A", ".lp-pin");
	await wait(async () => (await pinned.count()) === 2);
	await current("FIRST_A").waitFor();
	console.log("Cross-project pins preserve global order and can be unpinned");
	await action("FIRST_A", ".lp-archive");
	await row("FIRST_A").waitFor({ state: "detached" });
	history.clear();
	await page.reload();
	await row("SECOND_B").waitFor();
	await wait(() => history.has(p));
	assert(!history.get(p).some((r) => r.firstMessage === "FIRST_A"));
	await page.locator(".lp-tree-project .project-item.active").waitFor();
	assert.equal(await row("FIRST_A").count(), 0);
	assert.deepEqual(errors, []);
	console.log("Cross-project switch and archive reload passed");
} catch (e) {
	console.error(
		log,
		await page
			?.locator("body")
			.innerText({ timeout: 1000 })
			.then((t) => t.slice(0, 650))
			.catch(() => ""),
	);
	throw e;
} finally {
	release?.();
	await browser?.close();
	if (server && server.exitCode === null) {
		server.kill();
		await Promise.race([new Promise((r) => server.once("exit", r)), sleep(2000)]);
	}
	mock.closeAllConnections();
	mock.close();
	rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
