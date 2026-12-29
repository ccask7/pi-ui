// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { LiveOutput } from "../../web/src/live-output.js";
import type { ToolStatus, UiMessage, UiState } from "../../web/src/types.js";

function message(id: string, role: string): UiMessage {
	return { id, role, content: [{ type: "text", text: id }] };
}

function mountList(extraProps: Record<string, unknown> = {}) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("fetch", async () => {
		throw new Error("offline");
	});
	const box = document.createElement("div");
	const root = createRoot(box);
	onTestFinished(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	});
	const onRetry = vi.fn();
	const toolStatuses = new Map<string, ToolStatus>();
	const render = (
		messages: UiMessage[],
		streamingMessage: UiMessage | null = null,
		isStreaming = !!streamingMessage,
		liveOutputs = new Map<string, LiveOutput>(),
		extraState: Partial<UiState> = {},
	) => {
		const state: Partial<UiState> = {
			conversationId: "test-conversation",
			sessionId: "test-session",
			messages,
			streamingMessage,
			isStreaming,
			queue: { steering: [], followUp: [] },
			...extraState,
		};
		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(MessageList, {
						state: state as UiState,
						onRetry,
						liveOutputs,
						toolStatuses,
						toolsWrap: false,
						...extraProps,
					} as never),
				),
			),
		);
	};
	return { box, render, onRetry };
}

it("同轮后续工具的增量跟随工作记录，折叠再展开取最新值，定稿替换省略提示", () => {
	const { box, render } = mountList();
	const messages: UiMessage[] = [
		message("user", "user"),
		{ id: "owner", role: "assistant", content: [{ type: "thinking", thinking: "first" }] },
		{ id: "later", role: "assistant", content: [{ type: "toolCall", name: "bash", id: "t", argumentsText: "{}" }] },
	];
	const update = (text: string) => render(messages, null, true, new Map([["t", { text, omitted: 3000 }]]));
	const click = (selector: string) => act(() => box.querySelector<HTMLButtonElement>(selector)!.click());
	const output = () => box.querySelector(".toolcall-output pre")?.textContent;
	update("before");
	click(".activity-head");
	expect(output()).toBeUndefined();
	click(".toolcall-head");
	expect(output()).toMatch(/3000.*\nbefore$/);
	click(".toolcall-head");
	update("after");
	expect(output()).toBeUndefined();
	click(".toolcall-head");
	expect(output()).toMatch(/3000.*\nafter$/);
	const literal = "…[LIVE_OMIT:12]…\nfinal";
	render([...messages, { id: "r", role: "toolResult", toolCallId: "t", content: [{ type: "text", text: literal }] }]);
	expect(output()).toBe(literal);
});

it("折叠时保留旧子代理跳转和缩略图，普通工具展开后才读取正文", () => {
	const { box, render } = mountList();
	const text = vi.fn(() => "large result");
	render([
		{
			id: "a",
			role: "assistant",
			content: [
				{ type: "toolCall", name: "delegate_task", id: "sub", argumentsText: "{}" },
				{ type: "toolCall", name: "read", id: "read", argumentsText: "{}" },
			],
		},
		{ id: "r1", role: "toolResult", toolCallId: "sub", content: [{ type: "text", text: "old sa-12345678" }] },
		{
			id: "r2",
			role: "toolResult",
			toolCallId: "read",
			content: [
				{
					type: "text",
					get text() {
						return text();
					},
				},
				{ type: "image", dataUrl: "data:image/png;base64,YQ==" },
			],
		},
	]);
	act(() => box.querySelector<HTMLButtonElement>(".activity-head")!.click());
	expect(box.querySelector(".toolcall-image")).not.toBeNull();
	const jump = vi.fn();
	window.addEventListener("ccui:switch-conversation", jump, { once: true });
	onTestFinished(() => window.removeEventListener("ccui:switch-conversation", jump));
	box.querySelector<HTMLButtonElement>(".toolcall-open")!.click();
	expect(jump).toHaveBeenCalledWith(expect.objectContaining({ detail: "sa-12345678" }));
	expect(text).not.toHaveBeenCalled();
	act(() => box.querySelectorAll<HTMLButtonElement>(".toolcall-head")[1].click());
	expect(box.querySelector(".toolcall-output pre")?.textContent).toBe("large result");
});

