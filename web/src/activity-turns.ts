import type { UiContentBlock, UiMessage, UiThinkingBlock, UiToolCallBlock } from "./types";

export function asThinking(block: UiContentBlock): UiThinkingBlock | null {
	return block.type === "thinking" && typeof (block as UiThinkingBlock).thinking === "string"
		? (block as UiThinkingBlock)
		: null;
}

export function asToolCall(block: UiContentBlock): UiToolCallBlock | null {
	return block.type === "toolCall" &&
		typeof (block as UiToolCallBlock).id === "string" &&
		typeof (block as UiToolCallBlock).name === "string"
		? (block as UiToolCallBlock)
		: null;
}

export interface TurnActivity {
	/** 同一轮所有助手消息中的思考与工具调用，保持原始顺序。 */
	blocks: UiContentBlock[];
	/** 唯一工作记录挂在该消息上，其他助手消息只隐藏自己的过程块。 */
	ownerId: string | null;
	startedAt: number;
	/** 只有最后一个用户回合可以处于运行中。 */
	streaming: boolean;
	/** 整个回合只在这条消息上显示一次 PI 消息头。 */
	headerId: string;
	/** 当前最后一条非空正文按正常回复显示；后续正文出现时前一条转为阶段回复。 */
	finalTextId: string | null;
	/** 本轮最后一条助手消息的终止原因与错误信息（判定整轮结局，而非单次工具结果）。 */
	stopReason?: string;
	errorMessage?: string;
}

export type TurnConclusion = "complete" | "stopped" | "failed" | "unfinished";

/** A user stop remains a stop even if the SDK supplies an accompanying error. */
export function turnConclusion(stopReason?: string, errorMessage?: string): TurnConclusion {
	if (stopReason === "aborted" || stopReason === "cancelled" || stopReason === "canceled") return "stopped";
	if (stopReason === "error" || errorMessage?.trim()) return "failed";
	if (stopReason === "stop" || stopReason === "length") return "complete";
	return "unfinished";
}

export interface TurnBoundary {
	/** -1 for imported/pre-user transcripts. */
	userIndex: number;
	userId: string | null;
	lastAssistant?: UiMessage;
}

/** Inspect only the authoritative tail; custom/tool messages do not start a new question. */
export function currentTurnBoundary(messages: readonly UiMessage[]): TurnBoundary {
	let lastAssistant: UiMessage | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "user") return { userIndex: i, userId: m.entryId || m.id, lastAssistant };
		if (m.role === "assistant" && !lastAssistant) lastAssistant = m;
	}
	return { userIndex: -1, userId: null, lastAssistant };
}

export function turnPresentation(
	boundary: TurnBoundary,
	isStreaming: boolean,
	live: UiMessage | null,
	retrying: boolean,
	compacting: boolean,
) {
	const conversationBusy = isStreaming || !!live;
	const assistant = boundary.lastAssistant;
	const terminal = !!assistant && turnConclusion(assistant.stopReason, assistant.errorMessage) !== "unfinished";
	// A newly delivered frame can precede the formal user checkpoint. With a
	// terminal prior assistant, ownership is uncertain: render a transient tail
	// rather than reactivating that assistant's settled group or inventing a user.
	// An explicit auto-retry is a known continuation of the current user turn.
	const unownedLive = !!live && terminal && !retrying;
	return {
		conversationBusy,
		unownedLive,
		turnStreaming: conversationBusy && (!terminal || retrying || (!!live && !unownedLive)),
		waiting: isStreaming && !retrying && !compacting && !live && !assistant,
	};
}

function isActivity(block: UiContentBlock): boolean {
	return block.type === "thinking" || block.type === "toolCall";
}

function hasText(message: UiMessage): boolean {
	return message.content.some(
		(block) => block.type === "text" && "text" in block && typeof block.text === "string" && !!block.text.trim(),
	);
}

/** 流式期间也只把较早的正文标为阶段回复，正在输出的最后正文保持正常样式。 */
export function isStageAssistantMessage(message: UiMessage, turn: TurnActivity | undefined): boolean {
	return message.role === "assistant" && !!turn && hasText(message) && turn.finalTextId !== message.id;
}

/** 将协议上的多条 assistant 消息归并成 UI 上的一个用户回合。
 * 工具结果和附件等穿插消息不会切断回合；只有下一条用户消息会开启新回合。 */
export function collectTurnActivities(
	messages: readonly UiMessage[],
	isStreaming: boolean,
): ReadonlyMap<string, TurnActivity> {
	const result = new Map<string, TurnActivity>();
	let current: TurnActivity | undefined;
	let needsHeader = false;
	for (const message of messages) {
		if (message.role === "user") {
			current = undefined;
			continue;
		}
		if (message.role !== "assistant") continue;
		if (!current) {
			current = {
				blocks: [],
				ownerId: null,
				startedAt: message.timestamp ?? 0,
				streaming: false,
				headerId: message.id,
				finalTextId: null,
			};
			needsHeader = true;
		}
		result.set(message.id, current);
		current.stopReason = message.stopReason;
		current.errorMessage = message.errorMessage;
		const text = hasText(message);
		if (text) current.finalTextId = message.id;
		if (needsHeader && (text || message.errorMessage || message.content.some(isActivity))) {
			current.headerId = message.id;
			needsHeader = false;
		}
		for (const block of message.content) {
			if (!isActivity(block)) continue;
			if (current.ownerId === null) {
				current.ownerId = message.id;
				current.startedAt = message.timestamp ?? 0;
			}
			current.blocks.push(block);
		}
	}
	if (current) current.streaming = isStreaming;
	return result;
}
