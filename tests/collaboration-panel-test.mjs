// Production browser flow with isolated SDK sessions and a local mock model.
// Run after building the app and bundled plugins: node tests/collaboration-panel-test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { portUp } from "./lib/port-utils.mjs";

const port = 30000 + Math.floor(Math.random() * 9000);
assert(!(await portUp(port)) && !(await portUp(port + 1)), "Test ports in use");
const root = fileURLToPath(new URL("../", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "ccui-panel-"));
const [cwd, data, agent] = ["project", "data", "agent"].map((dir) => join(base, dir));
for (const dir of [cwd, data, agent]) mkdirSync(dir);
const requests = [];
const plan = ["PLAN_ALPHA", "步骤一".repeat(2800), "```ts\nconst exact = 42;\n```", "END_PLAN"].join("\n\n");
const comparison = Promise.withResolvers();
const busyMember = Promise.withResolvers();
let release;
const gate = new Promise((resolve) => {
	release = resolve;
});
const mock = createServer(async (req, res) => {
	if (!req.url.endsWith("/chat/completions")) {
		res.writeHead(404).end();
		return;
	}
	let body = "";
	for await (const chunk of req) body += chunk;
	const { model, messages } = JSON.parse(body);
	const last =
		messages
			.filter((m) => m.role === "user")
			.map((m) => JSON.stringify(m.content))
			.reverse()
			.find((m) => /PARENT_|CHECK_A|CHECK_B|REPEAT|MULTI|执行/.test(m)) ?? "";
	requests.push({ last, model, history: JSON.stringify(messages) });
	let reply = last.includes("CHECK_A")
		? "RESULT_ALPHA"
		: last.includes("CHECK_B")
			? "RESULT_BETA"
			: last.includes("REPEAT")
				? "RESULT_AGAIN"
				: "PARENT_REPLY";
	if (reply === "RESULT_ALPHA") await gate;
	if (last.includes("REPEAT_WAIT")) await busyMember.promise;
	if (last.includes("PARENT_CONTINUE")) reply = plan;
	if (last.includes("PARENT_COMPARE")) {
		await comparison.promise;
		reply = "UPDATED_PLAN";
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [delta, finish_reason] of [
		[{ content: reply }, null],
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
await new Promise((resolve) => mock.listen(port + 1, "127.0.0.1", resolve));
const model = "panel-test";
const worker = "panel-worker";
writeFileSync(join(agent, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "mock-key" } }));
writeFileSync(
	join(agent, "models.json"),
	JSON.stringify({
		providers: {
			mock: {
				api: "openai-completions",
				apiKey: "mock-key",
				baseUrl: "http://127.0.0.1:" + (port + 1),
				models: [
					{ id: model, name: model, input: ["text"], contextWindow: 32000, maxTokens: 4096 },
					{ id: worker, name: worker, input: ["text"], contextWindow: 32000, maxTokens: 4096, reasoning: true },
				],
			},
		},
	}),
);
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: model }));
mkdirSync(join(agent, "extensions"));
writeFileSync(
	join(agent, "extensions", "delay-input.ts"),
	`export default function (pi: any) {
		pi.on("input", async (event: any) => {
			if (event.text === "CHECK_PRESTART") await new Promise(resolve => setTimeout(resolve, 5000));
			return { action: "continue" };
		});
	}`,
);
const collabDir = join(data, "plugins", "session-collab");
mkdirSync(collabDir, { recursive: true });
const storage = join(collabDir, "storage.json");
writeFileSync(storage, JSON.stringify({ settings: { enableDispatch: true } }));
const server = spawn(process.execPath, ["dist/server/index.js"], {
	cwd: root,
	env: {
		...process.env,
		PI_WEB_CWD: cwd,
		PI_WEB_PORT: String(port),
		PI_WEB_DATA_DIR: data,
		PI_CODING_AGENT_DIR: agent,
	},
	stdio: ["ignore", "ignore", "pipe"],
	windowsHide: true,
});
server.stderr.on("data", (d) => {
	if (/error/i.test(String(d))) console.warn(String(d).slice(0, 300));
});
let browser, page;
const until = async (test) => {
	for (let i = 0; i < 120; i++) {
		if (test()) return;
		await sleep(100);
	}
	throw Error("Missing mock request: " + requests.length);
};
try {
	for (let i = 0; i < 80 && !(await portUp(port)); i++) await sleep(200);
	assert.equal(server.exitCode, null);
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	page = await browser.newPage({ viewport: { width: 1360, height: 840 }, locale: "zh-CN" });
	page.setDefaultTimeout(13000);
	const errors = [];
	page.on("pageerror", (e) => {
		errors.push(e.message);
		console.error(e.message);
	});
	await page.goto("http://127.0.0.1:" + port);
	const input = page.locator(".inputbar textarea").last();
	const send = async (text) => {
		await input.fill(text);
		await input.press("Enter");
	};
	const mention = async (name) => {
		await input.fill("@" + name);
		await page.locator(".slash-item").filter({ hasText: name }).first().click();
	};
	const quote = page.getByRole("checkbox", { name: "引用上一条回复", exact: true });
	await page.locator(".coop-launch").waitFor();
	// Migration and settings must work in the actual UI. The rest of this flow
	// runs in native mode, including manual dispatch and @ reuse.
	await page.locator(".lp-footer").getByRole("button", { name: "插件", exact: true }).click();
	await page.locator(".capabilities-tabs").getByRole("tab", { name: "插件", exact: true }).click();
	await page.locator(".capabilities-ui-group .plugin-row-name").filter({ hasText: "会话协作" }).click();
	const field = page.locator('.plugin-settings-field[data-key="dispatchMode"] select');
	await field.waitFor();
	assert.equal(await field.inputValue(), "collaboration");
	assert.deepEqual(await field.locator("option").allTextContents(), ["原生子代理", "协作成员", "两者均可用"]);
	const defaultQuote = page.locator('.plugin-settings-field[data-key="quoteLastReply"] input');
	assert(!(await defaultQuote.isChecked()));
	await defaultQuote.check();
	await field.selectOption("native");
	await page.locator(".plugin-settings-form").filter({ has: field }).locator(".plugin-settings-save").click();
	await until(() => JSON.parse(readFileSync(storage, "utf8")).settings.dispatchMode === "native");
	assert.equal(JSON.parse(readFileSync(storage, "utf8")).settings.quoteLastReply, true);
	await page.reload();
	await page.locator(".coop-launch").waitFor();
	await send("PARENT_START");
	await page.getByText("PARENT_REPLY", { exact: true }).first().waitFor();
	await page.locator(".coop-launch").click();
	const cards = page.locator(".coop-card:not(.coop-form)");
	const add = async (name, instruction, custom = false) => {
		await page.locator(".coop-create").click();
		await page.locator(".coop-form input").fill(name);
		await page.locator(".coop-form textarea").fill(instruction);
		const picker = page.locator(".coop-form").getByLabel("成员模型");
		const level = page.locator(".coop-form").getByLabel("思考强度");
		assert.equal(await picker.inputValue(), "");
		assert.equal(await level.inputValue(), "");
		if (custom) {
			await picker.selectOption(`mock/${model}`);
			assert(await level.isDisabled());
			await picker.selectOption(`mock/${worker}`);
			await level.selectOption("high");
		}
		await page.locator(".coop-form .primary").click();
		await page.locator(".coop-form").waitFor({ state: "hidden" });
	};
	await add("Critic", "CHECK_A", true);
	await until(() => requests.some((r) => r.last.includes("CHECK_A")));
	await cards.first().getByRole("button", { name: "补充指令" }).waitFor();
	const criticTab = page.locator(".chat-tab-title").filter({ hasText: /^Critic$/ });
	await criticTab.waitFor();
	assert.equal(requests.at(-1).model, worker);
	assert(!requests.at(-1).history.includes("PARENT_START"));
	await cards.first().locator(".coop-summary").click();
	await cards.first().locator(".coop-detail").getByText("CHECK_A", { exact: true }).waitFor();
	await send("PARENT_CONTINUE");
	await until(() => requests.some((r) => r.last.includes("PARENT_CONTINUE")));
	assert.equal(requests.at(-1).model, model);
	assert(!requests.at(-1).history.includes("CHECK_A"));
	await page.getByText("END_PLAN", { exact: true }).first().waitFor();
	await mention("Critic");
	assert(await quote.isChecked(), "plugin preference survives reload");
	await send("REPEAT_BUSY");
	await page
		.getByText(/该成员已有进行中的协作任务/)
		.first()
		.waitFor();
	assert.equal(await input.inputValue(), "REPEAT_BUSY");
	assert(await quote.isChecked(), "busy rejection keeps the pinned reply");
	await page.locator(".coop-chips .attach-remove").click();
	await input.fill("");
	release();
	await cards.first().locator(".accent").waitFor();
	await criticTab.waitFor({ state: "detached" });
	await add("Experiment", "CHECK_B");
	await until(() => requests.some((r) => r.last.includes("CHECK_B")));
	assert.equal(requests.at(-1).model, model);
	await page.locator(".coop-actions .accent").nth(1).waitFor();
	assert.equal(requests.length, 4, "background completion must not wake the parent");
	assert(!(await page.locator(".lp-tree-session-row").allTextContents()).some((t) => t.includes("Critic")));
	await mention("Critic");
	await page.locator(".coop-chips .attach-chip").waitFor();
	await quote.uncheck();
	await send("REPEAT");
	await until(() => requests.some((r) => r.last.includes("REPEAT")));
	assert(requests.at(-1).history.includes("RESULT_ALPHA"), "same member retains its history");
	assert(!requests.at(-1).last.includes("PLAN_ALPHA"), "manual opt-out sends only the typed assignment");
	assert.equal(requests.at(-1).model, worker);
	await page.locator(".coop-actions .accent").nth(1).waitFor();
	const critic = cards.filter({ hasText: "Critic" });
	await critic.locator("select").selectOption({ index: 1 });
	await critic.getByText("RESULT_ALPHA", { exact: true }).waitFor();
	await input.fill("PARENT_COMPARE");
	await critic.locator(".accent").click();
	await cards.filter({ hasText: "Experiment" }).locator(".accent").click();
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 2);
	assert.equal(await quote.count(), 0, "result imports do not offer direct reply quoting");
	assert.equal(await input.inputValue(), "PARENT_COMPARE");
	assert.equal(requests.length, 5, "adding references must not trigger any model");
	await critic.locator(".coop-name").click();
	await page.locator(".coop-panel").waitFor({ state: "hidden" });
	await page.getByText("RESULT_AGAIN", { exact: true }).first().waitFor();
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 0);
	await page.locator(".coop-launch").click();
	await page.locator(".coop-chips .attach-chip").nth(1).waitFor();
	assert.equal(await input.inputValue(), "PARENT_COMPARE");
	await input.press("Enter");
	await until(() => requests.some((r) => r.last.includes("PARENT_COMPARE")));
	const final = requests.at(-1).last;
	assert(final.includes("RESULT_ALPHA") && final.includes("RESULT_BETA") && !final.includes("RESULT_AGAIN"));
	await page.locator(".coop-chips").waitFor({ state: "hidden" });
	assert.equal(requests.length, 6);
	await mention("Critic");
	assert(await quote.isChecked(), "override applies to one assignment only");
	assert.match(await page.locator(".coop-quote").getAttribute("title"), /^PLAN_ALPHA/);
	comparison.resolve();
	await page.getByText("UPDATED_PLAN", { exact: true }).first().waitFor();
	await mention("Experiment");
	assert.match(await page.locator(".coop-quote").getAttribute("title"), /^PLAN_ALPHA/);
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 2);
	await send("MULTI");
	await until(() => requests.filter((r) => r.last.includes("MULTI")).length === 2);
	const multi = requests.filter((r) => r.last.includes("MULTI"));
	assert(multi.some((r) => r.history.includes("RESULT_AGAIN")) && multi.some((r) => r.history.includes("RESULT_BETA")));
	assert(multi.every((r) => !r.history.includes("PARENT_COMPARE")));
	assert(
		multi.every((r) => r.last.includes(JSON.stringify(plan).slice(1, -1)) && !r.last.includes("UPDATED_PLAN")),
		"both members get the exact pinned plan including Markdown and text beyond 8,000 characters",
	);
	await page.locator(".coop-chips").waitFor({ state: "hidden" });
	await page.locator(".coop-actions .accent").nth(1).waitFor();
	assert.equal(requests.length, 8);
	await mention("Critic");
	assert.match(await page.locator(".coop-quote").getAttribute("title"), /^UPDATED_PLAN/);
	await quote.uncheck();
	await send("REPEAT_WAIT");
	await until(() => requests.some((r) => r.last.includes("REPEAT_WAIT")));
	await page.locator(".coop-chips").waitFor({ state: "hidden" });
	await mention("Critic");
	await quote.uncheck();
	await mention("Experiment");
	assert(!(await quote.isChecked()), "adding a second member respects a manual opt-out");
	await quote.check();
	await send("执行");
	await until(() => requests.some((r) => r.last.includes("执行")));
	await page.locator(".coop-chips .attach-chip").nth(1).waitFor({ state: "detached" });
	assert.match(await page.locator(".coop-chips .attach-chip").innerText(), /Critic/);
	assert.equal(await input.inputValue(), "执行");
	assert(await quote.isChecked(), "partial failure keeps the same reply for the remaining member");
	busyMember.resolve();
	await page.locator(".coop-actions .accent").nth(1).waitFor();
	await input.press("Enter");
	await until(() => requests.filter((r) => r.last.includes("执行")).length === 2);
	await page.locator(".coop-chips").waitFor({ state: "hidden" });
	const retried = requests.filter((r) => r.last.includes("执行"));
	assert.deepEqual(
		retried.map((r) => r.model),
		[model, worker],
	);
	assert(retried.every((r) => r.last.includes("UPDATED_PLAN") && !r.last.includes("PLAN_ALPHA")));
	assert.equal(requests.length, 11, "no extra call to summarize the reply or re-send to a successful target");
	await add("Delayed", "CHECK_PRESTART");
	const delayed = cards.filter({ hasText: "Delayed" });
	const delayedTab = page.locator(".chat-tab-title").filter({ hasText: /^Delayed$/ });
	await delayedTab.waitFor();
	await delayed.locator(".coop-status").filter({ hasText: "启动中" }).waitFor();
	assert.equal(await delayed.getByRole("button", { name: /补充指令|继续任务/ }).count(), 0);
	await delayed.getByRole("button", { name: "停止当前任务" }).click();
	await delayed.locator(".coop-status").filter({ hasText: "已停止" }).waitFor();
	await delayedTab.waitFor({ state: "detached" });
	await delayed.getByRole("button", { name: "继续任务" }).waitFor();
	await delayed.locator(".coop-name").click();
	await page.locator(".coop-panel").waitFor({ state: "hidden" });
	await delayedTab.waitFor();
	assert.equal(requests.length, 11, "opening a stopped member does not run its canceled assignment");
	assert.deepEqual(errors, []);
	console.log(
		"PASS: plugin defaults, busy retry, @ reuse, opt-out, pinned Markdown, multi-member dispatch, result imports, startup actions, tab cleanup and reopen",
	);
} catch (error) {
	console.error(requests.map((r) => r.last.slice(0, 130)));
	if (page) console.error((await page.locator("body").innerText()).slice(-1000));
	throw error;
} finally {
	release();
	comparison.resolve();
	busyMember.resolve();
	await browser?.close();
	server.kill();
	mock.close();
	for (let i = 0; i < 30 && server.exitCode === null && server.signalCode === null; i++) await sleep(100);
	rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