it("分页窗口在追加和定稿时保持起点，锚点失效时回落到最近一页", () => {
	const { box, render } = mountList();
	const first = () => box.querySelector(".msg-user")?.getAttribute("data-msg-id");
	const history = Array.from({ length: 25 }, (_, i) => message("u" + i, "user"));
	render(history);
	// jsdom 没有布局高度：动态首屏先挂最近一个用户回合（u24）。
	expect(first()).toBe("u24");
	expect(box.querySelectorAll(".qn-bar")).toHaveLength(25);
	const list = box.querySelector<HTMLElement>(".messages")!;
	const query = vi.spyOn(list, "querySelector");
	list.scrollTop = 900;
	act(() => list.dispatchEvent(new Event("scroll")));
	expect(query.mock.calls.filter(([s]) => s.startsWith("[data-msg-id=")).length).toBeLessThanOrEqual(10);
	expect(box.querySelector(".qn-bar.active")?.textContent).toContain("25. u24");
	query.mockRestore();
	const previous = box.querySelector('[data-msg-id="u24"]');
	const appended = [...history, message("u25", "user")];
	const live = { ...message("stream-10", "assistant"), timestamp: 10 };
	render(appended, live);
	expect(box.querySelectorAll('[data-msg-id="stream-10"]')).toHaveLength(1);
	expect(box.querySelectorAll(".stream-cursor")).toHaveLength(1);
	expect(first()).toBe("u24");
	expect(box.querySelector('[data-msg-id="u24"]')).toBe(previous);
	expect(box.querySelectorAll(".qn-bar")).toHaveLength(26);
	render([...appended, { ...live, id: "final" }], live);
	expect(box.querySelectorAll(".msg-assistant")).toHaveLength(1);
	expect(box.querySelector('[data-msg-id="final"]')).not.toBeNull();
	render(history.slice(0, 12));
	expect(first()).toBe("u11");
	act(() => box.querySelector<HTMLButtonElement>(".msg-load-earlier")!.click());
	expect(first()).toBe("u9");
	expect(box.querySelectorAll(".msg-user")).toHaveLength(3);
});

it("新正文只将同轮较早的正文转成阶段回复", () => {
	const { box, render } = mountList();
	const live = { ...message("stream-10", "assistant"), timestamp: 10 };
	const turns = [
		message("u0", "user"),
		message("old", "assistant"),
		message("u1", "user"),
		message("step", "assistant"),
	];
	render(turns, live);
	expect(box.querySelector(".msg-stage")?.getAttribute("data-msg-id")).toBe("step");
	expect(box.querySelectorAll(".msg-stage")).toHaveLength(1);
	render(turns, { ...live, content: [{ type: "thinking", thinking: "..." }] });
	expect(box.querySelector(".msg-stage")).toBeNull();
});

it("收纳栏与同轮正文之间不生成重复的更多按钮", () => {
	const actions = [
		{ id: "host:msg-edit-reask", label: "编辑重问", slot: "message.actions", source: "host", kind: "action" },
		{ id: "host:msg-fork", label: "派生", slot: "message.actions", source: "host", kind: "action" },
		{ id: "host:msg-rollback", label: "回滚", slot: "message.actions", source: "host", kind: "action" },
	];
	const { box, render } = mountList({ uiMessageActions: actions });
	const user = message("u1", "user");
	const process: UiMessage = {
		id: "a-process",
		role: "assistant",
		timestamp: 1000,
		content: [
			{ type: "thinking", thinking: "检查中" },
			{ type: "toolCall", id: "t1", name: "read", argumentsText: "{}" },
		],
	};
	const final: UiMessage = {
		id: "a-final",
		role: "assistant",
		timestamp: 2000,
		content: [{ type: "text", text: "已经修复完成" }],
	};
	render([user, process, final]);
	expect(box.querySelector('.msg-assistant[data-msg-id="a-process"] .activity-group')).not.toBeNull();
	expect(box.querySelector('.msg-assistant[data-msg-id="a-process"] .msg-actions')).toBeNull();
	expect(box.querySelector('.msg-assistant[data-msg-id="a-final"] .msg-actions')).not.toBeNull();
	expect(box.querySelectorAll(".msg-assistant .msg-more")).toHaveLength(1);

	// 只有过程、没有最终正文时仍需保留操作条（分支/回滚入口不能丢）。
	render([user, process]);
	expect(box.querySelector('.msg-assistant[data-msg-id="a-process"] .msg-more')).not.toBeNull();
});

