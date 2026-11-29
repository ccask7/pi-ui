import type { UiMessage } from "./types";

export const MESSAGE_PAGE_TURNS = 10;
export const MESSAGE_PAGE_MAX_MESSAGES = 80;

/** Choose a suffix at a user-turn boundary. A single oversized turn stays whole. */
export function computeMessageWindowStart(
	messages: readonly UiMessage[],
	fromIndex = 0,
	turns = MESSAGE_PAGE_TURNS,
	maxMessages = MESSAGE_PAGE_MAX_MESSAGES,
): number {
	const from = Math.max(0, Math.min(fromIndex, messages.length));
	if (from === 0 && messages.length === 0) return 0;
	let turnStart = from;
	let seen = 0;
	for (let i = messages.length - 1; i >= from; i--) {
		if (messages[i].role !== "user") continue;
		turnStart = i;
		seen++;
		if (seen >= turns) break;
	}
	// Fewer than one full page: retain the complete prefix, including compaction
	// summaries and other leading records before the first user turn.
	if (seen < turns && messages.length - from <= maxMessages) return from;
	let start = Math.max(turnStart, messages.length - maxMessages, from);
	while (start > from && messages[start]?.role !== "user") start--;
	return start;
}

export function extendMessageWindowStart(messages: readonly UiMessage[], currentStart: number): number {
	if (currentStart <= 0) return 0;
	return computeMessageWindowStart(messages.slice(0, currentStart));
}

/** Reveal a target by extending the existing suffix; unknown targets keep it unchanged. */
export function ensureMessageInWindow(messages: readonly UiMessage[], currentStart: number, messageId: string): number {
	const target = messages.findIndex((message) => message.id === messageId);
	if (target < 0 || target >= currentStart) return currentStart;
	let start = target;
	while (start > 0 && messages[start]?.role !== "user") start--;
	return start;
}
