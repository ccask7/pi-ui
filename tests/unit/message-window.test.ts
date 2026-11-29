import { describe, expect, it } from "vitest";
import type { UiMessage } from "../../web/src/types.js";
import {
	computeMessageWindowStart,
	ensureMessageInWindow,
	extendMessageWindowStart,
} from "../../web/src/message-window.js";

function message(id: string, role: UiMessage["role"]): UiMessage {
	return { id, role, content: [], timestamp: Number(id.replace(/\D/g, "")) || 0 } as UiMessage;
}

function turns(count: number, size = 4): UiMessage[] {
	return Array.from({ length: count * size }, (_, i) => message(`m${i}`, i % size === 0 ? "user" : "assistant"));
}

describe("message-window", () => {
	it("首屏保留最近 10 个完整用户回合", () => {
		const messages = turns(25);
		const start = computeMessageWindowStart(messages);
		expect(start).toBe(60);
		expect(messages[start].role).toBe("user");
		expect(messages.slice(start)).toHaveLength(40);
	});

	it("短会话从第一条开始", () => {
		expect(computeMessageWindowStart(turns(3))).toBe(0);
		expect(computeMessageWindowStart([])).toBe(0);
	});

	it("向上扩展一页并收敛到第一条", () => {
		const messages = turns(25);
		const initial = computeMessageWindowStart(messages);
		const earlier = extendMessageWindowStart(messages, initial);
		expect(earlier).toBe(20);
		expect(messages[earlier].role).toBe("user");
		expect(extendMessageWindowStart(messages, earlier)).toBe(0);
		expect(extendMessageWindowStart(messages, 0)).toBe(0);
	});

	it("跨页目标向用户回合边界对齐，已显示目标不改变窗口", () => {
		const messages = turns(25);
		const initial = computeMessageWindowStart(messages);
		expect(ensureMessageInWindow(messages, initial, "m61")).toBe(60);
		expect(ensureMessageInWindow(messages, initial, "m22")).toBe(20);
		expect(ensureMessageInWindow(messages, initial, "missing")).toBe(initial);
	});

	it("不足 10 回合时保留首条用户消息之前的压缩摘要等记录", () => {
		const messages = [message("summary", "compactionSummary"), ...turns(2)];
		expect(computeMessageWindowStart(messages)).toBe(0);
	});

	it("消息数量上限不会切断超大回合", () => {
		const messages = turns(5, 30);
		const start = computeMessageWindowStart(messages, 0, 10, 80);
		expect(start).toBe(60);
		expect(messages[start].role).toBe("user");
	});
});