it("空首帧保留等待提示，纯思考和工具调用只显示一组工作记录", () => {
	const { box, render } = mountList();
	const user = message("u1", "user");
	const live = { ...message("stream-10", "assistant"), timestamp: 10 };
	render([user], { ...live, content: [] });
	expect(box.querySelectorAll(".thinking-wait")).toHaveLength(1);
	const thinking: UiMessage = { ...live, content: [{ type: "thinking", thinking: "正在检查" }] };
	render([user], thinking, false);
	expect(box.querySelectorAll(".activity-group.live")).toHaveLength(1);
	const tool: UiMessage = {
		...live,
		id: "stream-20",
		timestamp: 20,
		content: [{ type: "toolCall", id: "t1", name: "read" }],
	};
	render([user, { ...thinking, id: "a-10" }], tool);
	expect(box.querySelectorAll(".msg-assistant")).toHaveLength(1);
	expect(box.querySelectorAll(".activity-group.live")).toHaveLength(1);
	expect(box.querySelector(".activity-title")?.textContent).toContain("read");
});

it("运行中的工具失败不把收纳栏标红，整轮正常结束显示已工作", () => {
	const { box, render } = mountList();
	const user = message("u1", "user");
	const assistant: UiMessage = {
		id: "a1",
		role: "assistant",
		timestamp: 1000,
		content: [
			{ type: "toolCall", id: "t1", name: "bash", argumentsText: "{}" },
			{ type: "toolCall", id: "t2", name: "read", argumentsText: "{}" },
		],
	};
	const results: UiMessage[] = [
		{
			id: "r1",
			role: "toolResult",
			toolCallId: "t1",
			isError: true,
			content: [{ type: "text", text: "boom" }],
			timestamp: 2000,
		},
		{ id: "r2", role: "toolResult", toolCallId: "t2", content: [{ type: "text", text: "ok" }], timestamp: 3000 },
	];
	// 运行中：即使已有工具失败，收纳栏仍保持正常蓝色运行态。
	render([user, assistant, ...results], null, true);
	expect(box.querySelector(".activity-group.live")).not.toBeNull();
	expect(box.querySelector(".activity-group.failed")).toBeNull();
	expect(box.querySelector(".activity-state.running")).not.toBeNull();
	// 展开后失败的工具行仍保留自己的红色标识。
	act(() => box.querySelector<HTMLButtonElement>(".activity-head")!.click());
	expect(box.querySelector(".toolcall .err, .toolcall.err")).not.toBeNull();
	// 整轮正常结束：不因中途工具失败而标红。
	render([user, { ...assistant, stopReason: "stop" }, ...results], null, false);
	expect(box.querySelector(".activity-group.failed")).toBeNull();
	expect(box.querySelector(".activity-state.error")).toBeNull();
	expect(box.querySelector(".activity-state.running")).toBeNull();
	expect(box.querySelector(".activity-title")?.textContent).toMatch(/Worked for|已工作/);
});

it("只有整轮异常终止才标红，用户主动停止显示已停止", () => {
	const { box, render } = mountList();
	const user = message("u1", "user");
	const assistant: UiMessage = {
		id: "a1",
		role: "assistant",
		timestamp: 1000,
		content: [{ type: "toolCall", id: "t1", name: "bash", argumentsText: "{}" }],
	};
	const result: UiMessage = {
		id: "r1",
		role: "toolResult",
		toolCallId: "t1",
		content: [{ type: "text", text: "ok" }],
		timestamp: 2000,
	};
	render([user, { ...assistant, stopReason: "error", errorMessage: "provider 500" }, result], null, false);
	expect(box.querySelector(".activity-group.failed")).not.toBeNull();
	expect(box.querySelector(".activity-state.error")).not.toBeNull();
	expect(box.querySelector(".activity-title")?.textContent).toMatch(/Work failed|工作失败/);

	render([user, { ...assistant, stopReason: "aborted" }, result], null, false);
	expect(box.querySelector(".activity-group.failed")).toBeNull();
	expect(box.querySelector(".activity-state.error")).toBeNull();
	expect(box.querySelector(".activity-group.stopped")).not.toBeNull();
	expect(box.querySelector(".activity-title")?.textContent).toMatch(/Stopped|已停止/);
});

