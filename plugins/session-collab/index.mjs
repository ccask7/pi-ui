/**
 * session-collab — 会话协作插件服务端入口。
 *
 * 用户入口（左栏树、右键菜单、新建/添加/解除/派发/停止对话框）由宿主
 * `server/collaboration/*` + LeftPanel 提供；本插件负责：
 *   1. 按设置开关向主会话注册/注销 8 个 `collab_*` AI 工具；
 *   2. 所有工具调用经 `host.collaboration`（受 "collaboration" 权限族门控）
 *      转发到宿主服务，父级身份只来自宿主提供的调用绑定，不从模型参数接收。
 *
 * 默认不开启 AI 派发（enableDispatch=false）：不注册任何工具，也不注入提示词。
 */
const TOOLS = [
	{
		name: "collab_list",
		label: "协作成员",
		description:
			"List the direct collaboration members of the CURRENT parent session only: childSessionId, title, busy/idle, latest task id/status and pending state. Does not list other projects' sessions or chat content. Temporary subagents are separate — this is for long-lived project members.",
		promptSnippet: "collab_list — list your direct collaboration members, their busy state and latest task",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		call: (api, binding, toolCallId, _params) => api.list(binding, toolCallId),
	},
	{
		name: "collab_create",
		label: "新建协作成员",
		description:
			"Create a NEW ordinary session in the same project as a direct member of the current parent session and dispatch its first task. Returns childSessionId and taskId. Only use when the user asks for a new member/task; to continue an existing member prefer collab_list then collab_dispatch. This starts a real model run (may cost tokens) and shares the workspace (no file isolation).",
		promptSnippet: "collab_create — create a new member session and dispatch its first task",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Short display name for the new member" },
				instruction: {
					type: "string",
					description: "Task instruction, including goal, constraints and needed context",
				},
			},
			required: ["name", "instruction"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.create(binding, toolCallId, {
				name: String(params?.name ?? ""),
				instruction: String(params?.instruction ?? ""),
			}),
	},
	{
		name: "collab_dispatch",
		label: "派发协作任务",
		description:
			"Dispatch a new task to an existing DIRECT member (childSessionId from collab_list). The member runs in the background on its own model/context; the parent does not switch or copy its transcript. Returns taskId immediately. Start a task only when the user asked for work to be done; do not auto-dispatch many tasks for ordinary single-step questions.",
		promptSnippet: "collab_dispatch — dispatch a task to an existing direct member",
		parameters: {
			type: "object",
			properties: {
				childSessionId: { type: "string", description: "Stable member session id" },
				instruction: { type: "string", description: "Task instruction with goal, constraints and context" },
				title: { type: "string", description: "Optional short task title" },
			},
			required: ["childSessionId", "instruction"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.dispatch(binding, toolCallId, {
				childSessionId: String(params?.childSessionId ?? ""),
				instruction: String(params?.instruction ?? ""),
				...(typeof params?.title === "string" ? { title: params.title } : {}),
			}),
	},
	{
		name: "collab_steer",
		label: "补充协作指令",
		description:
			"Append an instruction to a task that is STILL RUNNING (taskId). Does not create a new task and does not affect other members.",
		promptSnippet: "collab_steer — add instructions to a running collaboration task",
		parameters: {
			type: "object",
			properties: {
				taskId: { type: "string", description: "Task id returned by dispatch/create" },
				instruction: { type: "string", description: "Additional instruction" },
			},
			required: ["taskId", "instruction"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.steer(binding, toolCallId, {
				taskId: String(params?.taskId ?? ""),
				instruction: String(params?.instruction ?? ""),
			}),
	},
	{
		name: "collab_status",
		label: "协作任务状态",
		description:
			"Return the status of one task belonging to your direct members: status (starting/running/succeeded/failed/stopped/interrupted), pending state (approval/question/retry), errorCode and timestamps. Does not return the final conclusion text.",
		promptSnippet: "collab_status — check status/pending/error of a collaboration task",
		parameters: {
			type: "object",
			properties: { taskId: { type: "string", description: "Task id" } },
			required: ["taskId"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.status(binding, toolCallId, { taskId: String(params?.taskId ?? "") }),
	},
	{
		name: "collab_result",
		label: "协作任务结论",
		description:
			"Return the final conclusion produced by THAT specific task (by its persisted result entry, never the latest chat reply). Long results are safely truncated with a viewing entry hint. Reports separately when the task is unfinished, has no text, or the result is unavailable.",
		promptSnippet: "collab_result — fetch the conclusion of a specific finished task",
		parameters: {
			type: "object",
			properties: { taskId: { type: "string", description: "Task id" } },
			required: ["taskId"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.result(binding, toolCallId, { taskId: String(params?.taskId ?? "") }),
	},
	{
		name: "collab_wait",
		label: "等待协作任务",
		description:
			"Wait (event-driven) for the explicitly listed taskIds you are allowed to access. Returns each task's status; timed-out unfinished tasks are listed and are NOT stopped. Aborting the wait does not stop the members.",
		promptSnippet: "collab_wait — wait for specific collaboration tasks to finish",
		parameters: {
			type: "object",
			properties: {
				taskIds: { type: "array", items: { type: "string" }, description: "Task ids to wait for" },
				timeoutMs: { type: "number", description: "Timeout in milliseconds (default 60000, max 600000)" },
			},
			required: ["taskIds"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params, signal) =>
			api.wait(
				binding,
				toolCallId,
				{
					taskIds: Array.isArray(params?.taskIds) ? params.taskIds.map((x) => String(x)) : [],
					...(typeof params?.timeoutMs === "number" ? { timeoutMs: params.timeoutMs } : {}),
				},
				signal,
			),
	},
	{
		name: "collab_stop",
		label: "停止协作任务",
		description:
			"Stop ONLY this task run (taskId). Already-finished tasks return their existing status unchanged; a late stop never interrupts a later task of the same member.",
		promptSnippet: "collab_stop — stop one specific collaboration task",
		parameters: {
			type: "object",
			properties: { taskId: { type: "string", description: "Task id" } },
			required: ["taskId"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) => api.stop(binding, toolCallId, { taskId: String(params?.taskId ?? "") }),
	},
];

function formatResult(result) {
	const text = JSON.stringify(result ?? { ok: false });
	return {
		content: [{ type: "text", text }],
		details: {
			ok: result?.ok === true,
			...(result?.taskId ? { taskId: result.taskId } : {}),
			...(result?.status ? { status: result.status } : {}),
			...(result?.errorCode ? { errorCode: result.errorCode } : {}),
		},
	};
}

export default {
	activate(host) {
		const api = host.collaboration;
		let disposers = [];
		const unregisterAll = () => {
			for (const off of disposers) {
				try {
					off();
				} catch {
					// ignore
				}
			}
			disposers = [];
		};
		const registerAll = () => {
			if (!api) return;
			for (const tool of TOOLS) {
				const off = host.registerAgentTool({
					name: tool.name,
					label: tool.label,
					description: tool.description,
					promptSnippet: tool.promptSnippet,
					parameters: tool.parameters,
					execute: async (toolCallId, params, signal, _onUpdate, binding) => {
						try {
							const result = await tool.call(api, binding, toolCallId, params ?? {}, signal);
							return formatResult(result);
						} catch (err) {
							return formatResult({ ok: false, errorCode: "STORAGE_ERROR", error: err?.message ?? String(err) });
						}
					},
				});
				if (typeof off === "function") disposers.push(off);
			}
		};
		const sync = () => {
			const settings = host.getSettings?.() ?? {};
			const enabled = settings.enableDispatch === true;
			unregisterAll();
			if (enabled) registerAll();
		};
		sync();
		const offSettings = host.onSettingsChanged?.(() => sync());
		return () => {
			try {
				offSettings?.();
			} catch {
				// ignore
			}
			unregisterAll();
		};
	},
};
