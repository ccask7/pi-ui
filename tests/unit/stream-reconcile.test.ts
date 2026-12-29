import { describe, expect, it } from "vitest";
import { reconcileStreamingMessage } from "../../web/src/stream-reconcile";
import type { UiContentBlock, UiMessage } from "../../web/src/types";

function assistant(id: string, timestamp: number, content: UiContentBlock[]): UiMessage {
	return { id, role: "assistant", timestamp, content };
}

describe("reconcileStreamingMessage", () => {
	it("正式消息已包含完整流式内容时只保留正式消息", () => {
		const final = assistant("a-10-1", 10, [{ type: "text", text: "完整回复" }]);
		const stream = assistant("stream-10", 10, [{ type: "text", text: "完整回复" }]);
		expect(reconcileStreamingMessage([final], stream)).toBeNull();
	});

	it("快照先到时，尚未结束的本地流式前缀也不会重复显示", () => {
		const final = assistant("a-10-1", 10, [
			{ type: "thinking", thinking: "完整思考" },
			{ type: "text", text: "完整回复" },
			{ type: "toolCall", id: "call-1", name: "read", argumentsText: '{"path":"a.ts"}' },
		]);
		const stream = assistant("stream-10", 10, [
			{ type: "thinking", thinking: "完整" },
			{ type: "text", text: "完整回" },
		]);
		expect(reconcileStreamingMessage([final], stream)).toBeNull();
	});

	it("工具参数快照比本地流式参数完整时也能完成交接", () => {
		const final = assistant("a-10-1", 10, [
			{ type: "toolCall", id: "call-1", name: "read", argumentsText: '{"path":"a.ts"}' },
		]);
		const stream = assistant("stream-10", 10, [
			{ type: "toolCall", id: "call-1", name: "read", argumentsText: '{"path":' },
		]);
		expect(reconcileStreamingMessage([final], stream)).toBeNull();
	});

	it("同毫秒但内容不同的新助手消息不会被误删", () => {
		const final = assistant("a-10-1", 10, [{ type: "text", text: "第一阶段" }]);
		const stream = assistant("stream-10", 10, [{ type: "text", text: "第二阶段" }]);
		expect(reconcileStreamingMessage([final], stream)).toBe(stream);
	});

	it("不同回合并文本相同也不按正文全局去重", () => {
		const final = assistant("a-10-1", 10, [{ type: "text", text: "相同回复" }]);
		const stream = assistant("stream-11", 11, [{ type: "text", text: "相同回复" }]);
		expect(reconcileStreamingMessage([final], stream)).toBe(stream);
	});

	it("没有正式消息或没有流式消息时保持原状态", () => {
		const stream = assistant("stream-10", 10, [{ type: "text", text: "输出中" }]);
		expect(reconcileStreamingMessage([], stream)).toBe(stream);
		expect(reconcileStreamingMessage([], null)).toBeNull();
	});
});

it("identical content and timestamp across two formal questions does not deduplicate the new stream", () => {
	const first = { id: "u1", role: "user", timestamp: 8, content: [] };
	const second = { id: "u2", role: "user", timestamp: 10, content: [] };
	const final = assistant("a-10-1", 10, [{ type: "text", text: "same" }]);
	const stream = assistant("stream-10", 10, [{ type: "text", text: "same" }]);
	expect(reconcileStreamingMessage([first, final, second], stream)).toBe(stream);
});

it("a proven stale frame from before the current user checkpoint remains suppressed", () => {
	const first = { id: "u1", role: "user", timestamp: 8, content: [] };
	const second = { id: "u2", role: "user", timestamp: 20, content: [] };
	const final = assistant("a-10-1", 10, [{ type: "text", text: "previous" }]);
	const stream = assistant("stream-10", 10, [{ type: "text", text: "previous" }]);
	expect(reconcileStreamingMessage([first, final, second], stream)).toBeNull();
});

it("unknown streaming timestamp stays unreconciled", () => {
	const stream = { id: "stream-0", role: "assistant", timestamp: 0, content: [] };
	const final = assistant("a-0-1", 0, []);
	expect(reconcileStreamingMessage([final], stream)).toBe(stream);
});