it("同毫秒的不同正文保留两条，定稿后只留一个失败重试入口", () => {
	const { box, render, onRetry } = mountList();
	const first = { ...message("first", "assistant"), timestamp: 10 };
	const live = { ...message("stream-10", "assistant"), timestamp: 10 };
	render([first], live, false);
	expect(box.querySelectorAll(".msg-assistant")).toHaveLength(2);
	expect(box.querySelectorAll(".stream-cursor")).toHaveLength(1);
	render([first, { ...live, id: "final", errorMessage: "test error" }], live, false);
	expect(box.querySelector('[data-msg-id="stream-10"]')).toBeNull();
	expect(box.querySelectorAll(".msg-retry-btn")).toHaveLength(1);
	box.querySelector<HTMLButtonElement>(".msg-retry-btn")!.click();
	expect(onRetry).toHaveBeenCalledOnce();
});

it("a second formal user question shows one waiting hint, without reactivating the previous activity", () => {
	const { box, render } = mountList();
	const first = message("u1", "user");
	const a = {
		...message("a1", "assistant"),
		timestamp: 10,
		stopReason: "stop",
		content: [{ type: "thinking", thinking: "done" } as const, { type: "text", text: "answer" } as const],
	};
	const second = message("u2", "user");
	render([first, a]);
	const group = box.querySelector(".activity-group");
	const title = group?.querySelector(".activity-title")?.textContent;
	act(() => group?.querySelector<HTMLButtonElement>(".activity-head")?.click());
	render([first, a, second], null, true);
	expect(box.querySelector('[data-msg-id="a1"] .activity-group')).toBe(group);
	expect(box.querySelector('[data-msg-id="a1"] .activity-group.open')).not.toBeNull();
	expect(box.querySelectorAll(".activity-group.live")).toHaveLength(0);
	expect(group?.querySelector(".activity-title")?.textContent).toBe(title);
	expect(box.querySelectorAll(".streaming-wait")).toHaveLength(1);
	const empty = { id: "stream-20", role: "assistant", timestamp: 20, content: [] };
	render([first, a, second], empty, true);
	expect(box.querySelectorAll(".streaming-wait")).toHaveLength(0);
	expect(box.querySelectorAll(".thinking-wait")).toHaveLength(1);
	render([first, a, second], null, false);
	expect(box.querySelectorAll(".streaming-wait, .thinking-wait")).toHaveLength(0);
});

it("retry placeholders are scoped to the current user turn and removed on formal handoff", () => {
	const { box, render } = mountList();
	const first = message("u1", "user");
	const second = message("u2", "user");
	const a = {
		id: "stream-10",
		role: "assistant",
		timestamp: 10,
		content: [{ type: "text", text: "old-attempt" } as const],
	};
	const retry = { attempt: 1, maxAttempts: 2, delayMs: 100, errorMessage: "provider" };
	render([first], a, true);
	render([first, second], null, true, new Map(), { retry });
	expect(box.querySelector('[data-msg-id="stream-10"]')).toBeNull();
	expect(box.querySelectorAll(".retry-notice")).toHaveLength(1);
	expect(box.querySelectorAll(".streaming-wait")).toHaveLength(0);
	const b = { ...a, id: "stream-20", timestamp: 20, content: [{ type: "text", text: "new-attempt" } as const] };
	render([first, second], b, true);
	render([first, second], null, true, new Map(), { retry });
	expect(box.querySelector('[data-msg-id="stream-20"]')).not.toBeNull();
	render([first, second, { ...b, id: "formal-b" }], b, true, new Map(), { retry });
	expect(box.querySelector('[data-msg-id="stream-20"]')).toBeNull();
	expect(box.querySelectorAll('[data-msg-id="formal-b"]')).toHaveLength(1);
});

