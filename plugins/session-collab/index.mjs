/**
 * session-collab — 会话协作插件服务端入口。
 *
 * 协作面板和 @ 派发由宿主提供，本插件负责：
 *   1. 按设置开关向主会话注册/注销 8 个 `collab_*` AI 工具；
 *   2. 所有工具调用经 `host.collaboration`（受 "collaboration" 权限族门控）
 *      转发到宿主服务，父级身份只来自宿主提供的调用绑定，不从模型参数接收。
 *
 * 原生模式不注册协作工具。主会话的原生创建入口由宿主按派遣方式控制。
 */
const TOOLS = [
	{
		name: "collab_list",
		label: "协作成员",
		description:
			"List only the current chat's members, most recently assigned first. Returns names, linkId, childSessionId, busy state and latest task metadata. Pass one linkId to retrieve its task history newest first (metadata only). For older tasks pass the returned nextBeforeTaskId as beforeTaskId. Read a result only when requested using collab_result(taskId).",
		promptSnippet:
			"For requests to use the same AI or follow-ups, identify the member and reuse it. Ask if ambiguous. To find an earlier task use collab_list with its linkId.",
		parameters: {
			type: "object",
			properties: {
				linkId: {
					type: "string",
					minLength: 1,
					description: "Current membership id from collab_list, for history only",
				},
				beforeTaskId: {
					type: "string",
					minLength: 1,
					description: "Exclusive cursor from this member's previous page",
				},
			},
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.list(binding, toolCallId, {
				...(params.linkId !== undefined ? { linkId: String(params.linkId) } : {}),
				...(params.beforeTaskId !== undefined ? { beforeTaskId: String(params.beforeTaskId) } : {}),
			}),
	},
	{
		name: "collab_create",
		label: "新建协作成员",
		description:
			"Create a NEW ordinary session in the same project as a direct member of the current parent session and dispatch its first task. Returns linkId, childSessionId and taskId. Use only for requested work. Any role is allowed (experiments, critique, exploration, implementation). For a requested independent opinion use a fresh context. For follow-ups use collab_list then collab_dispatch with the matching linkId and childSessionId. Return control to the user immediately after dispatch. Do not wait, poll, auto-review, fetch results or arrange follow-ups unless requested. This starts a real model run (may cost tokens) and shares the workspace (no file isolation).",
		promptSnippet:
			"For a requested new or independent AI (e.g. 派个 AI, 再找一个), create a member and start the task. Confirm acceptance only on success, then end the turn. Never silently fall back, wait, fetch results or arrange review.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Short display name for the new member" },
				instruction: {
					type: "string",
					description:
						"The member cannot see the parent conversation. Pass simple requests directly. For complex work spell out the goal, agreed decisions, relevant files, constraints, exclusions and expected output. For independent review give the subject and criteria without suggesting a verdict.",
				},
				model: {
					type: "string",
					description:
						"Exact provider/id only if requested by the user. Never guess. Omit to use the parent's current model.",
				},
				thinkingLevel: {
					type: "string",
					enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
					description: "Only if requested by the user. Defaults to the parent's level, limited by model capabilities.",
				},
			},
			required: ["name", "instruction"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.create(binding, toolCallId, {
				name: String(params?.name ?? ""),
				instruction: String(params?.instruction ?? ""),
				...(params.model !== undefined ? { model: params.model } : {}),
				...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
			}),
	},
	{
		name: "collab_dispatch",
		label: "派发协作任务",
		description:
			"Dispatch a new task to an existing DIRECT member (linkId and childSessionId from the SAME current collab_list member). The member runs in the background on its own model/context; the parent does not switch or copy its transcript. Returns taskId immediately. Start a task only when the user asked for work to be done; do not auto-dispatch many tasks for ordinary single-step questions. Acknowledge and end the turn, allowing the user to keep chatting. Never automatically wait, poll, read results or add review steps.",
		promptSnippet:
			"For a new round with the same idle member (让刚才那个继续), use collab_dispatch. For a correction to its active task use collab_steer(taskId); never start a new task if a correction arrived late.",
		parameters: {
			type: "object",
			properties: {
				linkId: { type: "string", minLength: 1, description: "Current membership id" },
				childSessionId: { type: "string", description: "Stable member session id" },
				instruction: {
					type: "string",
					description:
						"The member retains its own history only. Include the new task, any changed decisions or constraints from the parent and the expected output.",
				},
				title: { type: "string", description: "Optional short task title" },
			},
			required: ["linkId", "childSessionId", "instruction"],
			additionalProperties: false,
		},
		call: (api, binding, toolCallId, params) =>
			api.dispatch(binding, toolCallId, {
				linkId: String(params?.linkId ?? ""),
				childSessionId: String(params?.childSessionId ?? ""),
				instruction: String(params?.instruction ?? ""),
				...(typeof params?.title === "string" ? { title: params.title } : {}),
			}),
	},
	{
		name: "collab_steer",
		label: "补充协作指令",
		description:
			"Append an instruction to a task with status running (taskId). Wait until starting changes to running. Does not create a new task or affect other members.",
		promptSnippet: "collab_steer — add instructions to a running collaboration task",
		parameters: {
			type: "object",
			properties: {
				taskId: { type: "string", description: "Task id returned by dispatch/create" },
				instruction: {
					type: "string",
					description: "State the change directly. The member cannot see the parent conversation.",
				},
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
		promptSnippet:
			"Only when the user requests it, fetch the conclusion for that exact taskId. Do not automatically import results.",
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
			"Only if the user explicitly asks to block this turn. Wait (event-driven) for the explicitly listed taskIds you are allowed to access. Returns each task's status; timed-out unfinished tasks are listed and are NOT stopped. Aborting the wait does not stop the members.",
		promptSnippet:
			"Blocks this chat. Only use when the user explicitly asks to wait in this turn. Otherwise return immediately.",
		parameters: {
			type: "object",
			properties: {
				taskIds: { type: "array", items: { type: "string" }, description: "Task ids to wait for" },
				timeoutMs: {
					type: "number",
					description: "Timeout in milliseconds (0 returns immediately, default 60000, max 600000)",
				},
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
		let generation = 0;
		const unregisterAll = () => {
			generation++;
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
			const registered = generation;
			for (const tool of TOOLS) {
				const off = host.registerAgentTool({
					name: tool.name,
					label: tool.label,
					description: tool.description,
					promptSnippet: tool.promptSnippet,
					parameters: tool.parameters,
					execute: async (toolCallId, params, signal, _onUpdate, binding) => {
						try {
							if (registered !== generation)
								return formatResult({
									ok: false,
									errorCode: "DISABLED",
									error: "Collaboration settings changed. Refresh the available tools.",
								});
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
			const enabled =
				settings.dispatchMode === "collaboration" ||
				settings.dispatchMode === "both" ||
				(settings.dispatchMode === undefined && settings.enableDispatch === true);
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
