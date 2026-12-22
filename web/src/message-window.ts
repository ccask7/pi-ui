import type { UiMessage } from "./types";

/** 旧固定分页常量仅保留给兼容调用；首屏窗口已改为按容器实际高度动态填充。 */
export const MESSAGE_PAGE_TURNS = 10;
export const MESSAGE_PAGE_MAX_MESSAGES = 80;

function clampFrom(messages: readonly UiMessage[], fromIndex: number): number {
	return Math.max(0, Math.min(fromIndex, messages.length));
}

/** 最后一位用户消息开启的回合起点；没有用户消息时保留全部（通常只有压缩摘要等）。 */
export function initialMessageWindowStart(messages: readonly UiMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") return i;
	}
	return 0;
}

/** 指定区间内用户回合数量（用于按实际高度估算每回合平均占用）。 */
export function countUserTurns(messages: readonly UiMessage[], fromIndex = 0): number {
	let count = 0;
	for (let i = clampFrom(messages, fromIndex); i < messages.length; i++) {
		if (messages[i].role === "user") count++;
	}
	return count;
}

/**
 * 从 currentStart 向前扩展指定数量的完整用户回合。
 * 若剩余历史不足则回到 0，保证压缩摘要等前置记录只在真正加载全部历史时出现。
 */
export function extendMessageWindowStart(messages: readonly UiMessage[], currentStart: number, turns = 2): number {
	const start = clampFrom(messages, currentStart);
	if (start <= 0 || turns <= 0) return 0;
	let seen = 0;
	for (let i = start - 1; i >= 0; i--) {
		if (messages[i].role !== "user") continue;
		seen++;
		if (seen >= turns) return i;
	}
	return 0;
}

/** 从 fromIndex 起的后缀窗口起点：保留最近 turns 个用户回合（兼容旧调用）。 */
export function computeMessageWindowStart(
	messages: readonly UiMessage[],
	fromIndex = 0,
	turns = MESSAGE_PAGE_TURNS,
	maxMessages = MESSAGE_PAGE_MAX_MESSAGES,
): number {
	const from = clampFrom(messages, fromIndex);
	if (from === 0 && messages.length === 0) return 0;
	let turnStart = from;
	let seen = 0;
	for (let i = messages.length - 1; i >= from; i--) {
		if (messages[i].role !== "user") continue;
		turnStart = i;
		seen++;
		if (seen >= turns) break;
	}
	if (seen < turns && messages.length - from <= maxMessages) return from;
	let start = Math.max(turnStart, messages.length - maxMessages, from);
	while (start > from && messages[start]?.role !== "user") start--;
	return start;
}

/** Reveal a target by extending the existing suffix; unknown targets keep it unchanged. */
export function ensureMessageInWindow(messages: readonly UiMessage[], currentStart: number, messageId: string): number {
	const target = messages.findIndex((message) => message.id === messageId);
	if (target < 0 || target >= currentStart) return currentStart;
	let start = target;
	while (start > 0 && messages[start]?.role !== "user") start--;
	return start;
}