it("user cancellation wins over accompanying error and is not retryable", () => {
	const { box, render } = mountList();
	const stopped: UiMessage = {
		id: "a",
		role: "assistant",
		timestamp: 10,
		content: [{ type: "thinking", thinking: "..." }],
		stopReason: "aborted",
		errorMessage: "Aborted",
	};
	render([message("u", "user"), stopped], null, false);
	expect(box.querySelector(".activity-group.stopped")).not.toBeNull();
	expect(box.querySelector(".activity-group.failed")).toBeNull();
	expect(box.querySelector(".msg-retry-btn")).toBeNull();
});

it("a new delta before the formal user checkpoint stays an unowned live tail", () => {
	const { box, render } = mountList();
	const u1 = message("u1", "user");
	const a = {
		id: "a1",
		role: "assistant",
		timestamp: 10,
		content: [{ type: "thinking", thinking: "done" } as const, { type: "text", text: "answer A" } as const],
		stopReason: "stop",
	};
	render([u1, a]);
	const previous = box.querySelector('[data-msg-id="a1"]');
	const live = {
		id: "stream-20",
		role: "assistant",
		timestamp: 20,
		content: [{ type: "text", text: "answer B" } as const],
	};
	render([u1, a], live, false);
	expect(box.querySelector('[data-msg-id="a1"]')).toBe(previous);
	expect(previous?.classList.contains("msg-stage")).toBe(false);
	expect(previous?.querySelector(".activity-group.live")).toBeNull();
	expect(box.querySelectorAll('[data-msg-id="stream-20"]')).toHaveLength(1);
	expect(box.querySelectorAll(".qn-bar")).toHaveLength(1);
	render([u1, a, message("u2", "user")], live, true);
	expect(box.querySelector('[data-msg-id="a1"] .activity-group.live')).toBeNull();
	expect(box.querySelectorAll(".qn-bar")).toHaveLength(2);
	expect(box.querySelectorAll('[data-msg-id="stream-20"]')).toHaveLength(1);
});

it("a reused message identity in another conversation cannot inherit a retry frame", () => {
	const { box, render } = mountList();
	const user = { ...message("u", "user"), entryId: "entry" };
	const live = {
		id: "stream-10",
		role: "assistant",
		timestamp: 10,
		content: [{ type: "text", text: "attempt" } as const],
	};
	const retry = { attempt: 1, maxAttempts: 2, delayMs: 100, errorMessage: "provider" };
	render([user], live, true);
	render([user], null, true, new Map(), { conversationId: "other-conversation", retry });
	expect(box.querySelector('[data-msg-id="stream-10"]')).toBeNull();
	expect(box.querySelectorAll(".retry-notice")).toHaveLength(1);
	render([user], live, true, new Map(), { conversationId: "other-conversation" });
	render([user], null, false, new Map(), { conversationId: "other-conversation", retry });
	expect(box.querySelector('[data-msg-id="stream-10"]')).toBeNull();
	expect(box.querySelector(".retry-notice")).toBeNull();
});

it("compaction and queued prompts do not invent an additional formal turn", () => {
	const { box, render } = mountList();
	const user = message("u", "user");
	const compaction = { startedAt: Date.now(), reason: "manual" as const };
	render([user], null, true, new Map(), { compaction });
	expect(box.querySelectorAll(".compact-notice")).toHaveLength(1);
	expect(box.querySelector(".streaming-wait")).toBeNull();
	const activity: UiMessage = { id: "a", role: "assistant", content: [{ type: "thinking", thinking: "..." }] };
	render([user, activity], null, true, new Map(), { queue: { steering: [], followUp: ["next"] } });
	expect(box.querySelectorAll(".qn-bar")).toHaveLength(1);
	expect(box.querySelectorAll(".activity-group.live")).toHaveLength(1);
	expect(box.querySelector(".streaming-wait")).toBeNull();
});

it("a collaboration temporary overlay does not create a second waiting hint or formal question", () => {
	const { box, render } = mountList({
		collabTaskOverlay: { taskId: "task", status: "starting", createdAt: 1000, instruction: "Review" },
	});
	render([], null, true);
	expect(box.querySelectorAll(".collab-task-temp")).toHaveLength(1);
	expect(box.querySelectorAll(".qn-bar")).toHaveLength(0);
	expect(box.querySelector(".streaming-wait")).toBeNull();
});
