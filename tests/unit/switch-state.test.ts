import { describe, expect, it } from "vitest";
import { chatReducer, initialChatState } from "../../web/src/use-chat.js";
import type { UiState } from "../../web/src/types.js";

function ui(conversationId: string, sessionFile: string): UiState {
	return {
		conversationId,
		sessionFile,
		messages: [],
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		tools: [],
		stats: { tokens: {} },
		queue: { steering: [], followUp: [] },
	} as unknown as UiState;
}

describe("switch navigation state", () => {
	it("点击反馈立即生效但保留已确认 active，直到最新 ack 快照到达", () => {
		let state = chatReducer(initialChatState(), {
			type: "snapshot",
			state: ui("c-old", "old.jsonl"),
		});
		expect(state.activeConversationId).toBe("c-old");

		state = chatReducer(state, {
			type: "switch_begin",
			requestId: 1,
			kind: "session",
			target: "new-a.jsonl",
		});
		expect(state.activeConversationId).toBe("c-old");
		expect(state.pendingSessionPath).toBe("new-a.jsonl");
		expect(state.switchRequestId).toBe(1);

		// 服务端广播更早改掉 activeId 也不能提前替换确认态。
		state = chatReducer(state, { type: "conversations", conversations: [], activeId: "c-new" });
		expect(state.activeConversationId).toBe("c-old");

		state = chatReducer(state, {
			type: "snapshot",
			state: ui("c-new", "new-a.jsonl"),
			switchAck: { requestId: 1, ok: true, kind: "session", target: "new-a.jsonl" },
		});
		expect(state.activeConversationId).toBe("c-new");
		expect(state.pendingSessionPath).toBeNull();
		expect(state.pendingConversationId).toBeNull();
	});

	it("快速连续点击时丢弃旧 ack 快照，最后一次请求优先", () => {
		let state = chatReducer(initialChatState(), { type: "snapshot", state: ui("c-old", "old.jsonl") });
		state = chatReducer(state, { type: "switch_begin", requestId: 1, kind: "session", target: "a.jsonl" });
		state = chatReducer(state, { type: "switch_begin", requestId: 2, kind: "session", target: "b.jsonl" });
		state = chatReducer(state, { type: "switch_begin", requestId: 3, kind: "session", target: "c.jsonl" });

		const stale = chatReducer(state, {
			type: "snapshot",
			state: ui("c-a", "a.jsonl"),
			switchAck: { requestId: 1, ok: true, kind: "session", target: "a.jsonl" },
		});
		expect(stale).toBe(state);
		expect(stale.activeConversationId).toBe("c-old");
		expect(stale.pendingSessionPath).toBe("c.jsonl");

		const latest = chatReducer(state, {
			type: "snapshot",
			state: ui("c-final", "c.jsonl"),
			switchAck: { requestId: 3, ok: true, kind: "session", target: "c.jsonl" },
		});
		expect(latest.activeConversationId).toBe("c-final");
		expect(latest.pendingSessionPath).toBeNull();
	});

	it("失败 ack 清除等待态并保留权威旧快照", () => {
		let state = chatReducer(initialChatState(), { type: "snapshot", state: ui("c-old", "old.jsonl") });
		state = chatReducer(state, { type: "switch_begin", requestId: 4, kind: "conversation", target: "c-missing" });
		state = chatReducer(state, {
			type: "snapshot",
			state: ui("c-old", "old.jsonl"),
			switchAck: { requestId: 4, ok: false, kind: "conversation", target: "c-missing" },
		});
		expect(state.activeConversationId).toBe("c-old");
		expect(state.pendingConversationId).toBeNull();
	});

	it("连接断开时取消挂起指示，不改变确认会话", () => {
		let state = chatReducer(initialChatState(), { type: "snapshot", state: ui("c-old", "old.jsonl") });
		state = chatReducer(state, { type: "switch_begin", requestId: 5, kind: "session", target: "next.jsonl" });
		state = chatReducer(state, { type: "status", status: "closed" });
		expect(state.pendingSessionPath).toBeNull();
		expect(state.activeConversationId).toBe("c-old");
	});
});
