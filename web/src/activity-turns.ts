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
	let last: TurnActivity | undefined;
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
				startedAt: message.timestamp ?? Date.now(),
				streaming: false,
				headerId: message.id,
				finalTextId: null,
			};
			last = current;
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
				current.startedAt = message.timestamp ?? Date.now();
			}
			current.blocks.push(block);
		}
	}
	if (last) last.streaming = isStreaming;
	return result;
}
