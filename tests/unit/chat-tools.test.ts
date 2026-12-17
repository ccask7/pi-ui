// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { chatReducer, initialChatState } from "../../web/src/use-chat.js";
import type { UiMessage, UiState } from "../../web/src/types.js";

const call = { toolCallId: "same", toolName: "bash" };
const result = { ...call, role: "toolResult", id: "r", content: [] };
const delta = (conversationId: string, delta: string) =>
	({ ...call, type: "tool_delta", conversationId, seq: 1, delta }) as const;
const status = (conversationId: string) => ({ ...call, type: "tool_status", conversationId, isError: true }) as const;
const snapshot = (conversationId: string, messages: UiMessage[] = []) =>
	({ type: "snapshot", state: { conversationId, messages, rev: 1 } as UiState }) as const;
const checkpoint = (baseRev: number, appended: UiMessage[] = []) => ({
	type: "snapshot_delta" as const,
	baseRev,
	rev: baseRev + 1,
	conversationId: "A",
	appended,
	state: { conversationId: "A", rev: baseRev + 1 } as UiState,
});
const initial = initialChatState();

it("同名工具跨对话隔离，切回保留后台输出、结束状态，关闭后释放", () => {
	let s = chatReducer(initial, snapshot("A"));
	s = chatReducer(s, delta("A", "first"));
	s = chatReducer(s, snapshot("B"));
	s = chatReducer(s, delta("B", "second"));
	s = chatReducer(s, delta("A", " background"));
	s = chatReducer(s, status("A"));
	expect(s.tools.get("B")?.liveOutputs.get("same")?.text).toBe("second");
	expect(s.tools.get("B")?.toolStatuses.size).toBe(0);
	s = chatReducer(s, snapshot("A"));
	expect(s.tools.get("A")?.liveOutputs.get("same")?.text).toBe("first background");
	expect(s.tools.get("A")?.toolStatuses.get("same")?.isError).toBe(true);
	s = chatReducer(s, { type: "conversations", activeId: "A", conversations: [] });
	expect([...s.tools.keys()]).toEqual(["A"]);
});

it("空增量不读历史，断链不清理，追加结果仅清理对应对话，迟到事件不能复活已完成工具", () => {
	const read = vi.fn(() => "assistant");
	const history = Array.from({ length: 10_000 }, (_, i) => ({
		id: String(i),
		content: [],
		get role() {
			return read();
		},
	}));
	let s = chatReducer(initial, snapshot("A", history));
	s = chatReducer(s, delta("A", "1"));
	s = chatReducer(s, delta("B", "2"));
	read.mockClear();
	const before = s.tools;
	for (let i = 1; i <= 100; i++) s = chatReducer(s, checkpoint(i));
	expect(s.tools).toBe(before);
	expect(chatReducer(s, checkpoint(99, [result]))).toBe(s);
	s = chatReducer(s, checkpoint(101, [result]));
	expect(read).not.toHaveBeenCalled();
	expect([...s.tools.keys()]).toEqual(["B"]);
	expect(chatReducer(s, delta("A", "late"))).toBe(s);
	expect(chatReducer(s, status("A"))).toBe(s);
	expect(chatReducer(s, snapshot("B", [result])).tools.size).toBe(0);
});
