// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage, UiState } from "../../web/src/types.js";

function message(id: string, role: string): UiMessage {
	return { id, role, content: [{ type: "text", text: id }] };
}

it("分页窗口在追加和定稿时保持起点，锚点失效时回落到最近一页", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("fetch", async () => {
		throw new Error("offline");
	});
	const box = document.createElement("div");
	const root = createRoot(box);
	const render = (messages: UiMessage[], streamingMessage: UiMessage | null = null) => {
		const state: Partial<UiState> = {
			messages,
			streamingMessage,
			isStreaming: !!streamingMessage,
			queue: { steering: [], followUp: [] },
		};
		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(MessageList, {
						state: state as UiState,
						liveOutputs: new Map(),
						toolStatuses: new Map(),
					}),
				),
			),
		);
	};
	const first = () => box.querySelector(".msg-user")?.getAttribute("data-msg-id");
	try {
		const history = Array.from({ length: 25 }, (_, i) => message("u" + i, "user"));
		render(history);
		expect(first()).toBe("u15");
		expect(box.querySelectorAll(".qn-bar")).toHaveLength(25);
		const list = box.querySelector<HTMLElement>(".messages")!;
		const query = vi.spyOn(list, "querySelector");
		list.scrollTop = 900;
		act(() => list.dispatchEvent(new Event("scroll")));
		expect(query.mock.calls.filter(([s]) => s.startsWith("[data-msg-id=")).length).toBeLessThanOrEqual(10);
		expect(box.querySelector(".qn-bar.active")?.textContent).toContain("25. u24");
		query.mockRestore();
		const previous = box.querySelector('[data-msg-id="u15"]');
		const appended = [...history, message("u25", "user")];
		const live = { ...message("stream-10", "assistant"), timestamp: 10 };
		render(appended, live);
		expect(first()).toBe("u15");
		expect(box.querySelector('[data-msg-id="u15"]')).toBe(previous);
		expect(box.querySelectorAll(".qn-bar")).toHaveLength(26);
		render([...appended, { ...live, id: "final" }], live);
		expect(box.querySelectorAll(".msg-assistant")).toHaveLength(1);
		expect(box.querySelector('[data-msg-id="final"]')).not.toBeNull();
		render(history.slice(0, 12));
		expect(first()).toBe("u2");
		act(() => box.querySelector<HTMLButtonElement>(".msg-load-earlier")!.click());
		expect(first()).toBe("u0");
		expect(box.querySelectorAll(".msg-user")).toHaveLength(12);

		// 上一回合正文保持最终回复样式。新正文只将同轮较早的正文转成阶段回复。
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
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});
