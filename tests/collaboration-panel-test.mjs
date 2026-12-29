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
const awaitUiMember = Promise.withResolvers();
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
	const { model, messages, tools } = JSON.parse(body);
	const last =
		messages
			.filter((m) => m.role === "user")
			.map((m) => JSON.stringify(m.content))
			.reverse()
			.find((m) => /PARENT_|CHECK_A|CHECK_B|REPEAT|MULTI|执行/.test(m)) ?? "";
	const system = messages.find((m) => m.role === "system" || m.role === "developer")?.content ?? "";
	const selection = /Explicit @ request[\s\S]*?\n(\[\{"name":.*?\}\])/.exec(system)?.[1];
	const members = selection ? JSON.parse(selection) : [];
	const names = tools.map((t) => t.function?.name);
	requests.push({ last, model, history: JSON.stringify(messages), members, names });
	let call;
	const selected = members[0];
	const hasTool = messages.at(-1).role === "tool";
	if (selected && !hasTool && last.includes("执行")) {
		call = {
			name: "collab_dispatch",
			arguments: JSON.stringify({
				linkId: selected.linkId,
				childSessionId: selected.childSessionId,
				instruction: "REPEAT_WAIT implement PLAN_ALPHA excluding step 2",
				title: "Implement plan",
			}),
		};
	}
	if (selected && last.includes("PARENT_AWAIT_UI")) {
		const toolResult = JSON.stringify(messages.filter((m) => m.role === "tool").at(-1)?.content ?? "");
		if (!hasTool) {
			call = {
				name: "collab_dispatch",
				arguments: JSON.stringify({
					linkId: selected.linkId,
					childSessionId: selected.childSessionId,
					instruction: "REPEAT_AWAIT_UI_MEMBER",
					title: "Await UI check",
				}),
			};
		} else if (!toolResult.includes("waitId")) {
			const taskId = /"taskId"\s*:\s*"([^"]+)"/.exec(toolResult.replace(/\\"/g, '"'))?.[1];
			if (taskId)
				call = { name: "collab_await", arguments: JSON.stringify({ taskIds: [taskId], objective: "Await UI check" }) };
		}
	}
	let reply = last.includes("CHECK_A")
		? "RESULT_ALPHA"
		: last.includes("CHECK_B")
			? "RESULT_BETA"
			: last.includes("REPEAT")
				? "RESULT_AGAIN"
				: "PARENT_REPLY";
	if (reply === "RESULT_ALPHA") await gate;
	if (last.includes("REPEAT_WAIT")) await busyMember.promise;
	if (last.includes("REPEAT_AWAIT_UI_MEMBER")) {
		await awaitUiMember.promise;
		reply = "AWAIT_UI_MEMBER_DONE";
	}
	if (last.includes("PARENT_AWAIT_UI") && hasTool && !call) reply = "AWAIT_UI_REGISTERED";
	const actualLast = JSON.stringify(messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
	if (actualLast.includes("Previously registered collaboration wait is ready.")) {
		reply = "AWAIT_UI_FINAL";
		call = undefined;
	}
	if (last.includes("执行") && hasTool) reply = "PARENT_DISPATCHED";
	if (last.includes("MULTI")) reply = "PARENT_MULTI";
	if (last.includes("PARENT_CONTINUE")) reply = plan;
	if (last.includes("PARENT_COMPARE")) {
		await comparison.promise;
		reply = "UPDATED_PLAN";
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [delta, finish_reason] of [
		[
			call
				? { tool_calls: [{ index: 0, id: "call_delegation", type: "function", function: call }] }
				: { content: reply },
			null,
		],
		[{}, call ? "tool_calls" : "stop"],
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
const server = spawn(process.execPath, [process.env.PI_WEB_COLLAB_SERVER_ENTRY || "dist/server/index.js"], {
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
	let holdSnapshots = true;
	const delayedSnapshots = [];
	let snapshotRequests = 0;
	let workRequests = 0,
		holdWorks = false;
	const workRequestIds = new Set(),
		delayedWorks = [];
	await page.routeWebSocket("**/ws", (route) => {
		const upstream = route.connectToServer();
		route.onMessage((msg) => {
			try {
				const data = JSON.parse(String(msg));
				if (data.type === "collab_command" && data.command.kind === "snapshot") snapshotRequests++;
				if (data.type === "collab_command" && data.command.kind === "works") {
					workRequests++;
					workRequestIds.add(data.requestId);
				}
			} catch {}
			upstream.send(msg);
		});
		upstream.onMessage((msg) => {
			try {
				const packet = JSON.parse(String(msg));
				if (holdWorks && packet.type === "collab_ack" && workRequestIds.has(packet.requestId)) {
					delayedWorks.push({ route, msg });
					return;
				}
				if (holdSnapshots && packet.type === "collab_snapshot") {
					delayedSnapshots.push({ route, msg });
					return;
				}
			} catch {}
			route.send(msg);
		});
	});
	await page.goto("http://127.0.0.1:" + port);
	const input = page.locator(".inputbar textarea").last();
	const send = async (text) => {
		await input.fill((await input.inputValue()) + text);
		await input.press("Enter");
	};
	const mention = async (name) => {
		await input.fill((await input.inputValue()) + "@" + name);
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
	assert.deepEqual(await field.locator("option").allTextContents(), ["协作成员", "两者均可用"]);
	assert.equal(await page.locator('.plugin-settings-field[data-key="quoteLastReply"]').count(), 0);
	await field.selectOption("both");
	await page.locator(".plugin-settings-form").filter({ has: field }).locator(".plugin-settings-save").click();
	await until(() => JSON.parse(readFileSync(storage, "utf8")).settings.dispatchMode === "both");
	await page.reload();
	await page.locator(".coop-launch").waitFor();
	await send("PARENT_START");
	await page.getByText("PARENT_REPLY", { exact: true }).first().waitFor();
	assert(delayedSnapshots.length > 0, "collab snapshot intentionally withheld while ordinary prompt and reply work");
	assert(
		!requests.at(-1).names.some((name) => name.startsWith("collab_")),
		"ordinary initial prompt uses no collaboration tools",
	);
	holdSnapshots = false;
	for (const held of delayedSnapshots.splice(0)) {
		try {
			held.route.send(held.msg);
		} catch {}
	}
	await page.locator(".coop-launch").click();
	const toggle = page.getByRole("checkbox", { name: "启用当前会话协作" });
	assert.equal(await toggle.isChecked(), false);
	await toggle.click();
	await page.locator(".coop-create").waitFor();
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
	const reports = page.locator(".coop-report");
	assert.equal(await reports.count(), 0);
	release();
	await cards.first().locator(".accent").waitFor();
	await criticTab.waitFor({ state: "detached" });
	await add("Experiment", "CHECK_B");
	await until(() => requests.some((r) => r.last.includes("CHECK_B")));
	assert.equal(requests.at(-1).model, model);
	await page.locator(".coop-actions .accent").nth(1).waitFor();
	assert.equal(requests.length, 4, "background completion must not wake the parent");
	assert(!(await page.locator(".lp-tree-session-row").allTextContents()).some((t) => t.includes("Critic")));
	await reports.nth(1).waitFor();
	assert.match(await reports.first().innerText(), /RESULT_ALPHA/);
	const callsBeforeActivity = requests.length;
	holdWorks = true;
	await page.getByRole("button", { name: "活动", exact: true }).click();
	await until(() => delayedWorks.length > 0);
	await page.getByRole("button", { name: "成员", exact: true }).click();
	assert.equal(
		requests.length,
		callsBeforeActivity,
		"withheld work summary never blocks other panel actions or invokes a model",
	);
	holdWorks = false;
	for (const held of delayedWorks.splice(0)) held.route.send(held.msg);
	await page.getByRole("button", { name: "活动", exact: true }).click();
	const activity = page.locator("[data-work-id]");
	await activity.nth(1).waitFor();
	assert.equal(await activity.count(), 2);
	await activity.first().locator(".coop-member").click();
	await activity.first().getByRole("button", { name: "查看任务", exact: true }).click();
	await activity.first().locator("pre").last().waitFor();
	await activity.first().getByRole("button", { name: "补充要求", exact: true }).click();
	await page.locator(".coop-chips .attach-chip").waitFor();
	await page.locator(".coop-chips .attach-remove").click();
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 0);
	assert.equal(requests.length, callsBeforeActivity, "activity open, details, and work reference do not call a model");
	if (process.env.PI_WEB_COLLAB_SCREENSHOT)
		await page.locator(".coop-panel").screenshot({ path: process.env.PI_WEB_COLLAB_SCREENSHOT });
	await page.getByRole("button", { name: "成员", exact: true }).click();
	console.log("PASS: activity list, held response, detail and removable work reference without model calls");
	await mention("Critic");
	await page.locator(".coop-chips .attach-chip").waitFor();
	assert.equal(await quote.count(), 0);
	await send("执行");
	await until(() => requests.some((r) => r.last.includes("执行")));
	const parent = requests.find((r) => r.last.includes("执行"));
	assert.equal(parent.model, model);
	assert.match(parent.last, /@Critic/);
	assert(
		parent.history.includes("PLAN_ALPHA") &&
			parent.history.includes("RESULT_ALPHA") &&
			parent.history.includes("RESULT_BETA"),
		"discussion and both reports in main model context",
	);
	assert.deepEqual(
		parent.members.map((m) => m.name),
		["Critic"],
	);
	assert(parent.names.includes("collab_dispatch") && !parent.names.includes("subagent_spawn"));
	await until(() => requests.some((r) => r.last.includes("REPEAT_WAIT")));
	const assignment = requests.find((r) => r.last.includes("REPEAT_WAIT"));
	assert.equal(assignment.model, worker);
	assert(assignment.history.includes("RESULT_ALPHA") && !assignment.history.includes("PARENT_START"));
	assert(assignment.last.includes("excluding step 2"));
	await page.getByText("PARENT_DISPATCHED", { exact: true }).first().waitFor();
	await send("PARENT_COMPARE");
	await until(() => requests.some((r) => r.last.includes("PARENT_COMPARE")));
	assert(
		requests.at(-1).names.includes("collab_dispatch") && !requests.at(-1).members.length,
		"enabled both mode and unrestricted member scope restored after mention",
	);
	await toggle.and(page.locator(":disabled")).waitFor();
	assert(await toggle.isDisabled(), "main streaming blocks switch");
	busyMember.resolve();
	await page.locator(".coop-actions .accent").nth(1).waitFor();
	assert.equal(await reports.count(), 2, "no interruption while the main chat is responding");
	comparison.resolve();
	await page.getByText("UPDATED_PLAN", { exact: true }).first().waitFor();
	await reports.nth(2).waitFor();
	assert.match(await reports.nth(2).innerText(), /RESULT_AGAIN/);
	const callsAfterReport = requests.length;
	assert.equal(callsAfterReport, 8, "main chat is never woken up for a report");
	const critic = cards.filter({ hasText: "Critic" });
	await critic.locator("select").selectOption({ index: 1 });
	await critic.getByText("RESULT_ALPHA", { exact: true }).waitFor();
	await input.fill("PARENT_HISTORY");
	await critic.locator(".accent").click();
	await cards.filter({ hasText: "Experiment" }).locator(".accent").click();
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 2);
	assert.equal(await quote.count(), 0, "result imports do not offer direct reply quoting");
	assert.equal(await input.inputValue(), "PARENT_HISTORY");
	assert.equal(requests.length, callsAfterReport, "adding references must not trigger any model");
	await critic.locator(".coop-name").click();
	await page.locator(".coop-panel").waitFor({ state: "hidden" });
	await page.getByText("RESULT_AGAIN", { exact: true }).first().waitFor();
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 0);
	await page.locator(".coop-launch").click();
	await page.getByRole("button", { name: "成员", exact: true }).click();
	await page.locator(".coop-chips .attach-chip").nth(1).waitFor();
	assert.equal(await input.inputValue(), "PARENT_HISTORY");
	await input.press("Enter");
	await until(() => requests.some((r) => r.last.includes("PARENT_HISTORY")));
	const final = requests.at(-1);
	assert(
		final.last.includes("RESULT_ALPHA") && final.last.includes("RESULT_BETA") && !final.last.includes("RESULT_AGAIN"),
	);
	assert.equal(final.history.split("RESULT_AGAIN").length, 2, "automatic report in model context exactly once");
	await page.locator(".coop-chips").waitFor({ state: "hidden" });
	// A restored long chat can initially expose only the recent page. Load historical reports before counting.
	for (let i = 0; i < 4 && (await reports.count()) < 3; i++) {
		const earlier = page.locator(".msg-load-earlier");
		if (!(await earlier.count())) break;
		await earlier.click();
		await sleep(250);
	}
	await reports.nth(2).waitFor();
	assert.equal(await reports.count(), 3);
	await mention("Critic");
	await input.press("Backspace");
	assert.equal(await input.inputValue(), "");
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 0);
	await input.fill("让 ");
	await mention("Critic");
	await input.fill((await input.inputValue()) + "修改代码，让 ");
	await mention("Experiment");
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 2);
	await send("检查数据库 MULTI");
	await page.getByText("PARENT_MULTI", { exact: true }).first().waitFor();
	assert.deepEqual(
		requests.at(-1).members.map((m) => m.name),
		["Critic", "Experiment"],
	);
	assert.match(requests.at(-1).last, /让 @Critic 修改代码，让 @Experiment 检查数据库 MULTI/);
	assert.equal(requests.length, 10, "one parent question, no duplicate member messages");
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
	assert.match(requests.at(-1).last, /让 @Critic 修改代码，让 @Experiment 检查数据库 MULTI/);
	assert.equal(requests.length, 10, "opening a stopped member does not run its canceled assignment");
	await page.locator(".coop-launch").click(); // Return from the stopped member to its parent.
	await page.locator(".coop-panel").waitFor();
	await page.getByRole("button", { name: "成员", exact: true }).click();
	await mention("Critic");
	await send("PARENT_AWAIT_UI");
	await page.getByText("AWAIT_UI_REGISTERED", { exact: true }).waitFor();
	const waitCard = cards.filter({ hasText: "Critic" });
	await waitCard.getByText("成员完成后主会话将继续处理", { exact: true }).waitFor();
	await waitCard.getByRole("button", { name: "取消等待", exact: true }).click();
	await waitCard.getByRole("button", { name: "取消等待", exact: true }).waitFor({ state: "detached" });
	const beforeMemberFinish = requests.length;
	awaitUiMember.resolve();
	await reports.filter({ hasText: "AWAIT_UI_MEMBER_DONE" }).waitFor();
	assert.equal(requests.length, beforeMemberFinish, "canceling a wait must not stop the member or wake the parent");
	// The next member can complete before registration; the automatically triggered
	// reply must still be rendered as an ordinary assistant message in the main chat.
	await mention("Critic");
	await send("PARENT_AWAIT_UI_FINAL");
	await page.getByText("AWAIT_UI_FINAL", { exact: true }).waitFor();
	await waitCard.getByRole("button", { name: "取消等待", exact: true }).waitFor({ state: "detached" });
	await mention("Critic");
	await input.fill((await input.inputValue()) + " PARENT_DISABLED_CHIP");
	const draft = await input.inputValue();
	const beforeToggle = requests.length;
	await toggle.click();
	await page.locator(".coop-create").waitFor({ state: "detached" });
	assert.equal(await toggle.isChecked(), false);
	assert.equal(await page.locator(".coop-chips .attach-chip").count(), 0);
	assert.equal(await input.inputValue(), draft);
	assert.equal(requests.length, beforeToggle, "switch alone cannot call the model");
	await input.press("Enter");
	await until(() => requests.some((r) => r.last.includes("PARENT_DISABLED_CHIP")));
	const off = requests.find((r) => r.last.includes("PARENT_DISABLED_CHIP"));
	assert(!off.names.some((name) => name.startsWith("collab_")) && !off.members.length);
	assert.deepEqual([...off.names].sort(), [...requests.find((r) => r.last.includes("PARENT_START")).names].sort());
	console.log(
		"PASS: delayed project snapshot does not block ordinary prompt; closed switch keeps inline text and strips member dispatch",
	);
	await page.locator(".lp-tree-project .project-item.active").hover();
	await page.locator(".lp-project-new-chat").click();
	await page.getByText("提示词模板", { exact: true }).first().waitFor();
	await send("PARENT_ORDINARY_B");
	await until(() => requests.some((r) => r.last.includes("PARENT_ORDINARY_B")));
	await page.locator(".chat-tab.active .chat-tab-title").filter({ hasText: "PARENT_ORDINARY_B" }).waitFor();
	await page.getByText("PARENT_REPLY", { exact: true }).first().waitFor();
	const countBeforeSwitch = snapshotRequests;
	const worksBeforeSwitch = workRequests;
	holdSnapshots = true;
	for (let i = 0; i < 4; i++) {
		for (const [name, marker] of [
			["PARENT_START", "PARENT_DISABLED_CHIP"],
			["PARENT_ORDINARY_B", "PARENT_ORDINARY_B"],
		]) {
			await page.locator(".chat-tab-main").filter({ hasText: name }).click();
			await page.locator(".chat-tab.active .chat-tab-title").filter({ hasText: name }).waitFor();
			await page
				.locator(".messages-content")
				.getByText(marker, { exact: marker === name })
				.last()
				.waitFor();
		}
	}
	await send("PARENT_ORDINARY_B_FOLLOWUP");
	await until(() => requests.some((r) => r.last.includes("PARENT_ORDINARY_B_FOLLOWUP")));
	assert.equal(
		snapshotRequests,
		countBeforeSwitch,
		"same-project ordinary chat switches never request collaboration snapshots",
	);
	assert(!requests.at(-1).names.some((name) => name.startsWith("collab_")));
	assert.equal(workRequests, worksBeforeSwitch, "ordinary switching does not request activity summaries");
	console.log(
		"PASS: eight ordinary same-project switches under delayed collaboration snapshots, no extra snapshot or model dispatch",
	);
	assert.deepEqual(errors, []);
	console.log(
		"PASS: plugin modes, @ delegation, quiet reports, multi-member references, result imports, startup actions, tab cleanup and reopen",
	);
} catch (error) {
	console.error(requests.map((r) => [r.last.slice(0, 130), r.members, r.model]));
	if (page) console.error((await page.locator("body").innerText()).slice(-1000));
	throw error;
} finally {
	release();
	comparison.resolve();
	busyMember.resolve();
	awaitUiMember.resolve();
	await browser?.close();
	server.kill();
	mock.close();
	for (let i = 0; i < 30 && server.exitCode === null && server.signalCode === null; i++) await sleep(100);
	rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
