import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.mjs";

function makeHost(initialSettings = { enableDispatch: false }) {
	const tools = new Map();
	const calls = [];
	let settings = { ...initialSettings };
	let settingsHandler = null;
	const host = {
		getSettings: () => settings,
		onSettingsChanged: (h) => {
			settingsHandler = h;
			return () => {
				settingsHandler = null;
			};
		},
		registerAgentTool: (tool) => {
			assert.ok(!tools.has(tool.name), `duplicate tool ${tool.name}`);
			tools.set(tool.name, tool);
			return () => tools.delete(tool.name);
		},
		collaboration: {
			list: async (binding, toolCallId, args) => {
				calls.push({ method: "list", binding, toolCallId, args });
				return { ok: true, members: [] };
			},
			create: async (binding, toolCallId, args) => {
				calls.push({ method: "create", binding, toolCallId, args });
				return { ok: true, taskId: "t1", childSessionId: "s-new" };
			},
			dispatch: async (binding, toolCallId, args) => {
				calls.push({ method: "dispatch", binding, toolCallId, args });
				return { ok: true, taskId: "t2" };
			},
			steer: async (binding, toolCallId, args) => {
				calls.push({ method: "steer", binding, toolCallId, args });
				return { ok: true };
			},
			status: async (binding, toolCallId, args) => {
				calls.push({ method: "status", binding, toolCallId, args });
				return { ok: true, taskId: args.taskId, status: "running" };
			},
			result: async (binding, toolCallId, args) => {
				calls.push({ method: "result", binding, toolCallId, args });
				return { ok: true, taskId: args.taskId, text: "done" };
			},
			awaitTasks: async (binding, toolCallId, args) => {
				calls.push({ method: "awaitTasks", binding, toolCallId, args });
				return { ok: true, waitId: "w1", status: "waiting" };
			},
			wait: async (binding, toolCallId, args) => {
				calls.push({ method: "wait", binding, toolCallId, args });
				return { ok: true, tasks: args.taskIds.map((taskId) => ({ taskId, status: "succeeded" })) };
			},
			stop: async (binding, toolCallId, args) => {
				calls.push({ method: "stop", binding, toolCallId, args });
				return { ok: true, status: "stopped" };
			},
		},
	};
	return {
		host,
		tools,
		calls,
		setSettings(next) {
			settings = { ...next };
			settingsHandler?.();
		},
	};
}

const binding = {
	conversationId: "c1",
	sessionId: "sess-parent",
	clientId: "client-1",
	runId: "r1",
	cwd: "/tmp/project",
};

test("dispatch mode switches invalidate cached tools and history queries never select a parent", async () => {
	const made = makeHost({ dispatchMode: "native" });
	const off = plugin.activate(made.host);
	assert.equal(made.tools.size, 9);
	made.setSettings({ dispatchMode: "collaboration" });
	assert.equal(made.tools.size, 9);
	const old = made.tools.get("collab_create");
	const query = made.tools.get("collab_list");
	await query.execute(
		"history",
		{ linkId: "link-2", beforeTaskId: "task-26", parentSessionId: "forged" },
		undefined,
		undefined,
		binding,
	);
	assert.deepEqual(made.calls[0].args, { linkId: "link-2", beforeTaskId: "task-26" });
	made.setSettings({ dispatchMode: "both" });
	assert.equal(made.tools.size, 9);
	const next = made.tools.get("collab_create");
	made.setSettings({ dispatchMode: "native" });
	assert.equal(made.tools.size, 9);
	for (const tool of [old, next]) {
		const r = await tool.execute("stale", { name: "noop", instruction: "stale" }, undefined, undefined, binding);
		assert.equal(r.details.errorCode, "DISABLED");
	}
	assert.equal(made.calls.length, 1);
	off();
});

test("new members accept optional model settings without forwarding parent identity or conversation history", async () => {
	const made = makeHost({ dispatchMode: "collaboration" });
	const off = plugin.activate(made.host);
	const create = made.tools.get("collab_create");
	assert.deepEqual(create.parameters.required, ["name", "instruction"]);
	assert.match(create.parameters.properties.instruction.description, /cannot see the parent conversation/);
	assert.match(made.tools.get("collab_dispatch").parameters.properties.instruction.description, /own history only/);
	const simple = { name: "小助手", instruction: "回复你好" };
	const specific = { ...simple, model: "mock/worker", thinkingLevel: "high" };
	await create.execute("simple", simple, undefined, undefined, binding);
	await create.execute(
		"custom",
		{ ...specific, parentSessionId: "spoof", context: "private" },
		undefined,
		undefined,
		binding,
	);
	assert.deepEqual(
		made.calls.map((c) => c.args),
		[simple, specific],
	);
	off();
});

test("host receives tool definitions for explicit @ mentions even in native mode", () => {
	const made = makeHost({ enableDispatch: false });
	const off = plugin.activate(made.host);
	assert.equal(made.tools.size, 9);
	off();
});

test("session-collab registers all 9 tools when AI dispatch is enabled and unregisters on disable/reload", async () => {
	const made = makeHost({ enableDispatch: true });
	const off = plugin.activate(made.host);
	assert.deepEqual([...made.tools.keys()].sort(), [
		"collab_await",
		"collab_create",
		"collab_dispatch",
		"collab_list",
		"collab_result",
		"collab_status",
		"collab_steer",
		"collab_stop",
		"collab_wait",
	]);
	const listTool = made.tools.get("collab_list");
	const res = await listTool.execute("tc-1", {}, undefined, undefined, binding);
	assert.equal(res.details.ok, true);
	assert.equal(made.calls[0].method, "list");
	assert.deepEqual(made.calls[0].binding, binding);
	assert.equal(made.calls[0].toolCallId, "tc-1");

	const dispatchTool = made.tools.get("collab_dispatch");
	await dispatchTool.execute(
		"tc-2",
		{ childSessionId: "sess-child", linkId: "link-1", instruction: "do it" },
		undefined,
		undefined,
		binding,
	);
	assert.equal(made.calls[1].method, "dispatch");
	assert.equal(made.calls[1].args.childSessionId, "sess-child");
	assert.equal(made.calls[1].args.linkId, "link-1");

	const awaitTool = made.tools.get("collab_await");
	const registered = await awaitTool.execute(
		"await",
		{ taskIds: ["t1", "t2"], objective: "Combine feedback", parentSessionId: "spoof" },
		undefined,
		undefined,
		binding,
	);
	assert.equal(registered.details.waitId, "w1");
	assert.deepEqual(made.calls[2].args, { taskIds: ["t1", "t2"], objective: "Combine feedback" });
	// Mode changes refresh definitions once, without duplicating them.
	made.setSettings({ enableDispatch: false });
	assert.equal(made.tools.size, 9);
	made.setSettings({ enableDispatch: true });
	assert.equal(made.tools.size, 9);
	off();
	assert.equal(made.tools.size, 0);
});
