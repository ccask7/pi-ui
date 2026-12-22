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

function mountList() {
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
	) => {
		const state: Partial<UiState> = {
			messages,
			streamingMessage,
			isStreaming,
			queue: { steering: [], followUp: [] },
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
					}),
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
