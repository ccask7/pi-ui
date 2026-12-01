import type { UiContentBlock, UiMessage } from "./types";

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
): UiMessage | null {
	if (!streamingMessage || streamingMessage.role !== "assistant" || streamingMessage.timestamp == null) {
		return streamingMessage;
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant" || message.timestamp !== streamingMessage.timestamp) continue;
		if (messageIsPrefix(streamingMessage, message)) return null;
	}
	return streamingMessage;
}
