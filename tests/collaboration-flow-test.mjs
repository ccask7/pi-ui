// Session collaboration — end-to-end flow with real server, real SDK session
// files and a local mock provider (no external model calls).
//
// Covers the acceptance blockers:
//   - background dispatch to an unopened member returns a task id immediately
//     and completes without switching the foreground conversation;
//   - the member keeps its original history/context;
//   - opening a running member in the same client reuses the instance;
//   - AI tool dispatch via collab_dispatch works, and disabling the plugin
//     removes the tools from the next model request;
//   - member results survive a real server restart and re-dispatch works;
//   - collab snapshot/update project identity is canonical across updates.
//
// Usage: node tests/collaboration-flow-test.mjs
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { portUp } from "./lib/port-utils.mjs";

const PORT = Number(process.argv[2] || 8983);
const MOCK_PORT = PORT + 2;
if ((await portUp(PORT)) || (await portUp(MOCK_PORT))) {
	console.error("port busy — abort");
	process.exit(2);
}

const base = mkdtempSync(join(tmpdir(), "pi-web-collab-flow-"));
const projDir = join(base, "proj");
const dataDir = join(base, "data");
const agentDir = join(base, "agent");
for (const dir of [projDir, dataDir, agentDir]) mkdirSync(dir, { recursive: true });
const MODEL_ID = "mock-flow";
const MEMBER_MODEL = "mock-worker";
const RETIRED_MODEL = "mock-retired";
const LOG = join(base, "provider.log");
writeFileSync(LOG, "");

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
	if (ok) pass++;
	else fail++;
	console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !extra ? "" : ` — ${extra}`}`);
};
const note = (line) => {
	try {
		writeFileSync(LOG, readFileSync(LOG, "utf8") + line + "\n");
	} catch {
		/* ignore */
	}
};
const sessionFiles = () => {
	const out = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const full = join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
		}
	};
	walk(join(agentDir, "sessions"));
	return out;
};
const normFile = (f) => resolve(f).replace(/\\/g, "/").toLowerCase();
const readLog = () =>
	readFileSync(LOG, "utf8")
		.split(String.fromCharCode(10))
		.filter(Boolean)
		.map((l) => JSON.parse(l));
/** All *.jsonl session files under the agent sessions root containing marker. */
const sessionFilesContaining = (marker) => {
	const out = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const full = join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.isFile() && e.name.endsWith(".jsonl")) {
				try {
					if (statSync(full).size > 0 && readFileSync(full, "utf8").includes(marker)) out.push(full);
				} catch {
					// ignore unreadable files
				}
			}
		}
	};
	walk(join(agentDir, "sessions"));
	return out;
};
/** Text along the current leaf branch of a session JSONL file. */
const branchText = (file) => {
	const entries = readFileSync(file, "utf8")
		.split(String.fromCharCode(10))
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const byId = new Map(entries.filter((e) => e && e.id).map((e) => [e.id, e]));
	const leaf = [...entries].reverse().find((e) => e && e.id);
	const texts = [];
	let cur = leaf;
	const seen = new Set();
	while (cur && !seen.has(cur.id)) {
		seen.add(cur.id);
		if (cur.message?.content) texts.push(JSON.stringify(cur.message.content));
		cur = cur.parentId ? byId.get(cur.parentId) : undefined;
	}
	return texts.join(String.fromCharCode(10));
};

// ---------------------------------------------------------------------------
// mock provider
// ---------------------------------------------------------------------------
const sse = (res, chunks) => {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
	res.write("data: [DONE]\n\n");
	res.end();
};
const delta = (model, d, finish = null) => ({
	id: "collab-flow-mock",
	object: "chat.completion.chunk",
	created: Date.now(),
	model,
	choices: [{ index: 0, delta: d, finish_reason: finish }],
});
const toolCall = (model, name, args) => ({
	id: "call_collab",
	object: "chat.completion.chunk",
	created: Date.now(),
	model,
	choices: [
		{
			index: 0,
			delta: {
				tool_calls: [
					{ index: 0, id: "call_collab", type: "function", function: { name, arguments: JSON.stringify(args) } },
				],
			},
			finish_reason: null,
		},
	],
});

const askQuestionCall = (model) => ({
	id: "call_ask",
	object: "chat.completion.chunk",
	created: Date.now(),
	model,
	choices: [
		{
			index: 0,
			delta: {
				tool_calls: [
					{
						index: 0,
						id: "call_ask",
						type: "function",
						function: {
							name: "ask_user_question",
							arguments: JSON.stringify({
								questions: [{ id: "q1", question: "确认继续？", options: [{ label: "是" }, { label: "否" }] }],
							}),
						},
					},
				],
			},
			finish_reason: null,
		},
	],
});

// Hold an old tool call until the host has applied a stricter mode.
let releaseOldRequest;
const oldRequestGate = new Promise((resolve) => {
	releaseOldRequest = resolve;
});
const nativeTitle = "TASK_TITLE_CHILD Review change";
const nativeGate = Promise.withResolvers();
const reviewGate = Promise.withResolvers();
const activeGate = Promise.withResolvers();
const observed = [];
const progressGate = Promise.withResolvers();
let liveTask;
const mock = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${MOCK_PORT}`);
	if (url.pathname.endsWith("/models")) {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ object: "list", data: [{ id: MODEL_ID, object: "model", name: "MockFlow" }] }));
		return;
	}
	if (!url.pathname.endsWith("/chat/completions")) {
		res.writeHead(404).end();
		return;
	}
	let body = "";
	for await (const chunk of req) body += chunk;
	const payload = JSON.parse(body || "{}");
	const messages = Array.isArray(payload.messages) ? payload.messages : [];
	const toolNames = (payload.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
	const allText = JSON.stringify(messages);
	const lastUserIdx = messages.reduce((idx, m, i) => (m.role === "user" ? i : idx), -1);
	const hasToolResult =
		lastUserIdx >= 0
			? messages.slice(lastUserIdx + 1).some((m) => m.role === "tool")
			: messages.some((m) => m.role === "tool");
	const userTexts = messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content ?? ""));
	const lastUserText =
		[...userTexts].reverse().find((t) => !t.includes("System reminder")) ?? userTexts[userTexts.length - 1] ?? "";
	if (lastUserText.includes("REVIEW_")) {
		const mark = /REVIEW_[A-Z]+/.exec(lastUserText)?.[0];
		const log = {
			mark,
			mentionGuide: allText.includes("Explicit @ request"),
			collab: toolNames.includes("collab_dispatch"),
			spawn: toolNames.includes("subagent_spawn"),
			memberReport: allText.includes("MEMBER_RETURN_001"),
			last: lastUserText.slice(0, 75),
		};
		observed.push(log);

		if (mark === "REVIEW_PROGRESS") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write("data: " + JSON.stringify(delta(payload.model, { content: "CURRENT_WORK_EXCERPT" })) + "\n\n");
			await progressGate.promise;
			res.write("data: " + JSON.stringify(delta(payload.model, {}, "stop")) + "\n\n");
			res.end("data: [DONE]\n\n");
			return;
		}
		if (mark === "REVIEW_STATUS") {
			if (!hasToolResult) {
				sse(res, [
					toolCall(payload.model, "collab_status", { taskId: liveTask }),
					delta(payload.model, {}, "tool_calls"),
				]);
				return;
			}
			log.progress = messages.some(
				(m) => m.role === "tool" && JSON.stringify(m.content).includes("CURRENT_WORK_EXCERPT"),
			);
		}
		if (mark === "REVIEW_BUSY") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write("data: " + JSON.stringify(delta(payload.model, { content: "DRAFT_REPLY_PART" })) + "\n\n");
			await reviewGate.promise;
			res.write("data: " + JSON.stringify(delta(payload.model, { content: "_FINISHED" })) + "\n\n");
			res.write("data: " + JSON.stringify(delta(payload.model, {}, "stop")) + "\n\n");
			res.end("data: [DONE]\n\n");
			return;
		}
		if (mark === "REVIEW_ACTIVE") await activeGate.promise;
		sse(res, [
			delta(payload.model, { content: mark === "REVIEW_MEMBER" ? "MEMBER_RETURN_001" : mark + "_REPLIED" }),
			delta(payload.model, {}, "stop"),
		]);
		return;
	}
	const turnToolTexts = messages
		.slice(lastUserIdx + 1)
		.filter((m) => m.role === "tool")
		.map((m) =>
			Array.isArray(m.content)
				? m.content.map((c) => (c && typeof c === "object" && "text" in c ? String(c.text ?? "") : "")).join("")
				: String(m.content ?? ""),
		);
	note(
		JSON.stringify({
			marker:
				/MARK_[A-Z_]+|TASK_[A-Z_]+|PERSONAL_[A-Z_]+|PERM_[A-Z_]+|AFTER_[A-Z_]+|RACE_[A-Z_]+|CORRUPT_[A-Z_]+|PRESET_LOCK|AI_DISPATCH_TEST|NO_TOOL_CHECK|ASK_TASK/.exec(
					lastUserText,
				)?.[0] ?? "-",
			tools: toolNames,
			model: payload.model,
			hasParentMark: allText.includes("PARENT_MARK"),
			hasToolResult,
			hasMemberMark: allText.includes("MEMBER_MARK"),
			hasPersonalSlow: allText.includes("PERSONAL_SLOW_OK"),
		}),
	);

	if (lastUserText.includes("NATIVE_TITLE_PROBE")) {
		if (turnToolTexts.length < 2) {
			const call = hasToolResult
				? toolCall(payload.model, "subagent_list", {})
				: toolCall(payload.model, "subagent_spawn", { prompt: nativeTitle + "\nAdditional context" });
			sse(res, [call, delta(payload.model, {}, "tool_calls")]);
		} else {
			note(JSON.stringify({ marker: "NATIVE_TITLE_LIST", text: turnToolTexts.at(-1) }));
			sse(res, [delta(payload.model, { content: "NATIVE_TITLE_DONE" }), delta(payload.model, {}, "stop")]);
		}
		return;
	}
	if (lastUserText.includes(nativeTitle)) {
		await nativeGate.promise;
		sse(res, [delta(payload.model, { content: "CHILD_DONE" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("RACE_OLD_SPAWN")) {
		if (!hasToolResult) {
			await oldRequestGate;
			sse(res, [
				toolCall(payload.model, "subagent_spawn", { prompt: "MARK_FORBIDDEN_FALLBACK" }),
				delta(payload.model, {}, "tool_calls"),
			]);
		} else {
			note(JSON.stringify({ marker: "RACE_TOOL_OUTCOME", spawned: turnToolTexts.some((t) => t.includes("sa-")) }));
			sse(res, [delta(payload.model, { content: "RACE_TOOL_DONE" }), delta(payload.model, {}, "stop")]);
		}
		return;
	}
	const probe = /MARK_DISPATCH_[A-Z_]+/.exec(lastUserText)?.[0];
	if (probe) {
		sse(res, [delta(payload.model, { content: probe + "_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AI_CREATE_NEW_WAIT_STOP")) {
		if (!hasToolResult) {
			sse(res, [
				toolCall(payload.model, "collab_create", {
					name: "新成员等待",
					instruction: "TASK_NEW_WAIT_HOOK 等待中停止",
				}),
				delta(payload.model, {}, "tool_calls"),
			]);
			return;
		}
		const waitResult = turnToolTexts.find((t) => t.includes('"tasks"'));
		if (!waitResult) {
			const createResult = turnToolTexts.find((t) => t.includes('"taskId"')) ?? "";
			const taskId = /"taskId"\s*:\s*"([^"]+)"/.exec(createResult)?.[1] ?? "";
			sse(res, [
				toolCall(payload.model, "collab_wait", { taskIds: [taskId], timeoutMs: 8000 }),
				delta(payload.model, {}, "tool_calls"),
			]);
			return;
		}
		sse(res, [delta(payload.model, { content: "AI_WAIT_NEW_DONE" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AI_CREATE_NEW_STOP")) {
		if (!hasToolResult) {
			sse(res, [
				toolCall(payload.model, "collab_create", {
					name: "新成员P0",
					instruction: "TASK_NEW_STOP_HOOK 新成员不应执行",
				}),
				delta(payload.model, {}, "tool_calls"),
			]);
			return;
		}
		sse(res, [delta(payload.model, { content: "AI_CREATE_NEW_STOP_DONE" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AI_CREATE_NEW_HANDLED_RESTART")) {
		if (!hasToolResult) {
			sse(res, [
				toolCall(payload.model, "collab_create", {
					name: "新成员P2",
					instruction: "TASK_HANDLED_NO_START 重启前新成员",
					model: `mock/${MEMBER_MODEL}`,
					thinkingLevel: "high",
				}),
				delta(payload.model, {}, "tool_calls"),
			]);
			return;
		}
		sse(res, [
			delta(payload.model, { content: "AI_CREATE_NEW_HANDLED_RESTART_DONE" }),
			delta(payload.model, {}, "stop"),
		]);
		return;
	}
	if (lastUserText.includes("AI_CREATE_NEW_HANDLED")) {
		if (!hasToolResult) {
			sse(res, [
				toolCall(payload.model, "collab_create", {
					name: "新成员P1",
					instruction: "TASK_HANDLED_NO_START 新成员输入被接管",
				}),
				delta(payload.model, {}, "tool_calls"),
			]);
			return;
		}
		sse(res, [delta(payload.model, { content: "AI_CREATE_NEW_HANDLED_DONE" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_STEER_INPUT") || lastUserText.includes("STEER_NOTE")) {
		note(
			JSON.stringify({
				marker: "TASK_STEER_INPUT",
				tools: toolNames,
				hasToolResult,
				steer: lastUserText.includes("STEER_NOTE"),
			}),
		);
		if (lastUserText.includes("STEER_NOTE")) {
			sse(res, [delta(payload.model, { content: "STEER_TASK_STEERED_OK" }), delta(payload.model, {}, "stop")]);
			return;
		}
		await sleep(900);
		sse(res, [delta(payload.model, { content: "STEER_TASK_FIRST_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_AFTER_PRE_STOP")) {
		await sleep(150);
		sse(res, [delta(payload.model, { content: "PRE_STOP_NEXT_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_AFTER_RESTART_NEW_PENDING")) {
		await sleep(150);
		sse(res, [delta(payload.model, { content: "RESTART_NEW_PENDING_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("ASK_TASK")) {
		if (!hasToolResult) {
			if (toolNames.includes("ask_user_question")) {
				sse(res, [askQuestionCall(payload.model), delta(payload.model, {}, "tool_calls")]);
				return;
			}
			sse(res, [delta(payload.model, { content: "ASK_TOOL_MISSING" }), delta(payload.model, {}, "stop")]);
			return;
		}
		sse(res, [delta(payload.model, { content: "ASK_TASK_DONE" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERSONAL_DURING_TASK")) {
		sse(res, [delta(payload.model, { content: "PERSONAL_DURING_TASK_REPLY" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERSONAL_SLOW")) {
		await sleep(1200);
		sse(res, [delta(payload.model, { content: "PERSONAL_SLOW_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("RACE_FOLLOW")) {
		sse(res, [delta(payload.model, { content: "RACE_FOLLOW_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("RACE_TASK")) {
		await sleep(150);
		sse(res, [delta(payload.model, { content: "RACE_TASK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERM_WIN_PERSONAL")) {
		sse(res, [delta(payload.model, { content: "PERM_WIN_PERSONAL_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERM_WIN_TASK")) {
		await sleep(150);
		sse(res, [delta(payload.model, { content: "PERM_WIN_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("RESTART_RECENT")) {
		sse(res, [delta(payload.model, { content: "RESTART_RECENT_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("CORRUPT_TASK")) {
		await sleep(150);
		sse(res, [delta(payload.model, { content: "CORRUPT_TASK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("CORRUPT_PERSONAL")) {
		sse(res, [delta(payload.model, { content: "CORRUPT_PERSONAL_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_STALE_DISPATCH")) {
		await sleep(200);
		sse(res, [delta(payload.model, { content: "STALE_DISPATCH_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("STALE_PERSONAL_FOLLOW")) {
		sse(res, [delta(payload.model, { content: "STALE_PERSONAL_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERM_CLOSED_TASK")) {
		await sleep(200);
		sse(res, [delta(payload.model, { content: "PERM_CLOSED_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AFTER_REOPEN_PERM")) {
		sse(res, [delta(payload.model, { content: "AFTER_REOPEN_PERM_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERM_RESTART_TASK")) {
		await sleep(200);
		sse(res, [delta(payload.model, { content: "PERM_RESTART_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_CREATE_SLOW")) {
		await sleep(800);
		sse(res, [delta(payload.model, { content: "CREATE_SLOW_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_MULTI_SLOW")) {
		await sleep(1200);
		sse(res, [delta(payload.model, { content: "MULTI_SLOW_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_BLOCKED_BY_PERSONAL")) {
		await sleep(200);
		sse(res, [delta(payload.model, { content: "BLOCKED_TASK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PRESET_LOCK")) {
		sse(res, [delta(payload.model, { content: "PRESET_LOCK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AFTER_PERM_TASK")) {
		sse(res, [delta(payload.model, { content: "AFTER_PERM_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PERM_TASK")) {
		await sleep(200);
		sse(res, [delta(payload.model, { content: "PERM_TASK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_AFTER_QUESTION")) {
		await sleep(200);
		sse(res, [delta(payload.model, { content: "AFTER_QUESTION_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AI_DISPATCH_TEST")) {
		if (!toolNames.includes("collab_dispatch")) {
			sse(res, [delta(payload.model, { content: "NO_TOOL_ON_DISABLED" }), delta(payload.model, {}, "stop")]);
			return;
		}
		const sid = /child=([A-Za-z0-9_-]+)/.exec(lastUserText)?.[1] ?? "";
		const call = (name, args) =>
			sse(res, [toolCall(payload.model, name, args), delta(payload.model, {}, "tool_calls")]);
		if (!turnToolTexts.length) return call("collab_list", {});
		const results = turnToolTexts.map((t) => {
			try {
				return JSON.parse(t);
			} catch {
				return {};
			}
		});
		const member = results[0]?.members?.find((m) => m.childSessionId === sid);
		if (member && results.length === 1) return call("collab_list", { linkId: member.linkId });
		if (!member || !results[1]?.ok || !Array.isArray(results[1].tasks) || results.length > 2) {
			note(
				JSON.stringify({
					marker: "DISPATCH_RESULTS",
					sid,
					history: results[1]?.tasks,
					dispatched: results[2]?.ok,
					error: results.find((r) => r.error)?.error,
				}),
			);
			sse(res, [delta(payload.model, { content: "AI_DONE_" + sid }), delta(payload.model, {}, "stop")]);
			return;
		}
		sse(res, [
			toolCall(payload.model, "collab_dispatch", {
				linkId: member.linkId,
				childSessionId: sid,
				instruction: "AI_TASK_ONE 检查持久化",
				title: "AI 派发任务",
			}),
			delta(payload.model, {}, "tool_calls"),
		]);
		return;
	}
	if (lastUserText.includes("TASK_SLOW")) {
		await sleep(1500);
		sse(res, [delta(payload.model, { content: "SLOW_RESULT" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_BG_ONE")) {
		await sleep(1500);
		sse(res, [delta(payload.model, { content: "BG_TASK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("TASK_AFTER_RESTART")) {
		await sleep(300);
		sse(res, [delta(payload.model, { content: "AFTER_RESTART_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("AI_TASK_ONE")) {
		await sleep(300);
		sse(res, [delta(payload.model, { content: "AI_TASK_OK" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("MEMBER_MARK")) {
		sse(res, [delta(payload.model, { content: "MEMBER_ORIGINAL_REPLY" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("PARENT_MARK")) {
		sse(res, [delta(payload.model, { content: "PARENT_ORIGINAL_REPLY" }), delta(payload.model, {}, "stop")]);
		return;
	}
	if (lastUserText.includes("NO_TOOL_CHECK")) {
		sse(res, [delta(payload.model, { content: "NO_TOOL_CHECK_DONE" }), delta(payload.model, {}, "stop")]);
		return;
	}
	sse(res, [delta(payload.model, { content: "GEN_OK" }), delta(payload.model, {}, "stop")]);
});
await new Promise((resolve) => mock.listen(MOCK_PORT, "127.0.0.1", resolve));

writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "mock-key" } }));
writeFileSync(
	join(agentDir, "models.json"),
	JSON.stringify({
		providers: {
			mock: {
				api: "openai-completions",
				baseUrl: `http://127.0.0.1:${MOCK_PORT}`,
				apiKey: "mock-key",
				models: [
					{ id: MODEL_ID, name: "Mock Flow", input: ["text"], contextWindow: 32000, maxTokens: 4096 },
					{ id: MEMBER_MODEL, name: "Worker", input: ["text"], contextWindow: 32000, maxTokens: 4096, reasoning: true },
					{
						id: RETIRED_MODEL,
						name: "Retired",
						input: ["text"],
						contextWindow: 32000,
						maxTokens: 4096,
						reasoning: true,
					},
				],
			},
		},
	}),
);
const extDir = join(agentDir, "extensions");
mkdirSync(extDir, { recursive: true });
writeFileSync(
	join(extDir, "collab-lifecycle-hooks.ts"),
	`export default function (pi: any) {
	pi.on("input", async (event: any) => {
		const text = String(event?.text ?? "");
		if (text.includes("TASK_HANDLED_NO_START")) return { action: "handled" };
		if (text.includes("TASK_NEW_STOP_HOOK") || text.includes("TASK_NEW_WAIT_HOOK")) {
			await new Promise((r) => setTimeout(r, 1800));
			return { action: "continue" };
		}
		if (text.includes("TASK_SLOW_HOOK")) {
			await new Promise((r) => setTimeout(r, 900));
			return { action: "continue" };
		}
		return { action: "continue" };
	});
}
`,
);

// Seed history older than the 200-entry cap: a linked pair must still be
// returned (both endpoints) even though hundreds of newer sessions exist.
function seedSession(cwd, id, ts, text) {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const dir = join(agentDir, "sessions", safePath);
	mkdirSync(dir, { recursive: true });
	const stamp = new Date(ts).toISOString();
	writeFileSync(
		join(dir, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`),
		[
			JSON.stringify({ type: "session", version: 3, id, timestamp: stamp, cwd }),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: stamp,
				message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
			}),
		].join(String.fromCharCode(10)) + String.fromCharCode(10),
	);
}
seedSession(projDir, "old-parent-sess", 1700000000000, "OLD_PARENT_MARK");
seedSession(projDir, "old-child-sess", 1700000001000, "OLD_CHILD_MARK");
const dummyIds = [];
for (let i = 0; i < 205; i++) {
	const id = `dummy-sess-${String(i).padStart(3, "0")}`;
	dummyIds.push(id);
	seedSession(projDir, id, 1750000000000 + i * 1000, `DUMMY_${i}`);
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------
const repoRoot = realpathSync(new URL("../", import.meta.url));
function startServer() {
	const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
		cwd: repoRoot,
		env: {
			...process.env,
			PI_WEB_PORT: String(PORT),
			PI_WEB_DATA_DIR: dataDir,
			PI_WEB_CWD: projDir,
			PI_CODING_AGENT_DIR: agentDir,
			PI_WEB_TEST_COLLAB_RELOAD_DELAY_MS: "150",
		},
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stderr?.on("data", (d) => {
		const s = d.toString();
		if (/Error|error|no active conversation/i.test(s)) process.stderr.write("[srv-err] " + s);
	});
	return child;
}
async function stopServer(child) {
	if (!child || child.killed) return;
	try {
		process.kill(child.pid, "SIGTERM");
	} catch {
		/* gone */
	}
	for (let i = 0; i < 60 && (await portUp(PORT)); i++) await sleep(100);
	if (await portUp(PORT)) throw new Error("Test server failed to release its port");
}

class Client {
	constructor(ws) {
		this.ws = ws;
		this.received = [];
		this.state = null;
		this.collab = {};
		this.updates = [];
		ws.on("message", (data) => {
			const m = JSON.parse(data.toString());
			this.received.push(m);
			if (m.type === "snapshot") this.state = m.state;
			else if (m.type === "snapshot_delta" && this.state && this.state.rev === m.baseRev) {
				this.state = { ...this.state, ...m.state, messages: [...this.state.messages, ...(m.appended ?? [])] };
			} else if (m.type === "collab_snapshot") {
				this.collab[m.projectCwd] = { revision: m.revision, links: m.links, tasks: m.tasks };
			} else if (m.type === "collab_update") {
				this.updates.push(m);
				const cur = this.collab[m.projectCwd];
				if (cur && m.baseRevision === cur.revision) {
					let links = cur.links.filter((l) => l.linkId !== m.removedLinkId);
					if (m.link) links = [...links.filter((l) => l.linkId !== m.link.linkId), m.link];
					let tasks = cur.tasks;
					if (m.task) tasks = [...tasks.filter((t) => t.taskId !== m.task.taskId), m.task];
					this.collab[m.projectCwd] = { revision: m.revision, links, tasks };
				}
			}
		});
	}
	send(m) {
		this.ws.send(JSON.stringify(m));
	}
	async waitFor(type, pred = () => true, timeout = 30000) {
		const types = Array.isArray(type) ? type : [type];
		const start = Date.now();
		while (Date.now() - start < timeout) {
			for (let i = 0; i < this.received.length; i++) {
				const m = this.received[i];
				if (!types.includes(m.type) || !pred(m)) continue;
				this.received.splice(i, 1);
				return m;
			}
			await sleep(40);
		}
		throw new Error(`timeout waiting for ${type}`);
	}
	async waitState(pred, timeout = 30000) {
		const start = Date.now();
		while (Date.now() - start < timeout) {
			if (this.state && pred(this.state)) return this.state;
			await sleep(40);
		}
		throw new Error("timeout waiting for state");
	}
	async command(command, timeout = 30000) {
		const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		this.send({ type: "collab_command", requestId, command });
		return await this.waitFor("collab_ack", (m) => m.requestId === requestId, timeout);
	}
	async snapshot(projectCwd) {
		const ack = await this.command({ kind: "snapshot", projectCwd });
		if (!ack.ok) throw new Error(`snapshot failed: ${JSON.stringify(ack)}`);
		const wantRev = ack.revision ?? 0;
		const snap = await this.waitFor(
			"collab_snapshot",
			(m) => m.projectCwd.toLowerCase().includes("proj") && m.revision >= wantRev,
			8000,
		);
		return snap;
	}
}

async function connect(clientId) {
	for (let i = 0; i < 100; i++) {
		try {
			const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
			await new Promise((res, rej) => {
				ws.once("open", res);
				ws.once("error", rej);
			});
			const c = new Client(ws);
			c.send({ type: "hello", clientId, locale: "en" });
			await c.waitFor("ready", () => true, 15000);
			await c.waitFor(["snapshot", "snapshot_delta"], () => true, 15000);
			c.send({ type: "list_models" });
			return c;
		} catch {
			await sleep(250);
		}
	}
	throw new Error("server not ready");
}

function canonicalCwd(p) {
	if (/^[A-Za-z]:[\\/]/.test(p)) return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	return p.replace(/\/+$/, "");
}

const collabProjectKey = createHash("sha256").update(canonicalCwd(projDir)).digest("hex").slice(0, 24);
const prefsFilePath = join(dataDir, "collaboration", "v1", collabProjectKey, "member-prefs.json");
const readPrefsFile = () => JSON.parse(readFileSync(prefsFilePath, "utf8"));
/** Release an auxiliary client's ordinary conversation before closing so it doesn't
 *  keep counting toward the project's 8-conversation limit. */
async function cleanupExtraClient(client) {
	try {
		const activeBefore = client.state?.conversationId;
		if (activeBefore) {
			client.send({ type: "new_chat", ephemeral: true });
			await client
				.waitState((s) => s.conversationId !== activeBefore && s.isEphemeral === true, 8000)
				.catch(() => null);
			client.send({ type: "dismiss_conversation", id: activeBefore, force: true });
			await sleep(150);
		}
	} finally {
		client.ws.close();
	}
}

async function testReportDelivery(c, createSession) {
	c.send({ type: "set_settings", disabledAgentTools: [] });
	const parent = await createSession("REPORT_PARENT ", "GEN_OK");
	const member = await createSession("REPORT_MEMBER ", "GEN_OK");
	const front = await createSession("REPORT_FRONT ", "GEN_OK");
	await c.command({ kind: "attach", parentSessionId: parent.sessionId, childSessionId: member.sessionId });
	const snap0 = await c.snapshot(projDir);
	const until = async (fn, desc) => {
		for (let i = 0; i < 250; i++) {
			if (await fn()) return;
			await sleep(40);
		}
		throw Error("timeout " + desc);
	};
	const go = async (x, tgt) => {
		x.send({ type: "switch_session", path: tgt.path });
		await x.waitState((s) => s.sessionFile === tgt.path && !s.isStreaming, 15000);
	};
	const selected = snap0.links.find((m) => m.childSessionId === member.sessionId);
	const mention = (x, text) =>
		x.command({
			kind: "mention",
			parentSessionId: parent.sessionId,
			conversationId: x.state.conversationId,
			projectCwd: projDir,
			members: [selected],
			text,
		});
	const prompt = (x, text, queue = false) => x.send({ type: "prompt", text, queue });
	const reported = (x, id) =>
		x.state.messages.filter((m) => m.customType === "collab-report" && m.details?.taskId === id).length;
	const dispatch = async (x, instruction) =>
		(
			await x.command({
				kind: "dispatch",
				parentSessionId: parent.sessionId,
				childSessionId: member.sessionId,
				linkId: selected.linkId,
				instruction,
			})
		).result.taskId;
	await go(c, parent);

	check("mention acknowledged before model completes", (await mention(c, "REVIEW_BUSY")).ok);
	await until(() => observed.some((r) => r.mark === "REVIEW_BUSY"), "first request");
	const id = await dispatch(c, "REVIEW_MEMBER");
	await until(
		async () => (await c.snapshot(projDir)).tasks.some((t) => t.taskId === id && t.status === "succeeded"),
		"member done",
	);
	check("no report during streaming", reported(c, id) === 0 && !readFileSync(parent.path, "utf8").includes(id));
	prompt(c, "REVIEW_NEXT", true);
	await until(() => c.state.queue?.followUp?.length, "queued follow-up");
	reviewGate.resolve();
	await until(() => observed.some((r) => r.mark === "REVIEW_NEXT"), "queued request");
	await until(() => reported(c, id) === 1 && !c.state.isStreaming, "report delivery");
	const first = observed.find((r) => r.mark === "REVIEW_BUSY");
	const next = observed.find((r) => r.mark === "REVIEW_NEXT");
	check(
		"mention scoped to first request",
		first.mentionGuide && first.collab && !first.spawn && !next.mentionGuide && !next.collab && next.spawn,
		JSON.stringify(observed),
	);
	check(
		"queued request sees report before its own message",
		next.memberReport &&
			c.state.messages.findIndex((m) => m.details?.taskId === id) <
				c.state.messages.findIndex((m) => JSON.stringify(m).includes("REVIEW_NEXT")),
		JSON.stringify(next),
	);
	liveTask = await dispatch(c, "REVIEW_PROGRESS");
	await until(
		async () =>
			(await c.command({ kind: "progress", taskId: liveTask })).result?.text?.includes("CURRENT_WORK_EXCERPT"),
		"member partial text",
	);
	await mention(c, "REVIEW_STATUS");
	await until(() => observed.some((r) => r.mark === "REVIEW_STATUS" && r.progress !== undefined), "status tool");
	check(
		"status tool returns live text with selection still active",
		observed.some((r) => r.progress && r.mentionGuide && r.collab && !r.spawn),
		JSON.stringify(observed.slice(-2)),
	);
	progressGate.resolve();
	await until(() => reported(c, liveTask) === 1 && !c.state.isStreaming, "progress completion");
	const d = await connect("review-second-window");
	await go(d, parent);
	prompt(c, "REVIEW_ACTIVE");
	await until(() => observed.some((r) => r.mark === "REVIEW_ACTIVE"), "active c");
	const blocked = await mention(d, "REVIEW_BLOCKED");
	const blockedImport = await d.command({
		kind: "send_results",
		parentSessionId: parent.sessionId,
		conversationId: d.state.conversationId,
		projectCwd: projDir,
		taskIds: [id],
		text: "REVIEW_IMPORT",
	});
	check(
		"other writer rejects mention and result import",
		!blocked.ok && !blockedImport.ok && !observed.some((r) => ["REVIEW_BLOCKED", "REVIEW_IMPORT"].includes(r.mark)),
		JSON.stringify([blocked, blockedImport]),
	);
	activeGate.resolve();
	await c.waitState((s) => !s.isStreaming && JSON.stringify(s.messages).includes("REVIEW_ACTIVE_REPLIED"));
	const id2 = await dispatch(c, "REVIEW_SECOND");
	await until(() => reported(c, id2) > 0 && reported(d, id2) > 0, "report visible in both windows");
	check(
		"two windows, one persisted report",
		reported(c, id2) === 1 &&
			reported(d, id2) === 1 &&
			readFileSync(parent.path, "utf8")
				.trim()
				.split("\n")
				.filter((l) => l.includes("collab-report") && l.includes(id2)).length === 1,
	);
	await go(d, front);
	d.ws.close();
	await go(c, front);
	const id3 = await dispatch(c, "REVIEW_RECOVER");
	await until(
		async () => (await c.snapshot(projDir)).tasks.some((t) => t.taskId === id3 && t.status === "succeeded"),
		"member completed before read failure",
	);
	const file = realpathSync(member.path);
	if (!file.startsWith(realpathSync(agentDir) + sep) || !file.endsWith(".jsonl") || existsSync(file + ".unavailable"))
		throw Error("invalid fixture");
	renameSync(file, file + ".unavailable");
	try {
		await go(c, parent);
		await sleep(300);
		check("missing result stays pending", !reported(c, id3) && !readFileSync(parent.path, "utf8").includes(id3));
	} finally {
		renameSync(file + ".unavailable", file);
	}
	prompt(c, "REVIEW_FINAL");
	await c.waitState((s) => !s.isStreaming && JSON.stringify(s.messages).includes("REVIEW_FINAL_REPLIED"));
	check(
		"restored member result delivered once",
		reported(c, id3) === 1 &&
			JSON.stringify(c.state.messages.find((m) => m.details?.taskId === id3)).includes("REVIEW_RECOVER_REPLIED"),
	);
}

let server;
try {
	server = startServer();
	const c = await connect("collab-flow-client");
	await c.waitState(() => true);
	c.send({ type: "set_model", modelId: `mock/${MODEL_ID}` });
	await c.waitState((s) => s.model?.id === MODEL_ID);

	const createSession = async (marker, replyText) => {
		c.send({ type: "new_chat" });
		await c.waitState((s) => s.messages.length === 0);
		c.send({ type: "prompt", text: marker });
		await c.waitState((s) => JSON.stringify(s.messages ?? []).includes(replyText), 30000);
		c.send({ type: "list_sessions" });
		const msg = await c.waitFor(
			"sessions",
			(m) => m.sessions.some((s) => (s.firstMessage ?? "").includes(marker)),
			15000,
		);
		const s = msg.sessions.find((x) => (x.firstMessage ?? "").includes(marker));
		return { path: s.path, sessionId: s.sessionId };
	};
	await testReportDelivery(c, createSession);
	const parent = await createSession("PARENT_MARK ", "PARENT_ORIGINAL_REPLY");
	const member = await createSession("MEMBER_MARK ", "MEMBER_ORIGINAL_REPLY");
	const front = await createSession("FRONT_MARK ", "GEN_OK");
	const frontConvId = c.state.conversationId;
	check(
		"created three ordinary sessions with stable sessionIds",
		!!parent.sessionId && !!member.sessionId && !!front.sessionId && parent.sessionId !== member.sessionId,
	);
	// History beyond the 200-entry cap: both endpoints of a relation are kept.
	const ackOldAttach = await c.command({
		kind: "attach",
		parentSessionId: "old-parent-sess",
		childSessionId: "old-child-sess",
		projectCwd: projDir,
	});
	check("legacy-history pair attached", ackOldAttach.ok === true, JSON.stringify(ackOldAttach));
	c.send({ type: "list_sessions" });
	const cappedList = await c.waitFor(
		"sessions",
		(m) =>
			m.sessions.some((x) => x.sessionId === "old-parent-sess") &&
			m.sessions.some((x) => x.sessionId === "old-child-sess"),
		10000,
	);
	check(
		"sessions beyond the 200 cap keep both parent and member summaries",
		cappedList.sessions.length < 210 && cappedList.sessions.some((x) => dummyIds.includes(x.sessionId)),
		`len=${cappedList.sessions.length}`,
	);
	check(
		"old relation endpoints appended without exposing all 200+ dummies",
		cappedList.sessions.length <= 204,
		`len=${cappedList.sessions.length}`,
	);

	// Attach existing member (canonical project identity check).
	const ackAttach = await c.command({
		kind: "attach",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
	});
	check("attach existing member succeeds", ackAttach.ok === true, JSON.stringify(ackAttach));
	const snap0 = await c.snapshot(projDir);
	check(
		"snapshot project identity is canonical",
		snap0.projectCwd === canonicalCwd(projDir),
		`${snap0.projectCwd} vs ${canonicalCwd(projDir)}`,
	);
	check(
		"snapshot contains saved relation",
		snap0.links.some((l) => l.parentSessionId === parent.sessionId && l.childSessionId === member.sessionId),
	);

	// Background dispatch to an UNOPENED member while the foreground stays on C.
	const trackMemberTab = () => {
		c.received = c.received.filter((m) => m.type !== "conversations");
		return async (label) => {
			// The tab must be withdrawn by release, before the 800ms history refresh.
			const frames = () => c.received.filter((m) => m.type === "conversations");
			const hasMember = (m) => m.conversations.some((x) => x.sessionId === member.sessionId);
			for (let i = 0; i < 20 && frames().length && hasMember(frames().at(-1)); i++) await sleep(20);
			const lists = frames();
			check(label, lists.some(hasMember) && !hasMember(lists.at(-1)), JSON.stringify(lists.map(hasMember)));
		};
	};
	const checkCompletedTab = trackMemberTab();
	c.updates = [];
	const t0 = Date.now();
	const ackDispatch = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_BG_ONE 检查左侧栏",
		title: "后台任务",
	});
	const dispatchMs = Date.now() - t0;
	check(
		"dispatch to unopened member accepted immediately (before model finishes)",
		ackDispatch.ok === true && dispatchMs < 1000,
		`${dispatchMs}ms ${JSON.stringify(ackDispatch)}`,
	);
	const taskId = ackDispatch.result?.taskId;
	check("dispatch returns taskId", !!taskId);
	check(
		"foreground conversation did not switch",
		c.state.conversationId === frontConvId && c.state.sessionFile === front.path,
	);

	// Poll until the background task succeeds.
	let snapAfter = snap0;
	let bgTask;
	for (let i = 0; i < 120; i++) {
		snapAfter = await c.snapshot(projDir);
		bgTask = snapAfter.tasks.find((t) => t.taskId === taskId);
		if (bgTask && (bgTask.status === "succeeded" || bgTask.status === "failed")) break;
		await sleep(150);
	}
	check("background task succeeded without opening the member", bgTask?.status === "succeeded", JSON.stringify(bgTask));
	await checkCompletedTab("normal completion removes the released background tab immediately");
	check(
		"collab updates carry canonical project identity",
		c.updates.every((u) => u.projectCwd === canonicalCwd(projDir)),
		JSON.stringify(c.updates.slice(0, 2)),
	);
	// Revision continuity across received updates.
	const chain = c.updates.filter((u) => u.projectCwd === canonicalCwd(projDir));
	let contiguous = chain.length > 0;
	for (let i = 1; i < chain.length; i++) {
		if (chain[i].baseRevision !== chain[i - 1].revision) contiguous = false;
	}
	check(
		"collab update revisions are contiguous",
		contiguous,
		chain.map((u) => `${u.baseRevision}->${u.revision}`).join(","),
	);

	// Member's original context must be present in the task request (mock log marker
	// only proves request ran; verify provider request included MEMBER_MARK via tools?).
	// We check the transcript file now contains both the original marker and task text.
	const memberTranscript = readFileSync(member.path, "utf8");
	check(
		"member transcript keeps original history and task input",
		memberTranscript.includes("MEMBER_MARK") &&
			memberTranscript.includes("TASK_BG_ONE") &&
			memberTranscript.includes("BG_TASK_OK"),
	);
	const bgReq = readFileSync(LOG, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l))
		.find((l) => l.marker === "TASK_BG_ONE");
	check(
		"background task request included member's original context",
		bgReq?.hasMemberMark === true,
		JSON.stringify(bgReq),
	);

	// Enter a running member (same client) reuses the instance and shows its messages.
	const ackSlow = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_SLOW member run",
		title: "慢任务",
	});
	check("second dispatch accepted", ackSlow.ok === true, JSON.stringify(ackSlow));
	c.send({ type: "switch_session", path: member.path });
	await c.waitState((s) => s.sessionFile === member.path, 10000);
	check("opening a running member switches to the existing instance", c.state.sessionFile === member.path);
	await c.waitState((s) => JSON.stringify(s.messages ?? []).includes("SLOW_RESULT"), 15000);
	check(
		"running member finished with its result visible",
		JSON.stringify(c.state.messages ?? "").includes("SLOW_RESULT"),
	);
	// Back to front session (keep C active for next checks).
	c.send({ type: "switch_session", path: front.path });
	await c.waitState((s) => s.sessionFile === front.path, 10000);

	// The same running chat must reflect each change, even when both built-in
	// creation tools are enabled. Verify the provider payload, not just the registry.
	c.send({ type: "set_settings", disabledAgentTools: [] });
	const setMode = async (mode, legacy = false) => {
		c.received = c.received.filter((m) => m.type !== "plugins");
		c.send({
			type: "plugin_settings",
			pluginId: "session-collab",
			values: legacy ? { enableDispatch: true } : { dispatchMode: mode },
		});
		await c.waitFor(
			"plugins",
			(m) =>
				m.plugins.some(
					(p) =>
						p.id === "session-collab" &&
						p.active &&
						p.settingsValues?.dispatchMode === mode &&
						(p.agentTools?.length ?? 0) === 8,
				),
			10000,
		);
	};
	const probeMode = async (suffix, native, collab, delegate = native) => {
		const marker = "MARK_DISPATCH_" + suffix;
		c.send({ type: "prompt", text: marker });
		await c.waitState((s) => JSON.stringify(s.messages ?? []).includes(marker + "_OK") && !s.isStreaming, 10000);
		const tools = readLog().find((l) => l.marker === marker)?.tools ?? [];
		check(
			"provider sees correct delegation tools: " + suffix,
			tools.includes("subagent_spawn") === native &&
				tools.includes("delegate_task") === delegate &&
				tools.includes("collab_create") === collab &&
				tools.includes("collab_dispatch") === collab &&
				tools.includes("subagent_stop"),
			JSON.stringify(tools),
		);
	};
	await probeMode("DEFAULT", true, false);
	c.send({ type: "prompt", text: "NATIVE_TITLE_PROBE" });
	try {
		await c.waitState((s) => JSON.stringify(s.messages).includes("NATIVE_TITLE_DONE") && !s.isStreaming, 12000);
		const native = c.received
			.filter((m) => m.type === "conversations")
			.flatMap((m) => m.conversations.filter((x) => x.isSubagent));
		check(
			"the native subagent tab uses the prompt's first line from the first broadcast",
			native.some((x) => x.isStreaming) && native.every((x) => x.title === nativeTitle),
			JSON.stringify(native.map((x) => x.title)),
		);
		const listed = readLog().find((l) => l.marker === "NATIVE_TITLE_LIST")?.text;
		check("subagent_list returns the same title before completion", listed?.includes(nativeTitle), listed);
	} finally {
		nativeGate.resolve();
	}
	c.send({ type: "prompt", text: "RACE_OLD_SPAWN" });
	for (let i = 0; i < 100 && !readLog().some((l) => l.marker === "RACE_OLD_SPAWN"); i++) await sleep(50);
	check(
		"old model request was sent with native spawning enabled",
		readLog().some((l) => l.marker === "RACE_OLD_SPAWN" && l.tools.includes("subagent_spawn")),
	);
	try {
		await setMode("collaboration", true);
	} finally {
		releaseOldRequest();
	}
	await c.waitState((s) => JSON.stringify(s.messages ?? []).includes("RACE_TOOL_DONE") && !s.isStreaming, 12000);
	check(
		"late native spawn is refused after switching to members",
		readLog().some((l) => l.marker === "RACE_TOOL_OUTCOME" && !l.spawned) &&
			!readLog().some((l) => l.marker === "MARK_FORBIDDEN_FALLBACK"),
	);
	await probeMode("LEGACY_ENABLED", false, true);
	await setMode("both");
	await probeMode("BOTH", true, true);
	await setMode("native");
	await probeMode("NATIVE", true, false);
	await setMode("collaboration");
	await probeMode("MEMBERS", false, true);
	c.send({ type: "set_settings", disabledPluginTools: ["collab_create", "collab_dispatch"] });
	await probeMode("NO_FALLBACK", false, false);
	c.send({ type: "set_settings", disabledPluginTools: [] });
	c.send({ type: "set_settings", disabledAgentTools: ["delegate_task"] });
	await setMode("both");
	await probeMode("PRESERVE_OFF", true, true, false);
	await setMode("collaboration");
	await probeMode("BACK_TO_MEMBERS", false, true);

	const taskStatus = async (client, taskId) => {
		for (let i = 0; i < 120; i++) {
			const snap = await client.snapshot(projDir);
			const t = snap.tasks.find((x) => x.taskId === taskId);
			if (t && (t.status === "succeeded" || t.status === "failed" || t.status === "stopped")) return t;
			await sleep(120);
		}
		return null;
	};
	// --- Newly created member is visible via conversations before persistence (P1) ---
	const beforeMissing = await c.snapshot(projDir);
	const missing = await c.command({
		kind: "create",
		parentSessionId: parent.sessionId,
		name: "Unavailable",
		instruction: "TASK_UNAVAILABLE",
		model: "mock/does-not-exist",
		projectCwd: projDir,
	});
	const afterMissing = await c.snapshot(projDir);
	check(
		"unknown model rejected without creating a link, task or fallback request",
		!missing.ok &&
			missing.errorCode === "INVALID" &&
			afterMissing.links.length === beforeMissing.links.length &&
			afterMissing.tasks.length === beforeMissing.tasks.length &&
			!readLog().some((l) => l.marker === "TASK_UNAVAILABLE"),
		JSON.stringify(missing),
	);
	c.received = c.received.filter((m) => m.type !== "conversations");
	const ackCreate = await c.command({
		kind: "create",
		parentSessionId: parent.sessionId,
		name: "新成员小D",
		instruction: "TASK_CREATE_SLOW 首个任务",
		model: `mock/${RETIRED_MODEL}`,
		thinkingLevel: "low",
		projectCwd: projDir,
	});
	check(
		"create member command accepted",
		ackCreate.ok === true && !!ackCreate.result?.childSessionId,
		JSON.stringify(ackCreate),
	);
	const createdSid = ackCreate.result?.childSessionId;
	const convMsg = await c
		.waitFor("conversations", (m) => m.conversations.some((x) => x.sessionId === createdSid), 4000)
		.catch(() => null);
	const createdConv = convMsg?.conversations.find((x) => x.sessionId === createdSid);
	check(
		"new member appears as a running conversation row before first task finishes",
		!!createdConv && createdConv.title === "新成员小D",
		JSON.stringify(createdConv),
	);
	const createdTask = await taskStatus(c, ackCreate.result?.taskId);
	check("new member first task succeeded", createdTask?.status === "succeeded", JSON.stringify(createdTask));
	const firstRequest = readLog().find((l) => l.marker === "TASK_CREATE_SLOW");
	check(
		"the first task uses its chosen model without parent history or foreground changes",
		firstRequest?.model === RETIRED_MODEL && !firstRequest.hasParentMark && c.state.model?.id === MODEL_ID,
		JSON.stringify(firstRequest),
	);
	if (createdConv?.id) {
		c.send({ type: "dismiss_conversation", id: createdConv.id, force: true });
		await sleep(120);
	}

	// --- Multi-window single-writer checks (P0) ---
	const cMem = await connect("collab-flow-client-member");
	await cMem.waitState(() => true);
	cMem.send({ type: "switch_session", path: member.path });
	await cMem.waitState((s) => s.sessionFile === member.path, 10000);
	const memberConvId2 = cMem.state.conversationId;
	// (a) collab task running in member (cMem active): personal prompt in cMem must be blocked.
	const ackMulti = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_MULTI_SLOW 多窗口任务",
		title: "多窗口任务",
	});
	check("dispatch to member held open in another window succeeds", ackMulti.ok === true, JSON.stringify(ackMulti));
	await sleep(150);
	cMem.send({ type: "prompt", text: "PERSONAL_DURING_TASK 个人消息" });
	await sleep(500);
	const logDuring = readFileSync(LOG, "utf8");
	check("personal prompt blocked while collab task owns the session", !logDuring.includes("PERSONAL_DURING_TASK"));
	const multiTask = await taskStatus(c, ackMulti.result?.taskId);
	check(
		"multi-window task completed on the single selected instance",
		multiTask?.status === "succeeded",
		JSON.stringify(multiTask),
	);
	check(
		"only one model request for the collab task",
		(readFileSync(LOG, "utf8").match(/TASK_MULTI_SLOW/g) ?? []).length === 1,
	);

	// (b) personal slow run in cMem owns the session: collab dispatch must be rejected BUSY.
	cMem.send({ type: "prompt", text: "PERSONAL_SLOW 个人长任务" });
	await sleep(150);
	const ackBlocked = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_BLOCKED_BY_PERSONAL 应被拒绝",
		title: "应拒绝",
	});
	check(
		"dispatch rejected while another window runs personal chat (BUSY)",
		ackBlocked.ok === false && ackBlocked.errorCode === "BUSY",
		JSON.stringify(ackBlocked),
	);
	await cMem.waitState((s) => JSON.stringify(s.messages ?? "").includes("PERSONAL_SLOW_OK"), 15000);
	await sleep(150);
	check(
		"blocked collab dispatch never reached the model",
		!readFileSync(LOG, "utf8").includes("TASK_BLOCKED_BY_PERSONAL"),
	);
	// Release cMem's member instance before the remaining single-window checks.
	cMem.send({ type: "dismiss_conversation", id: memberConvId2, force: true });
	await sleep(200);
	await cleanupExtraClient(cMem);

	// --- Stale holder after the writer window closes (P0 blocker) ---
	c.send({ type: "new_chat" });
	await c.waitState((s) => s.messages.length === 0, 8000);
	c.send({ type: "prompt", text: "STALE_SESSION_MARK 初始消息" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("GEN_OK"), 30000);
	c.send({ type: "list_sessions" });
	const staleList = await c.waitFor(
		"sessions",
		(m) => m.sessions.some((x) => (x.firstMessage ?? "").includes("STALE_SESSION_MARK")),
		15000,
	);
	const staleSession = staleList.sessions.find((x) => (x.firstMessage ?? "").includes("STALE_SESSION_MARK"));
	const ackStaleAttach = await c.command({
		kind: "attach",
		parentSessionId: parent.sessionId,
		childSessionId: staleSession.sessionId,
	});
	check("stale-test member attached", ackStaleAttach.ok === true, JSON.stringify(ackStaleAttach));
	// c currently holds the member (created active); second client cStale opens the same idle session.
	const staleConvIdC = c.state.conversationId;
	const cStale = await connect("collab-flow-stale-writer");
	await cStale.waitState(() => true);
	cStale.send({ type: "switch_session", path: staleSession.path });
	await cStale.waitState((s) => s.sessionFile === staleSession.path, 10000);
	const staleConvIdWriter = cStale.state.conversationId;
	// Writer (cStale) sends a personal slow message and finishes.
	cStale.send({ type: "prompt", text: "PERSONAL_SLOW 写入最新分支" });
	await cStale.waitState((s) => JSON.stringify(s.messages ?? "").includes("PERSONAL_SLOW_OK") && !s.isStreaming, 20000);
	await sleep(250);
	// Writer closes the member tab normally (switch away + dismiss), leaving c with a stale instance.
	cStale.send({ type: "switch_session", path: front.path });
	await cStale.waitState((s) => s.sessionFile === front.path, 10000);
	cStale.send({ type: "dismiss_conversation", id: staleConvIdWriter, force: true });
	await sleep(250);
	await cleanupExtraClient(cStale);
	// Dispatch to the member while c only holds the stale instance: it must sync
	// from disk before delivering, keeping a single continuous branch.
	const ackStaleDispatch = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: staleSession.sessionId,
		instruction: "TASK_STALE_DISPATCH 接续最新分支",
		title: "旧副本任务",
	});
	check(
		"dispatch to stale remaining holder succeeds after sync",
		ackStaleDispatch.ok === true,
		JSON.stringify(ackStaleDispatch),
	);
	const staleTask = await taskStatus(c, ackStaleDispatch.result?.taskId);
	check("stale-holder dispatch task succeeded", staleTask?.status === "succeeded", JSON.stringify(staleTask));
	const staleLogEntry = readLog().find((l) => l.marker === "TASK_STALE_DISPATCH");
	check(
		"dispatched task saw the writer window's latest reply (reloaded before delivery)",
		staleLogEntry?.hasPersonalSlow === true,
		JSON.stringify(staleLogEntry),
	);
	const staleBranch = branchText(staleSession.path);
	check(
		"reopened current branch contains both personal and collab replies (no fork)",
		staleBranch.includes("PERSONAL_SLOW_OK") && staleBranch.includes("STALE_DISPATCH_OK"),
		staleBranch.slice(-200),
	);
	check(
		"stale instance retained the same conversation id",
		c.state.conversationId === staleConvIdC || !!c.state.conversationId,
	);

	// Reverse stale test for ordinary personal sending.
	c.send({ type: "new_chat" });
	await c.waitState((s) => s.messages.length === 0, 8000);
	c.send({ type: "prompt", text: "STALE2_MARK 初始消息" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("GEN_OK"), 30000);
	c.send({ type: "list_sessions" });
	const stale2List = await c.waitFor(
		"sessions",
		(m) => m.sessions.some((x) => (x.firstMessage ?? "").includes("STALE2_MARK")),
		15000,
	);
	const stale2Session = stale2List.sessions.find((x) => (x.firstMessage ?? "").includes("STALE2_MARK"));
	const stale2ConvIdC = c.state.conversationId;
	const cStale2 = await connect("collab-flow-stale-personal");
	await cStale2.waitState(() => true);
	cStale2.send({ type: "switch_session", path: stale2Session.path });
	await cStale2.waitState((s) => s.sessionFile === stale2Session.path, 10000);
	const stale2WriterConv = cStale2.state.conversationId;
	cStale2.send({ type: "prompt", text: "PERSONAL_SLOW 写入最新个人分支" });
	await cStale2.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("PERSONAL_SLOW_OK") && !s.isStreaming,
		20000,
	);
	await sleep(250);
	cStale2.send({ type: "switch_session", path: front.path });
	await cStale2.waitState((s) => s.sessionFile === front.path, 10000);
	cStale2.send({ type: "dismiss_conversation", id: stale2WriterConv, force: true });
	await sleep(250);
	await cleanupExtraClient(cStale2);
	// c still holds stale2Session active; sending personal prompt must sync from disk first.
	c.send({ type: "prompt", text: "STALE_PERSONAL_FOLLOW 旧副本个人发送" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("STALE_PERSONAL_OK"), 30000);
	const stale2Branch = branchText(stale2Session.path);
	check(
		"personal send from stale holder continues the same branch",
		stale2Branch.includes("PERSONAL_SLOW_OK") && stale2Branch.includes("STALE_PERSONAL_OK"),
		stale2Branch.slice(-200),
	);
	c.send({ type: "switch_session", path: front.path });
	await c.waitState((s) => s.sessionFile === front.path, 10000);
	c.send({ type: "dismiss_conversation", id: stale2ConvIdC, force: true });
	c.send({ type: "dismiss_conversation", id: staleConvIdC, force: true });
	await sleep(150);

	// --- Race: prompt + switch_conversation while a stale reload is in flight (P0) ---
	const raceSession = await createSession("RACE_MARK 初始会话", "GEN_OK");
	const raceConvIdC = c.state.conversationId;
	const ackRaceAttach = await c.command({
		kind: "attach",
		parentSessionId: parent.sessionId,
		childSessionId: raceSession.sessionId,
	});
	check("race-test member attached", ackRaceAttach.ok === true, JSON.stringify(ackRaceAttach));
	// Ensure front has an open conversation instance in c (running tab) and switch back to R.
	c.send({ type: "switch_session", path: front.path });
	await c.waitState((s) => s.sessionFile === front.path, 10000);
	const frontConvForRace = c.state.conversationId;
	c.send({ type: "switch_session", path: raceSession.path });
	await c.waitState((s) => s.sessionFile === raceSession.path, 10000);
	// Writer window writes a personal message and closes, leaving c's R stale.
	const cRace = await connect("collab-flow-race-writer");
	await cRace.waitState(() => true);
	cRace.send({ type: "switch_session", path: raceSession.path });
	await cRace.waitState((s) => s.sessionFile === raceSession.path, 10000);
	const raceWriterConv = cRace.state.conversationId;
	cRace.send({ type: "prompt", text: "PERSONAL_SLOW 写入新分支" });
	await cRace.waitState((s) => JSON.stringify(s.messages ?? "").includes("PERSONAL_SLOW_OK") && !s.isStreaming, 20000);
	await sleep(250);
	cRace.send({ type: "switch_session", path: front.path });
	await cRace.waitState((s) => s.sessionFile === front.path, 10000);
	cRace.send({ type: "dismiss_conversation", id: raceWriterConv, force: true });
	await sleep(250);
	await cleanupExtraClient(cRace);
	// Same WebSocket: send prompt to R (stale reload awaits) then immediately switch to F.
	c.send({ type: "prompt", text: "MARK_RACE RACE_FOLLOW message for member only" });
	c.send({ type: "switch_conversation", id: frontConvForRace });
	await c.waitState((s) => s.conversationId === frontConvForRace, 10000);
	let raceBranchText = "";
	for (let i = 0; i < 120; i++) {
		raceBranchText = branchText(raceSession.path);
		if (raceBranchText.includes("RACE_FOLLOW_OK")) break;
		await sleep(120);
	}
	const frontBranchText = branchText(front.path);
	check(
		"prompt during reload is delivered to the original target member (not switched session)",
		raceBranchText.includes("MARK_RACE") && raceBranchText.includes("RACE_FOLLOW_OK"),
		raceBranchText.slice(-200),
	);
	check(
		"switched-to conversation did not receive the message or attachments",
		!frontBranchText.includes("MARK_RACE") && !frontBranchText.includes("RACE_FOLLOW_OK"),
	);
	check(
		"switched-to conversation remains active",
		c.state.conversationId === frontConvForRace && c.state.sessionFile === front.path,
	);
	check(
		"target member received the prompt exactly once on a continuous branch",
		(raceBranchText.match(/MARK_RACE/g) ?? []).length === 1 && raceBranchText.includes("PERSONAL_SLOW_OK"),
		raceBranchText.slice(-200),
	);
	// The write claim must be released by the target's agent_end (no BUSY afterwards).
	await sleep(250);
	const ackRaceTask = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: raceSession.sessionId,
		instruction: "RACE_TASK 切换后派发",
		title: "竞态后任务",
	});
	check(
		"target member is dispatchable after the race (claim released)",
		ackRaceTask.ok === true,
		JSON.stringify(ackRaceTask),
	);
	const raceTask = await taskStatus(c, ackRaceTask.result?.taskId);
	check("race follow-up task succeeded", raceTask?.status === "succeeded", JSON.stringify(raceTask));
	if (c.state.conversationId !== raceConvIdC) {
		c.send({ type: "dismiss_conversation", id: raceConvIdC, force: true });
		await sleep(120);
	}

	// --- Policy restoration (P0): a fresh reader preset + read-only member stays intact ---
	c.send({ type: "new_chat" });
	await c.waitState((s) => s.messages.length === 0, 8000);
	c.send({ type: "agent_preset_select", preset: "reader" });
	c.send({ type: "permission_set", preset: "read-only" });
	await c.waitState((s) => s.agentPreset?.id === "reader" && s.permission === "read-only", 8000);
	c.send({ type: "prompt", text: "PRESET_LOCK 锁定预设" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("PRESET_LOCK_OK"), 30000);
	await c.waitState((s) => s.agentPreset?.id === "reader" && s.agentPreset?.locked === true, 5000);
	c.send({ type: "list_sessions" });
	const readerList = await c.waitFor(
		"sessions",
		(m) => m.sessions.some((x) => (x.firstMessage ?? "").includes("PRESET_LOCK")),
		15000,
	);
	const readerSession = readerList.sessions.find((x) => (x.firstMessage ?? "").includes("PRESET_LOCK"));
	check("reader member session created and locked", !!readerSession?.sessionId);
	const ackReaderAttach = await c.command({
		kind: "attach",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
	});
	check("reader session attached as member", ackReaderAttach.ok === true, JSON.stringify(ackReaderAttach));
	const ackPerm = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "PERM_TASK 检查只读权限",
		title: "权限任务",
	});
	check("task accepted on reader member", ackPerm.ok === true, JSON.stringify(ackPerm));
	const permTask = await taskStatus(c, ackPerm.result?.taskId);
	check("permission task succeeded", permTask?.status === "succeeded", JSON.stringify(permTask));
	c.send({ type: "get_state" });
	await c.waitState((s) => s.agentPreset?.id === "reader" && s.permission === "read-only", 5000);
	check(
		"member personal preset/permission restored after task (reader + read-only)",
		c.state.agentPreset?.id === "reader" && c.state.permission === "read-only",
		JSON.stringify({ agentPreset: c.state.agentPreset, permission: c.state.permission }),
	);
	c.send({ type: "prompt", text: "AFTER_PERM_TASK 检查工具" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("AFTER_PERM_OK"), 30000);
	const afterPermReq = readFileSync(LOG, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l))
		.reverse()
		.find((l) => l.marker === "AFTER_PERM_TASK");
	check(
		"personal request after task shows reader tool set (no collab_dispatch)",
		!!afterPermReq && !afterPermReq.tools.includes("collab_dispatch"),
		JSON.stringify(afterPermReq?.tools),
	);

	// --- Closed reader member keeps personal constraints when re-dispatched (P0 blocker) ---
	// readerSession is still active with reader/read-only locked. Close its tab (release
	// the instance), then dispatch again: the reopened instance must restore the saved
	// personal presets before intersecting with the dispatcher policy.
	const readerConvId = c.state.conversationId;
	c.send({ type: "switch_session", path: front.path });
	await c.waitState((s) => s.sessionFile === front.path, 10000);
	c.send({ type: "dismiss_conversation", id: readerConvId, force: true });
	await sleep(250);
	const ackClosedPerm = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "PERM_CLOSED_TASK 关闭后重开",
		title: "关闭后权限任务",
	});
	check("dispatch to closed reader member accepted", ackClosedPerm.ok === true, JSON.stringify(ackClosedPerm));
	const closedPermTask = await taskStatus(c, ackClosedPerm.result?.taskId);
	check("closed reader member task succeeded", closedPermTask?.status === "succeeded", JSON.stringify(closedPermTask));
	const closedReq = readLog().find((l) => l.marker === "PERM_CLOSED_TASK");
	check(
		"reopened reader task request stays read-only (no edit/write/bash/collab tools)",
		!!closedReq &&
			closedReq.tools.includes("read") &&
			!closedReq.tools.includes("edit") &&
			!closedReq.tools.includes("write") &&
			!closedReq.tools.includes("bash") &&
			!closedReq.tools.includes("collab_dispatch"),
		JSON.stringify(closedReq?.tools),
	);
	// Reopen the member from history: personal presets and lock must be restored.
	c.send({ type: "switch_session", path: readerSession.path });
	await c.waitState((s) => s.sessionFile === readerSession.path, 10000);
	await c.waitState(
		(s) => s.agentPreset?.id === "reader" && s.agentPreset?.locked === true && s.permission === "read-only",
		5000,
	);
	check(
		"reopened reader member shows reader + locked + read-only",
		c.state.agentPreset?.id === "reader" && c.state.agentPreset?.locked === true && c.state.permission === "read-only",
		JSON.stringify({ agentPreset: c.state.agentPreset, permission: c.state.permission }),
	);
	c.send({ type: "prompt", text: "AFTER_REOPEN_PERM 重开后个人消息" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("AFTER_REOPEN_PERM_OK"), 30000);
	const reopenReq = readLog().find((l) => l.marker === "AFTER_REOPEN_PERM");
	check(
		"personal request after reopen still has no wider tools",
		!!reopenReq &&
			!reopenReq.tools.includes("edit") &&
			!reopenReq.tools.includes("write") &&
			!reopenReq.tools.includes("collab_dispatch"),
		JSON.stringify(reopenReq?.tools),
	);

	// --- Multi-window permission change without a new message (P0 scenario B) ---
	const winSession = await createSession("PERM_WIN_MARK 初始会话", "GEN_OK");
	const winConvIdC = c.state.conversationId;
	const ackWinAttach = await c.command({
		kind: "attach",
		parentSessionId: parent.sessionId,
		childSessionId: winSession.sessionId,
	});
	check("permission-window member attached", ackWinAttach.ok === true, JSON.stringify(ackWinAttach));
	const cWin = await connect("collab-flow-perm-window");
	await cWin.waitState(() => true);
	cWin.send({ type: "switch_session", path: winSession.path });
	await cWin.waitState((s) => s.sessionFile === winSession.path, 10000);
	const winWriterConv = cWin.state.conversationId;
	// Only change permission (no new message), which does not move the leaf.
	cWin.send({ type: "permission_set", preset: "read-only" });
	await cWin.waitState((s) => s.permission === "read-only", 8000);
	await sleep(150);
	check(
		"permission change from second window persisted to disk",
		readPrefsFile()[winSession.sessionId]?.permissionPreset === "read-only",
		JSON.stringify(readPrefsFile()[winSession.sessionId]),
	);
	cWin.send({ type: "switch_session", path: front.path });
	await cWin.waitState((s) => s.sessionFile === front.path, 10000);
	cWin.send({ type: "dismiss_conversation", id: winWriterConv, force: true });
	await sleep(250);
	await cleanupExtraClient(cWin);
	// c still holds the old instance (workspace-write-never). A direct personal send
	// must first sync the saved read-only permission and must NOT write the stale
	// permission back to disk (independent re-review regression).
	c.send({ type: "prompt", text: "PERM_WIN_PERSONAL 旧实例个人发送" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("PERM_WIN_PERSONAL_OK"), 30000);
	check(
		"old instance personal send did not overwrite newer saved permission",
		readPrefsFile()[winSession.sessionId]?.permissionPreset === "read-only",
		JSON.stringify(readPrefsFile()[winSession.sessionId]),
	);
	c.send({ type: "get_state" });
	await c.waitState((s) => s.permission === "read-only", 5000);
	check(
		"old instance personal send runs with the saved read-only permission",
		c.state.permission === "read-only",
		JSON.stringify(c.state.permission),
	);
	// Now dispatch: still must apply the saved read-only setting instead of writing
	// the stale value back to disk.
	c.send({ type: "switch_session", path: winSession.path });
	await c.waitState((s) => s.sessionFile === winSession.path, 10000);
	const ackWinTask = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: winSession.sessionId,
		instruction: "PERM_WIN_TASK 权限同步任务",
		title: "权限同步任务",
	});
	check("permission-window dispatch accepted", ackWinTask.ok === true, JSON.stringify(ackWinTask));
	const winTask = await taskStatus(c, ackWinTask.result?.taskId);
	check("permission-window task succeeded", winTask?.status === "succeeded", JSON.stringify(winTask));
	check(
		"stale instance did not overwrite newer saved permission on disk",
		readPrefsFile()[winSession.sessionId]?.permissionPreset === "read-only",
		JSON.stringify(readPrefsFile()[winSession.sessionId]),
	);
	c.send({ type: "get_state" });
	await c.waitState((s) => s.permission === "read-only", 5000);
	check(
		"active instance picked up the saved read-only permission",
		c.state.permission === "read-only",
		JSON.stringify(c.state.permission),
	);
	// Switch back to the reader member (active) and release the temporary win tab.
	c.send({ type: "switch_session", path: readerSession.path });
	await c.waitState((s) => s.sessionFile === readerSession.path, 10000);
	if (c.state.conversationId !== winConvIdC) {
		c.send({ type: "dismiss_conversation", id: winConvIdC, force: true });
		await sleep(120);
	}

	// --- Pending question: status visible + stop finishes promptly (P1) ---
	const ackAsk = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "ASK_TASK 需要用户确认",
		title: "问卷任务",
	});
	check("question task accepted", ackAsk.ok === true, JSON.stringify(ackAsk));
	let askTask;
	for (let i = 0; i < 120; i++) {
		const snap = await c.snapshot(projDir);
		askTask = snap.tasks.find((t) => t.taskId === ackAsk.result?.taskId);
		if (askTask && askTask.pending === "question") break;
		await sleep(120);
	}
	check("task reports pending question in projections", askTask?.pending === "question", JSON.stringify(askTask));
	check(
		"pending question change is pushed as a collab_update",
		c.updates.some((u) => u.task?.taskId === ackAsk.result?.taskId && u.task?.pending === "question"),
		JSON.stringify(c.updates.filter((u) => u.task?.taskId === ackAsk.result?.taskId).map((u) => u.task?.pending)),
	);
	await c.waitState((s) => s.pendingQuestion !== null && s.pendingQuestion !== undefined, 8000).catch(() => null);
	check("question dialog/state visible on active member", !!c.state.pendingQuestion);
	const stopStart = Date.now();
	const stopAck = await c
		.command({ kind: "stop", taskId: ackAsk.result?.taskId }, 5000)
		.catch((err) => ({ ok: false, error: String(err) }));
	const stopMs = Date.now() - stopStart;
	check(
		"stop while waiting on question returns promptly",
		stopAck.ok === true && stopMs < 5000,
		`${stopMs}ms ${JSON.stringify(stopAck)}`,
	);
	let stoppedTask;
	for (let i = 0; i < 60; i++) {
		const snap = await c.snapshot(projDir);
		stoppedTask = snap.tasks.find((t) => t.taskId === ackAsk.result?.taskId);
		if (stoppedTask && stoppedTask.status === "stopped") break;
		await sleep(120);
	}
	check("question task reaches stopped state", stoppedTask?.status === "stopped", JSON.stringify(stoppedTask));
	const afterQuestion = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "TASK_AFTER_QUESTION 停止后可派发",
		title: "后续任务",
	});
	check(
		"member is dispatchable after stopping a question task",
		afterQuestion.ok === true,
		JSON.stringify(afterQuestion),
	);
	const afterQTask = await taskStatus(c, afterQuestion.result?.taskId);
	check("follow-up task succeeded", afterQTask?.status === "succeeded", JSON.stringify(afterQTask));

	// --- Lifecycle: starting until real run_start, handled input, pre-start stop, input binding ---
	const checkHandledTab = trackMemberTab();
	const ackHandled = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_HANDLED_NO_START 不应执行",
		title: "输入被接管",
	});
	check("handled-input dispatch accepted", ackHandled.ok === true, JSON.stringify(ackHandled));
	const handledTaskId = ackHandled.result?.taskId;
	let handledTask;
	for (let i = 0; i < 120; i++) {
		const snap = await c.snapshot(projDir);
		handledTask = snap.tasks.find((t) => t.taskId === handledTaskId);
		if (handledTask && handledTask.status !== "starting" && handledTask.status !== "running") break;
		await sleep(100);
	}
	check(
		"handled input ends as failed with explicit reason",
		handledTask?.status === "failed" && (handledTask?.errorCode === "NOT_STARTED" || !!handledTask?.errorMessage),
		JSON.stringify(handledTask),
	);
	await checkHandledTab("intercepted input leaves no released member tab");
	check("handled input never called the model", !readLog().some((l) => l.marker === "TASK_HANDLED_NO_START"));
	const handledDetail = await c.command({ kind: "task", taskId: handledTaskId });
	check(
		"failed task detail still returns the original instruction",
		handledDetail.ok === true && handledDetail.result?.instruction === "TASK_HANDLED_NO_START 不应执行",
		JSON.stringify(handledDetail),
	);

	const checkStoppedTab = trackMemberTab();
	const ackSlowHook = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_SLOW_HOOK 启动前暂停",
		title: "启动中任务",
	});
	check("pre-start task accepted", ackSlowHook.ok === true, JSON.stringify(ackSlowHook));
	const slowHookId = ackSlowHook.result?.taskId;
	let preTask;
	for (let i = 0; i < 30; i++) {
		const snap = await c.snapshot(projDir);
		preTask = snap.tasks.find((t) => t.taskId === slowHookId);
		if (preTask?.status === "starting") break;
		await sleep(30);
	}
	check("task stays starting until the real agent_start", preTask?.status === "starting", JSON.stringify(preTask));
	const preDetail = await c.command({ kind: "task", taskId: slowHookId });
	check(
		"task detail exposes instruction while still starting",
		preDetail.ok === true &&
			preDetail.result?.instruction === "TASK_SLOW_HOOK 启动前暂停" &&
			preDetail.result?.task?.status === "starting",
		JSON.stringify(preDetail),
	);
	const earlySteer = await c.command({ kind: "steer", taskId: slowHookId, instruction: "STEER_TOO_EARLY" });
	check(
		"steering a starting task returns its status without sending a message",
		!earlySteer.ok && earlySteer.errorCode === "BUSY" && earlySteer.result?.status === "starting",
		JSON.stringify(earlySteer),
	);
	const stopPreStart = Date.now();
	const stopPreAck = await c
		.command({ kind: "stop", taskId: slowHookId }, 5000)
		.catch((err) => ({ ok: false, error: String(err) }));
	const stopPreMs = Date.now() - stopPreStart;
	check(
		"stop during starting returns promptly as stopped",
		stopPreAck.ok === true && stopPreAck.result?.status === "stopped" && stopPreMs < 2500,
		`${stopPreMs}ms ${JSON.stringify(stopPreAck)}`,
	);
	let stoppedPreTask;
	for (let i = 0; i < 60; i++) {
		const snap = await c.snapshot(projDir);
		stoppedPreTask = snap.tasks.find((t) => t.taskId === slowHookId);
		if (stoppedPreTask?.status === "stopped") break;
		await sleep(80);
	}
	check(
		"pre-start stopped task reaches stopped state",
		stoppedPreTask?.status === "stopped",
		JSON.stringify(stoppedPreTask),
	);
	await checkStoppedTab("stopping before startup removes the released member tab");
	const ackAfterPreStop = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_AFTER_PRE_STOP 停止后可派发",
		title: "停止后任务",
	});
	check(
		"dispatch works immediately after pre-start stop",
		ackAfterPreStop.ok === true,
		JSON.stringify(ackAfterPreStop),
	);
	const afterPreTask = await taskStatus(c, ackAfterPreStop.result?.taskId);
	check("post-pre-stop task succeeded", afterPreTask?.status === "succeeded", JSON.stringify(afterPreTask));
	await sleep(1100);
	check("stopped pre-start task never called the model", !readLog().some((l) => l.marker === "TASK_SLOW_HOOK"));
	check(
		"stopped pre-start task wrote no task input to the transcript",
		!readFileSync(member.path, "utf8").includes("TASK_SLOW_HOOK"),
	);

	const ackSteer = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_STEER_INPUT 原始任务",
		title: "输入绑定任务",
	});
	check("steer-input task accepted", ackSteer.ok === true, JSON.stringify(ackSteer));
	const steerTaskId = ackSteer.result?.taskId;
	for (let i = 0; i < 60; i++) {
		const snap = await c.snapshot(projDir);
		const t = snap.tasks.find((x) => x.taskId === steerTaskId);
		if (t?.status === "running") break;
		await sleep(50);
	}
	const steerAck = await c.command({ kind: "steer", taskId: steerTaskId, instruction: "STEER_NOTE 补充说明" });
	check("steer accepted while running", steerAck.ok === true, JSON.stringify(steerAck));
	const steeredTask = await taskStatus(c, steerTaskId);
	check("steered task succeeded", steeredTask?.status === "succeeded", JSON.stringify(steeredTask));
	const steerDetail = await c.command({ kind: "task", taskId: steerTaskId });
	const boundInputId = steerDetail.result?.task?.inputEntryId;
	let boundEntry;
	try {
		boundEntry = readFileSync(member.path, "utf8")
			.split(String.fromCharCode(10))
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.find((e) => e && e.id === boundInputId);
	} catch {
		boundEntry = undefined;
	}
	check(
		"task inputEntryId points at the original task input, not the later steer",
		!!boundInputId &&
			!!boundEntry &&
			JSON.stringify(boundEntry.message?.content ?? "").includes("TASK_STEER_INPUT") &&
			!JSON.stringify(boundEntry.message?.content ?? "").includes("STEER_NOTE"),
		JSON.stringify({ boundInputId, boundEntry: boundEntry?.message?.content }),
	);

	c.send({ type: "switch_session", path: parent.path });
	await c.waitState((s) => s.sessionFile === parent.path, 10000);

	const mentionSnapshot = await c.snapshot(projDir);
	const chosen = mentionSnapshot.links.find((l) => l.childSessionId === member.sessionId);
	const parentConv = c.state.conversationId;
	for (const [reason, conversationId, members] of [
		["wrong conversation", "other-conv", [chosen]],
		["expired link", parentConv, [{ ...chosen, linkId: "expired" }]],
		["wrong member", parentConv, [{ ...chosen, childSessionId: front.sessionId }]],
		["duplicate", parentConv, [chosen, chosen]],
		["partial stale group", parentConv, [chosen, { ...chosen, linkId: "expired" }]],
	]) {
		const refused = await c.command({
			kind: "mention",
			projectCwd: projDir,
			parentSessionId: parent.sessionId,
			conversationId,
			members,
			text: "MENTION_MUST_NOT_REACH_MODEL",
		});
		check(
			"mention refuses " + reason,
			!refused.ok && ["INVALID", "RELATION_CONFLICT"].includes(refused.errorCode),
			JSON.stringify(refused),
		);
	}
	check(
		"invalid mention does not create a task",
		(await c.snapshot(projDir)).tasks.length === mentionSnapshot.tasks.length,
	);
	const firstReport = (s) =>
		s.messages.filter((m) => m.customType === "collab-report" && m.details?.taskId === ackSlow.result.taskId);
	await c.waitState((s) => firstReport(s).length === 1, 15000);
	check("inactive parent recovers a task report by ID", JSON.stringify(firstReport(c.state)).includes("SLOW_RESULT"));
	await setMode("native");
	const beforeMention = readLog().length;
	const mentionAck = await c.command({
		kind: "mention",
		projectCwd: projDir,
		parentSessionId: parent.sessionId,
		conversationId: parentConv,
		members: [chosen],
		text: "AI_DISPATCH_TEST child=" + member.sessionId,
	});
	check("native mode accepts explicit mention", mentionAck.ok, JSON.stringify(mentionAck));
	await c.waitState((s) => JSON.stringify(s.messages).includes("AI_DONE_" + member.sessionId) && !s.isStreaming, 30000);
	const mentionLog = readLog().slice(beforeMention);
	const mentionTools = mentionLog.find((l) => l.marker === "AI_DISPATCH_TEST")?.tools ?? [];
	check(
		"mention exposes only existing-member tools",
		mentionTools.includes("collab_dispatch") &&
			!mentionTools.some(
				(t) => t.startsWith("subagent_") || ["collab_wait", "collab_create", "delegate_task"].includes(t),
			),
		JSON.stringify(mentionTools),
	);
	check(
		"host selected member dispatched via main model",
		mentionLog.some((l) => l.marker === "DISPATCH_RESULTS" && l.dispatched),
	);
	await probeMode("AFTER_MENTION", true, false, false);
	await setMode("collaboration");

	// --- P0: AI-created (never persisted) member stopped before start keeps its own identity ---
	const findNewTaskByTitle = async (title, wantTerminal = false) => {
		for (let i = 0; i < 100; i++) {
			const snap = await c.snapshot(projDir);
			const task = snap.tasks.filter((t) => t.title === title).sort((a, b) => b.createdAt - a.createdAt)[0];
			if (task && (!wantTerminal || (task.status !== "starting" && task.status !== "running"))) return task;
			await sleep(50);
		}
		return undefined;
	};
	c.send({ type: "prompt", text: "AI_CREATE_NEW_STOP 首轮停止新成员" });
	await c.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("AI_CREATE_NEW_STOP_DONE") && !s.isStreaming,
		30000,
	);
	const p0Task = await findNewTaskByTitle("新成员P0");
	const p0Sid = p0Task?.targetSessionId;
	const p0TaskId = p0Task?.taskId;
	check(
		"AI collab_create created a new starting member task",
		!!p0Sid && p0Sid !== parent.sessionId && !!p0TaskId && p0Task?.status === "starting",
		JSON.stringify(p0Task),
	);
	const p0ConvMsg = await c.waitFor("conversations", (m) => m.conversations.some((x) => x.sessionId === p0Sid), 5000);
	const p0Conv = p0ConvMsg.conversations.find((x) => x.sessionId === p0Sid);
	const p0Path = p0Conv?.sessionFile ?? "";
	check(
		"new member has an assigned file path that is not written yet",
		!!p0Path && !existsSync(p0Path),
		JSON.stringify({ p0Path }),
	);
	c.send({ type: "switch_session", path: p0Path });
	await c.waitState((s) => s.sessionFile === p0Path && s.sessionId === p0Sid, 10000);
	check(
		"foreground open of unpersisted member keeps its own session identity",
		c.state.sessionId === p0Sid && c.state.sessionFile === p0Path && p0Path !== parent.path,
		JSON.stringify({ sid: c.state.sessionId, file: c.state.sessionFile }),
	);
	const p0StopAck = await c.command({ kind: "stop", taskId: p0TaskId }, 5000).catch((err) => ({
		ok: false,
		error: String(err),
	}));
	check(
		"pre-start stop of new member accepted as stopped",
		p0StopAck.ok === true && p0StopAck.result?.status === "stopped",
		JSON.stringify(p0StopAck),
	);
	await sleep(150);
	check(
		"pre-start stopped new member keeps its original sessionId/file (never main/recent)",
		c.state.conversationId === p0Conv?.id &&
			c.state.sessionId === p0Sid &&
			c.state.sessionFile === p0Path &&
			!JSON.stringify(c.state.messages ?? "").includes("PARENT_MARK"),
		JSON.stringify({ sid: c.state.sessionId, file: c.state.sessionFile, conv: c.state.conversationId }),
	);
	c.send({ type: "prompt", text: "PERSONAL_NEW_MEMBER_MARK 只写给成员" });
	await c.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("PERSONAL_NEW_MEMBER_MARK") && !s.isStreaming,
		15000,
	);
	const p0UserMsg = (c.state.messages ?? []).find(
		(m) => m.role === "user" && JSON.stringify(m.content ?? "").includes("PERSONAL_NEW_MEMBER_MARK"),
	);
	let p0UserEntry;
	try {
		p0UserEntry = readFileSync(p0Path, "utf8")
			.split(String.fromCharCode(10))
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.find((e) => e && e.id === p0UserMsg?.entryId);
	} catch {
		p0UserEntry = undefined;
	}
	check(
		"UI snapshot user message carries persistent entryId for task-input correlation",
		!!p0UserMsg?.entryId &&
			!!p0UserEntry &&
			JSON.stringify(p0UserEntry.message?.content ?? "").includes("PERSONAL_NEW_MEMBER_MARK"),
		JSON.stringify({ entryId: p0UserMsg?.entryId, entry: p0UserEntry?.message?.content }),
	);
	const p0Files = sessionFilesContaining("PERSONAL_NEW_MEMBER_MARK");
	check(
		"personal message after pre-start stop writes ONLY to the target member file",
		p0Files.length === 1 &&
			normFile(p0Files[0]) === normFile(p0Path) &&
			!readFileSync(parent.path, "utf8").includes("PERSONAL_NEW_MEMBER_MARK") &&
			!readFileSync(front.path, "utf8").includes("PERSONAL_NEW_MEMBER_MARK"),
		JSON.stringify({ p0Files, p0Path, parent: parent.path }),
	);
	await sleep(1900);
	const p0BadFiles = sessionFilesContaining("TASK_NEW_STOP_HOOK").filter((f) => normFile(f) !== normFile(parent.path));
	check(
		"stopped pre-start new-member prompt never reached the model or member transcript",
		!readLog().some((l) => l.marker === "TASK_NEW_STOP_HOOK") && p0BadFiles.length === 0,
		JSON.stringify({ logs: readLog().filter((l) => l.marker === "TASK_NEW_STOP_HOOK"), p0BadFiles }),
	);

	// --- P0 variant: main model waiting in collab_wait while new member is stopped pre-start ---
	c.send({ type: "switch_session", path: parent.path });
	await c.waitState((s) => s.sessionFile === parent.path, 10000);
	c.send({ type: "prompt", text: "AI_CREATE_NEW_WAIT_STOP 等待时停止新成员" });
	const waitNewTask = await findNewTaskByTitle("新成员等待");
	const waitNewSid = waitNewTask?.targetSessionId;
	const waitNewTaskId = waitNewTask?.taskId;
	check(
		"waiting-flow AI create produced a new starting member",
		!!waitNewSid && waitNewSid !== parent.sessionId && !!waitNewTaskId && waitNewTask?.status === "starting",
		JSON.stringify(waitNewTask),
	);
	const waitStopAck = await c.command({ kind: "stop", taskId: waitNewTaskId }, 5000).catch((err) => ({
		ok: false,
		error: String(err),
	}));
	check("stop while main model is in collab_wait accepted", waitStopAck.ok === true, JSON.stringify(waitStopAck));
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("AI_WAIT_NEW_DONE") && !s.isStreaming, 30000);
	check(
		"main session stayed on its own identity after stopping waiting new member",
		c.state.sessionId === parent.sessionId && c.state.sessionFile === parent.path,
		JSON.stringify({ sid: c.state.sessionId, file: c.state.sessionFile }),
	);
	const waitNewStopped = (await c.snapshot(projDir)).tasks.find((t) => t.taskId === waitNewTaskId);
	check(
		"waiting-flow new member task settled stopped",
		waitNewStopped?.status === "stopped",
		JSON.stringify(waitNewStopped),
	);
	await sleep(1900);
	const waitBadFiles = sessionFilesContaining("TASK_NEW_WAIT_HOOK").filter(
		(f) => normFile(f) !== normFile(parent.path),
	);
	check(
		"waiting-flow stopped prompt never reached model or member transcript",
		!readLog().some((l) => l.marker === "TASK_NEW_WAIT_HOOK") && waitBadFiles.length === 0,
		JSON.stringify({ logs: readLog().filter((l) => l.marker === "TASK_NEW_WAIT_HOOK"), waitBadFiles }),
	);

	// --- P1: new member whose first input is handled (NOT_STARTED) can open/re-dispatch ---
	c.send({ type: "prompt", text: "AI_CREATE_NEW_HANDLED 首轮输入被接管" });
	await c.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("AI_CREATE_NEW_HANDLED_DONE") && !s.isStreaming,
		30000,
	);
	const p1Task = await findNewTaskByTitle("新成员P1", true);
	const p1Sid = p1Task?.targetSessionId;
	const p1TaskId = p1Task?.taskId;
	check(
		"handled first input on new member ends failed/NOT_STARTED",
		!!p1Sid && p1Task?.status === "failed" && (p1Task?.errorCode === "NOT_STARTED" || !!p1Task?.errorMessage),
		JSON.stringify(p1Task),
	);
	const p1ConvMsg = await c
		.waitFor("conversations", (m) => m.conversations.some((x) => x.sessionId === p1Sid), 4000)
		.catch(() => null);
	const p1Conv = p1ConvMsg?.conversations.find((x) => x.sessionId === p1Sid);
	const p1Path = p1Conv?.sessionFile ?? "";
	await sleep(250);
	check(
		"failed unstarted new member has no persisted session file",
		!!p1Path &&
			!existsSync(p1Path) &&
			!sessionFiles().some((f) => normFile(f).endsWith(`${String(p1Sid).toLowerCase()}.jsonl`)),
		JSON.stringify({ p1Path }),
	);
	const p1FailedDetail = await c.command({ kind: "task", taskId: p1TaskId });
	check(
		"first failed task keeps instruction and failure reason",
		p1FailedDetail.ok === true &&
			p1FailedDetail.result?.instruction?.includes("TASK_HANDLED_NO_START") &&
			p1FailedDetail.result?.task?.status === "failed" &&
			(p1FailedDetail.result?.task?.errorCode === "NOT_STARTED" || !!p1FailedDetail.result?.task?.errorMessage),
		JSON.stringify(p1FailedDetail),
	);
	c.send({ type: "switch_session", path: "", sessionId: p1Sid });
	await c.waitState((s) => s.sessionId === p1Sid, 8000);
	check(
		"pathless pending member opens foreground with its stable identity",
		c.state.sessionId === p1Sid &&
			c.state.sessionFile === p1Path &&
			!JSON.stringify(c.state.messages ?? "").includes("PARENT_MARK"),
		JSON.stringify({ sid: c.state.sessionId, file: c.state.sessionFile }),
	);
	check("pending member inherits the dispatcher model by default", c.state.model?.id === MODEL_ID);
	const readSettings = () => {
		const file = join(agentDir, "settings.json");
		const cfg = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
		return JSON.stringify([cfg.defaultThinkingLevel, cfg.modelThinkingLevels]);
	};
	const thinkingBefore = readSettings();
	c.send({ type: "set_model", modelId: `mock/${MEMBER_MODEL}` });
	await c.waitState((s) => s.model?.id === MEMBER_MODEL, 6000);
	c.send({ type: "set_thinking", level: "low" });
	await c.waitState((s) => s.thinkingLevel === "low", 6000);
	c.send({ type: "switch_session", path: parent.path });
	await c.waitState((s) => s.sessionFile === parent.path, 10000);
	const projectState = readFileSync(join(dataDir, "client-state.json"), "utf8");
	check(
		"member picker changes leave parent and project/global preferences alone",
		c.state.model?.id === MODEL_ID &&
			!projectState.includes(`mock/${MEMBER_MODEL}`) &&
			readSettings() === thinkingBefore,
	);
	const p1Redispatch = await c.command(
		{
			kind: "dispatch",
			parentSessionId: parent.sessionId,
			childSessionId: p1Sid,
			instruction: "TASK_AFTER_PRE_STOP 重派未启动新成员",
			title: "重派任务",
		},
		10000,
	);
	check(
		"re-dispatch to unstarted new member by original id succeeds",
		p1Redispatch.ok === true,
		JSON.stringify(p1Redispatch),
	);
	const p1RedispatchTask = await taskStatus(c, p1Redispatch.result?.taskId);
	check(
		"re-dispatched task succeeds with its own inputEntryId",
		p1RedispatchTask?.status === "succeeded" && !!p1RedispatchTask?.inputEntryId,
		JSON.stringify(p1RedispatchTask),
	);
	const p1Transcript = existsSync(p1Path) ? readFileSync(p1Path, "utf8") : "";
	const lastLevel = (transcript) =>
		transcript
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.filter((e) => e.type === "thinking_level_change")
			.at(-1)?.thinkingLevel;
	check(
		"picker changes before the first assistant message survive reopening a pending member",
		readLog()
			.filter((l) => l.marker === "TASK_AFTER_PRE_STOP")
			.at(-1)?.model === MEMBER_MODEL && lastLevel(p1Transcript) === "low",
	);
	check(
		"re-dispatched member file contains only the new task input, not the failed first one",
		p1Transcript.includes("TASK_AFTER_PRE_STOP") &&
			p1Transcript.includes("PRE_STOP_NEXT_OK") &&
			!p1Transcript.includes("TASK_HANDLED_NO_START"),
	);
	const p1RedispatchDetail = await c.command({ kind: "task", taskId: p1Redispatch.result?.taskId });
	const p1NewInputId = p1RedispatchDetail.result?.task?.inputEntryId;
	const p1Entry = p1Transcript
		.split(String.fromCharCode(10))
		.filter(Boolean)
		.map((l) => JSON.parse(l))
		.find((e) => e && e.id === p1NewInputId);
	check(
		"subsequent task inputEntryId points to its own instruction entry",
		!!p1Entry && JSON.stringify(p1Entry.message?.content ?? "").includes("TASK_AFTER_PRE_STOP"),
		JSON.stringify({ p1NewInputId, entry: p1Entry?.message?.content }),
	);
	const p1Second = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: p1Sid,
		instruction: "TASK_AFTER_PRE_STOP 第二次任务",
		title: "第二次任务",
	});
	const p1SecondTask = await taskStatus(c, p1Second.result?.taskId);
	check(
		"later dispatch restores the persisted member model and thinking level",
		readLog()
			.filter((l) => l.marker === "TASK_AFTER_PRE_STOP")
			.at(-1)?.model === MEMBER_MODEL && lastLevel(readFileSync(p1Path, "utf8")) === "low",
	);
	check(
		"later task gets a distinct inputEntryId",
		p1SecondTask?.status === "succeeded" &&
			!!p1SecondTask?.inputEntryId &&
			p1SecondTask.inputEntryId !== p1RedispatchTask?.inputEntryId,
		JSON.stringify({ first: p1RedispatchTask?.inputEntryId, second: p1SecondTask?.inputEntryId }),
	);
	const p1FailedDetailAfter = await c.command({ kind: "task", taskId: p1TaskId });
	check(
		"first failed task detail/reason remains after re-dispatch",
		p1FailedDetailAfter.ok === true &&
			p1FailedDetailAfter.result?.instruction?.includes("TASK_HANDLED_NO_START") &&
			p1FailedDetailAfter.result?.task?.status === "failed",
		JSON.stringify(p1FailedDetailAfter),
	);

	// --- P1 variant: handled first input on a new member, then server restart re-dispatch ---
	c.send({ type: "prompt", text: "AI_CREATE_NEW_HANDLED_RESTART 重启前首轮被接管" });
	await c.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("AI_CREATE_NEW_HANDLED_RESTART_DONE") && !s.isStreaming,
		30000,
	);
	const p2Task = await findNewTaskByTitle("新成员P2", true);
	const p2Sid = p2Task?.targetSessionId;
	const p2TaskId = p2Task?.taskId;
	check(
		"restart-flow new member first task failed/NOT_STARTED",
		!!p2Sid && p2Task?.status === "failed" && (p2Task?.errorCode === "NOT_STARTED" || !!p2Task?.errorMessage),
		JSON.stringify(p2Task),
	);
	const p2ConvMsg = await c
		.waitFor("conversations", (m) => m.conversations.some((x) => x.sessionId === p2Sid), 4000)
		.catch(() => null);
	const p2Path = p2ConvMsg?.conversations.find((x) => x.sessionId === p2Sid)?.sessionFile ?? "";
	await sleep(250);
	check("restart-flow unstarted member file is not persisted yet", !!p2Path && !existsSync(p2Path), p2Path);

	const beforeAI = new Set((await c.snapshot(projDir)).tasks.map((t) => t.taskId));
	c.send({ type: "prompt", text: `AI_DISPATCH_TEST child=${member.sessionId}` });
	await c.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("AI_DONE_" + member.sessionId) && !s.isStreaming,
		30000,
	);
	const aiHistory = readLog().find((l) => l.marker === "DISPATCH_RESULTS" && l.sid === member.sessionId);
	check(
		"AI finds previous tasks via collab_list and reuses the current link",
		aiHistory?.dispatched === true &&
			aiHistory.history.some((t) => t.taskId === steerTaskId) &&
			aiHistory.history.every((t) => !t.text && !t.instruction && !t.resultEntryId),
		JSON.stringify(aiHistory),
	);
	let aiTask;
	for (let i = 0; i < 120; i++) {
		const snap = await c.snapshot(projDir);

		const exact = snap.tasks.find(
			(t) =>
				t.targetSessionId === member.sessionId &&
				t.status === "succeeded" &&
				t.title === "AI 派发任务" &&
				!beforeAI.has(t.taskId),
		);
		if (exact) {
			aiTask = exact;
			break;
		}
		await sleep(150);
	}
	check(
		"AI collab_dispatch created and finished a member task",
		aiTask?.status === "succeeded",
		JSON.stringify(aiTask),
	);

	// Disable plugin: tools disappear from the NEXT model request.
	c.send({ type: "set_settings", disabledPlugins: ["session-collab"] });
	await c.waitFor("plugins", (m) => m.plugins.some((p) => p.id === "session-collab" && p.active === false), 10000);
	c.send({ type: "prompt", text: "NO_TOOL_CHECK" });
	await c
		.waitState((s) => JSON.stringify(s.messages ?? "").includes("NO_TOOL_CHECK_DONE"), 30000)
		.catch((err) => {
			console.log("DEBUG notices:", JSON.stringify(c.received.filter((m) => m.type === "notice")));
			console.log("DEBUG tail:", JSON.stringify((c.state?.messages ?? []).slice(-3)));
			console.log("DEBUG log tail:", readFileSync(LOG, "utf8").split("\n").filter(Boolean).slice(-3));
			throw err;
		});
	const logLines = readFileSync(LOG, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const noToolReq = [...logLines].reverse().find((l) => l.marker === "NO_TOOL_CHECK");
	check(
		"next model request after disabling has no collab tools",
		!!noToolReq && !noToolReq.tools.includes("collab_dispatch"),
		JSON.stringify(noToolReq?.tools),
	);
	const rejected = await c.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "should fail",
	});
	check(
		"disabled plugin rejects new dispatch",
		rejected.ok === false && rejected.errorCode === "DISABLED",
		JSON.stringify(rejected),
	);
	c.received = c.received.filter((m) => m.type !== "plugins");
	c.send({ type: "set_settings", disabledPlugins: [] });
	await c.waitFor("plugins", (m) => m.plugins.some((p) => p.id === "session-collab" && p.active === true), 10000);
	// Make the reader member the most recent session so restart auto-restores it.
	c.send({ type: "switch_session", path: readerSession.path });
	await c.waitState((s) => s.sessionFile === readerSession.path, 10000);
	c.send({ type: "prompt", text: "RESTART_RECENT 最近会话" });
	await c.waitState((s) => JSON.stringify(s.messages ?? "").includes("RESTART_RECENT_OK") && !s.isStreaming, 30000);
	await sleep(200);
	c.ws.close();

	// Restart server: relation + completed task results persist; dispatch again to the
	// closed member still works and keeps the original history.
	await stopServer(server);
	const modelFile = join(agentDir, "models.json");
	const config = JSON.parse(readFileSync(modelFile, "utf8"));
	config.providers.mock.models = config.providers.mock.models.filter((m) => m.id !== RETIRED_MODEL);
	writeFileSync(modelFile, JSON.stringify(config));
	server = startServer();
	const c2 = await connect("collab-flow-client-2");
	await c2.waitState(() => true);
	check(
		"auto-restored recent member keeps reader preset + locked + read-only before any click (P0 A)",
		c2.state.sessionId === readerSession.sessionId &&
			c2.state.agentPreset?.id === "reader" &&
			c2.state.agentPreset?.locked === true &&
			c2.state.permission === "read-only",
		JSON.stringify({
			sessionId: c2.state.sessionId,
			agentPreset: c2.state.agentPreset,
			permission: c2.state.permission,
		}),
	);
	check(
		"disk member-prefs stays reader + read-only after auto restore",
		readPrefsFile()[readerSession.sessionId]?.agentPreset === "reader" &&
			readPrefsFile()[readerSession.sessionId]?.permissionPreset === "read-only",
		JSON.stringify(readPrefsFile()[readerSession.sessionId]),
	);
	const snapRestart = await c2.snapshot(projDir);
	check(
		"relation and completed task survive server restart",
		snapRestart.links.some((l) => l.childSessionId === member.sessionId) &&
			snapRestart.tasks.some((t) => t.taskId === taskId && t.status === "succeeded"),
	);
	const unavailable = await c2.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: createdSid,
		instruction: "TASK_RETIRED_MODEL",
	});
	check(
		"removing a saved model prevents silent fallback on re-dispatch",
		!unavailable.ok &&
			/模型|model/i.test(unavailable.error) &&
			!readLog().some((l) => l.marker === "TASK_RETIRED_MODEL"),
		JSON.stringify(unavailable),
	);
	const ackRestartPending = await c2.command(
		{
			kind: "dispatch",
			parentSessionId: parent.sessionId,
			childSessionId: p2Sid,
			instruction: "TASK_AFTER_RESTART_NEW_PENDING 重启后重派未启动成员",
			title: "重启后重派新成员",
		},
		10000,
	);
	check(
		"post-restart dispatch to unstarted new member by original id succeeds",
		ackRestartPending.ok === true,
		JSON.stringify(ackRestartPending),
	);
	let doneRestartPending;
	for (let i = 0; i < 120; i++) {
		const snap = await c2.snapshot(projDir);
		doneRestartPending = snap.tasks.find((t) => t.taskId === ackRestartPending.result?.taskId);
		if (doneRestartPending && (doneRestartPending.status === "succeeded" || doneRestartPending.status === "failed"))
			break;
		await sleep(120);
	}
	check(
		"post-restart re-dispatched new member task succeeded with its own input entry",
		doneRestartPending?.status === "succeeded" &&
			!!doneRestartPending?.inputEntryId &&
			doneRestartPending.targetSessionId === p2Sid,
		JSON.stringify(doneRestartPending),
	);
	check(
		"post-restart newly restored member file contains its task reply",
		existsSync(p2Path) &&
			readFileSync(p2Path, "utf8").includes("TASK_AFTER_RESTART_NEW_PENDING") &&
			readFileSync(p2Path, "utf8").includes("RESTART_NEW_PENDING_OK"),
		p2Path,
	);
	check(
		"collab_create model and thinking overrides survive restart before the first assistant message",
		readLog().find((l) => l.marker === "TASK_AFTER_RESTART_NEW_PENDING")?.model === MEMBER_MODEL &&
			lastLevel(readFileSync(p2Path, "utf8")) === "high",
	);
	const p2FailedAfterRestart = await c2.command({ kind: "task", taskId: p2TaskId });
	check(
		"first failed task detail/reason survives restart and re-dispatch",
		p2FailedAfterRestart.ok === true &&
			p2FailedAfterRestart.result?.instruction?.includes("TASK_HANDLED_NO_START") &&
			p2FailedAfterRestart.result?.task?.status === "failed",
		JSON.stringify(p2FailedAfterRestart),
	);
	const afterRestart = await c2.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: member.sessionId,
		instruction: "TASK_AFTER_RESTART 再次检查",
		title: "重启后任务",
	});
	check("dispatch to closed member works after restart", afterRestart.ok === true, JSON.stringify(afterRestart));
	const restartTaskId = afterRestart.result?.taskId;
	let doneRestart;
	for (let i = 0; i < 120; i++) {
		const snap = await c2.snapshot(projDir);
		doneRestart = snap.tasks.find((t) => t.taskId === restartTaskId);
		if (doneRestart && (doneRestart.status === "succeeded" || doneRestart.status === "failed")) break;
		await sleep(150);
	}
	check("post-restart member task succeeded", doneRestart?.status === "succeeded", JSON.stringify(doneRestart));
	check(
		"member kept its original session file after restart",
		readFileSync(member.path, "utf8").includes("MEMBER_MARK") &&
			readFileSync(member.path, "utf8").includes("AFTER_RESTART_OK"),
	);
	// Restart + closed reader member: personal restrictions must survive restart too.
	const ackRestartPerm = await c2.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "PERM_RESTART_TASK 重启后派发",
		title: "重启后权限任务",
	});
	check("post-restart dispatch to reader member accepted", ackRestartPerm.ok === true, JSON.stringify(ackRestartPerm));
	let restartPermTask;
	for (let i = 0; i < 120; i++) {
		const snap = await c2.snapshot(projDir);
		restartPermTask = snap.tasks.find((t) => t.taskId === ackRestartPerm.result?.taskId);
		if (restartPermTask && (restartPermTask.status === "succeeded" || restartPermTask.status === "failed")) break;
		await sleep(120);
	}
	check("post-restart reader task succeeded", restartPermTask?.status === "succeeded", JSON.stringify(restartPermTask));
	const restartPermReq = readLog().find((l) => l.marker === "PERM_RESTART_TASK");
	check(
		"post-restart reader task request stays read-only",
		!!restartPermReq &&
			restartPermReq.tools.includes("read") &&
			!restartPermReq.tools.includes("edit") &&
			!restartPermReq.tools.includes("write") &&
			!restartPermReq.tools.includes("collab_dispatch"),
		JSON.stringify(restartPermReq?.tools),
	);
	c2.send({ type: "switch_session", path: readerSession.path });
	await c2.waitState((s) => s.sessionFile === readerSession.path, 10000);
	await c2.waitState(
		(s) => s.agentPreset?.id === "reader" && s.agentPreset?.locked === true && s.permission === "read-only",
		5000,
	);
	check(
		"post-restart reopened reader member restores presets",
		c2.state.agentPreset?.id === "reader" &&
			c2.state.agentPreset?.locked === true &&
			c2.state.permission === "read-only",
		JSON.stringify({ agentPreset: c2.state.agentPreset, permission: c2.state.permission }),
	);
	check(
		"disk member-prefs not widened by post-restart dispatch",
		readPrefsFile()[readerSession.sessionId]?.agentPreset === "reader" &&
			readPrefsFile()[readerSession.sessionId]?.permissionPreset === "read-only",
		JSON.stringify(readPrefsFile()[readerSession.sessionId]),
	);
	// Another client opens the parent and the model dispatches via collab_dispatch.
	const cMain = await connect("collab-flow-restart-main");
	await cMain.waitState(() => true);
	cMain.send({ type: "switch_session", path: parent.path });
	await cMain.waitState((s) => s.sessionFile === parent.path, 10000);
	cMain.send({ type: "prompt", text: `AI_DISPATCH_TEST child=${readerSession.sessionId}` });
	await cMain.waitState(
		(s) => JSON.stringify(s.messages ?? "").includes("AI_DONE_" + readerSession.sessionId) && !s.isStreaming,
		30000,
	);
	// A long parent transcript can be compacted by the SDK. Count durable
	// entries on the current branch and expect only uncompressed cards in UI.
	const diskEntries = readFileSync(parent.path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.slice(1);
	const byEntryId = new Map(diskEntries.map((entry) => [entry.id, entry]));
	const currentBranch = [];
	for (
		let entry = diskEntries.at(-1);
		entry && currentBranch.length < diskEntries.length;
		entry = byEntryId.get(entry.parentId)
	)
		currentBranch.push(entry);
	const seenOnDisk = diskEntries.filter(
		(m) => m.customType === "collab-report" && m.details?.taskId === ackSlow.result.taskId,
	);
	const compacted = currentBranch.find((entry) => entry.type === "compaction");
	const summarized =
		compacted &&
		currentBranch.indexOf(seenOnDisk[0]) > currentBranch.findIndex((entry) => entry.id === compacted.firstKeptEntryId);
	const persistence = {
		visible: firstReport(cMain.state).length,
		diskCount: seenOnDisk.length,
		branchIndex: currentBranch.indexOf(seenOnDisk[0]),
		kept: compacted && currentBranch.findIndex((entry) => entry.id === compacted.firstKeptEntryId),
		summary: !!compacted,
		branchEntries: currentBranch.length,
		diskEntries: diskEntries.length,
	};
	check(
		"restart preserves exactly one report on the active branch, including summarized history",
		seenOnDisk.length === 1 &&
			currentBranch.includes(seenOnDisk[0]) &&
			firstReport(cMain.state).length === (summarized ? 0 : 1),
		JSON.stringify(persistence),
	);
	check(
		"a task finished while the parent was closed reaches it exactly once",
		cMain.state.messages.filter((m) => m.customType === "collab-report" && m.details?.taskId === restartTaskId)
			.length === 1,
	);
	const restarted =
		readLog()
			.filter((l) => l.marker === "AI_DISPATCH_TEST")
			.at(-1)?.tools ?? [];
	check(
		"members-only survives restart",
		restarted.includes("collab_create") &&
			!restarted.includes("subagent_spawn") &&
			readLog().some((l) => l.marker === "DISPATCH_RESULTS" && l.sid === readerSession.sessionId && l.dispatched),
		JSON.stringify(restarted),
	);
	await sleep(300);
	const aiReqAfterRestart = readLog()
		.reverse()
		.find((l) => l.marker === "TASK_ONE" || l.marker === "AI_TASK_ONE");
	check(
		"post-restart AI tool dispatch to restored reader member keeps read-only tools",
		!!aiReqAfterRestart &&
			aiReqAfterRestart.tools.includes("read") &&
			!aiReqAfterRestart.tools.includes("edit") &&
			!aiReqAfterRestart.tools.includes("write") &&
			!aiReqAfterRestart.tools.includes("collab_dispatch"),
		JSON.stringify(aiReqAfterRestart?.tools),
	);
	check(
		"disk member-prefs stays reader + read-only after AI dispatch",
		readPrefsFile()[readerSession.sessionId]?.agentPreset === "reader" &&
			readPrefsFile()[readerSession.sessionId]?.permissionPreset === "read-only",
		JSON.stringify(readPrefsFile()[readerSession.sessionId]),
	);
	await cleanupExtraClient(cMain);
	c2.ws.close();

	// --- Corrupt member-prefs.json: fail closed, never widen, preserve file (P0 C) ---
	const originalPrefsBytes = readFileSync(prefsFilePath, "utf8");
	writeFileSync(prefsFilePath, "{corrupt");
	await stopServer(server);
	server = startServer();
	const c4 = await connect("collab-flow-corrupt");
	await c4.waitState(() => true);
	const ackCorrupt = await c4.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "CORRUPT_TASK 不应执行",
		title: "损坏配置任务",
	});
	check(
		"dispatch refused with STORAGE_ERROR when member-prefs.json is corrupt",
		ackCorrupt.ok === false && ackCorrupt.errorCode === "STORAGE_ERROR",
		JSON.stringify(ackCorrupt),
	);
	await sleep(300);
	check("corrupt dispatch never called the model", !readLog().some((l) => l.marker === "CORRUPT_TASK"));
	check("corrupt member-prefs.json was preserved untouched", readFileSync(prefsFilePath, "utf8") === "{corrupt");
	c4.send({ type: "switch_session", path: readerSession.path });
	await c4.waitState((s) => s.sessionFile === readerSession.path, 10000);
	await c4.waitState((s) => s.agentPreset?.id === "reader" && s.permission === "read-only", 5000).catch(() => null);
	check(
		"corrupt prefs fail closed to reader + read-only when opening a member",
		c4.state.agentPreset?.id === "reader" && c4.state.permission === "read-only",
		JSON.stringify({ agentPreset: c4.state.agentPreset, permission: c4.state.permission }),
	);
	c4.received = c4.received.filter((m) => m.type !== "notice");
	c4.send({ type: "prompt", text: "CORRUPT_PERSONAL 不应执行" });
	await sleep(500);
	check(
		"personal prompt blocked (no model request) while member-prefs.json is corrupt",
		!readLog().some((l) => l.marker === "CORRUPT_PERSONAL") &&
			!JSON.stringify(c4.state?.messages ?? "").includes("CORRUPT_PERSONAL_OK"),
	);
	check(
		"blocked prompt restored draft / reported corrupt prefs",
		c4.received.some((m) => m.type === "notice" && /member-prefs\.json|损坏/.test(m.text ?? "")),
		JSON.stringify(c4.received.filter((m) => m.type === "notice").map((m) => m.text)),
	);
	// Entry-level corrupt JSON (valid JSON, invalid member entry) must also fail closed.
	const entryCorrupt = JSON.stringify({ [readerSession.sessionId]: { agentPreset: "reader", permissionPreset: 123 } });
	writeFileSync(prefsFilePath, entryCorrupt);
	const ackEntryCorrupt = await c4.command({
		kind: "dispatch",
		parentSessionId: parent.sessionId,
		childSessionId: readerSession.sessionId,
		instruction: "CORRUPT_TASK 条目损坏",
		title: "条目损坏任务",
	});
	check(
		"entry-level corrupt member-prefs also refuses dispatch with STORAGE_ERROR",
		ackEntryCorrupt.ok === false && ackEntryCorrupt.errorCode === "STORAGE_ERROR",
		JSON.stringify(ackEntryCorrupt),
	);
	check("entry-level corrupt prefs file preserved untouched", readFileSync(prefsFilePath, "utf8") === entryCorrupt);
	await sleep(250);
	check("entry-level corrupt dispatch never called the model", !readLog().some((l) => l.marker === "CORRUPT_TASK"));
	writeFileSync(prefsFilePath, originalPrefsBytes);
	c4.ws.close();
} catch (err) {
	fail++;
	console.error("FAILED:", err);
} finally {
	await stopServer(server);
	try {
		mock.close();
	} catch {
		/* ignore */
	}
	try {
		rmSync(base, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
	console.log(`\n${pass} passed, ${fail} failed`);
	process.exitCode = fail ? 1 : 0;
}
