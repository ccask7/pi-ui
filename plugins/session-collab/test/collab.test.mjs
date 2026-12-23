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
			list: async (binding, toolCallId) => {
				calls.push({ method: "list", binding, toolCallId });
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

test("session-collab registers no AI tools by default (dispatch opt-in)", () => {
	const made = makeHost({ enableDispatch: false });
	const off = plugin.activate(made.host);
	assert.equal(made.tools.size, 0);
	off();
});

test("session-collab registers all 8 tools when AI dispatch is enabled and unregisters on disable/reload", async () => {
	const made = makeHost({ enableDispatch: true });
	const off = plugin.activate(made.host);
	assert.deepEqual([...made.tools.keys()].sort(), [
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
		{ childSessionId: "sess-child", instruction: "do it" },
		undefined,
		undefined,
		binding,
	);
	assert.equal(made.calls[1].method, "dispatch");
	assert.equal(made.calls[1].args.childSessionId, "sess-child");

	// Disabling unregisters tools; re-enabling re-registers once (no duplicates).
	made.setSettings({ enableDispatch: false });
	assert.equal(made.tools.size, 0);
	made.setSettings({ enableDispatch: true });
	assert.equal(made.tools.size, 8);
	off();
	assert.equal(made.tools.size, 0);
});
