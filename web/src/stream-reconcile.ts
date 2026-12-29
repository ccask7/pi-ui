import type { UiContentBlock, UiMessage } from "./types";
import { currentTurnBoundary } from "./activity-turns";

function blockIsPrefix(stream: UiContentBlock, final: UiContentBlock): boolean {
	if (stream.type !== final.type) return false;
	if (stream.type === "text" && final.type === "text") {
		return typeof stream.text !== "string" || (typeof final.text === "string" && final.text.startsWith(stream.text));
	}
	if (stream.type === "thinking" && final.type === "thinking") {
		return (
			typeof stream.thinking !== "string" ||
			(typeof final.thinking === "string" && final.thinking.startsWith(stream.thinking))
		);
	}
	if (stream.type === "toolCall" && final.type === "toolCall") {
		if (stream.id !== final.id || stream.name !== final.name) return false;
		return (
			typeof stream.argumentsText !== "string" ||
			(typeof final.argumentsText === "string" && final.argumentsText.startsWith(stream.argumentsText))
		);
	}
	return true;
}

function messageIsPrefix(stream: UiMessage, final: UiMessage): boolean {
	return (
		stream.content.length <= final.content.length &&
		stream.content.every((block, index) => blockIsPrefix(block, final.content[index]))
	);
}

/**
 * A finalized assistant message and its transient `stream-*` copy can briefly
 * coexist when message deltas and snapshot checkpoints cross. Suppress only
 * that same-message overlap: timestamp identifies the SDK assistant bubble,
 * and the content-prefix check protects a genuinely new bubble created in the
 * same millisecond. Identical text in unrelated turns is never deduplicated.
 */
export function reconcileStreamingMessage(
	messages: readonly UiMessage[],
	streamingMessage: UiMessage | null,
	userIndex = currentTurnBoundary(messages).userIndex,
): UiMessage | null {
	const timestamp = streamingMessage?.timestamp;
	if (
		!streamingMessage ||
		streamingMessage.role !== "assistant" ||
		typeof timestamp !== "number" ||
		!Number.isFinite(timestamp) ||
		timestamp <= 0
	) {
		return streamingMessage;
	}
	// A formal new question is an identity boundary. Identical timestamps and
	// content across questions do not prove this frame belongs to old history.
	// Keep the original prefix validation for an older frame whose timestamp
	// precedes the formal current user checkpoint.
	const user = messages[userIndex];
	const canBeStale = user?.timestamp != null && timestamp < user.timestamp;
	const start = canBeStale ? 0 : userIndex + 1;
	for (let i = messages.length - 1; i >= start; i--) {
		const message = messages[i];
		if (message.role !== "assistant" || message.timestamp !== streamingMessage.timestamp) continue;
		if (messageIsPrefix(streamingMessage, message)) return null;
	}
	return streamingMessage;
}
