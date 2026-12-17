import type { ServerMessage, ToolStatus, UiMessage, UiState } from "./types";

export interface LiveOutput {
	text: string;
	omitted: number;
}

export type ToolEvent = Extract<ServerMessage, { type: "tool_delta" | "tool_status" }>;
interface ToolState {
	liveOutputs: ReadonlyMap<string, LiveOutput>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
}
export type ConversationTools = ReadonlyMap<string, ToolState>;
export const EMPTY_TOOLS: ToolState = { liveOutputs: new Map(), toolStatuses: new Map() };

// Keep only the newest output. Localized notices must never enter the buffer.
const LIMIT = 200_000;

export function appendLiveOutput(prev: LiveOutput | undefined, delta: string): LiveOutput {
	const text = (prev?.text ?? "") + delta;
	const dropped = Math.max(0, text.length - LIMIT);
	return { text: text.slice(dropped), omitted: (prev?.omitted ?? 0) + dropped };
}

function resultId(m: UiMessage) {
	return m.role === "bashExecution" ? `bash-${m.id}` : m.role === "toolResult" ? m.toolCallId : undefined;
}

export function recordToolEvent(tools: ConversationTools, ui: UiState | null, event: ToolEvent): ConversationTools {
	const { conversationId, toolCallId } = event;
	if (!conversationId) return tools;
	const current = tools.get(conversationId) ?? EMPTY_TOOLS;
	const { liveOutputs, toolStatuses } = current;
	// A late event must not resurrect an already committed call. Only check
	// the first event of a call. Background calls reconcile on the next full snapshot.
	if (
		!liveOutputs.has(toolCallId) &&
		!toolStatuses.has(toolCallId) &&
		ui?.conversationId === conversationId &&
		ui.messages.some((m) => resultId(m) === toolCallId)
	)
		return tools;
	const next =
		event.type === "tool_delta"
			? {
					toolStatuses,
					liveOutputs: new Map(liveOutputs).set(toolCallId, appendLiveOutput(liveOutputs.get(toolCallId), event.delta)),
				}
			: { liveOutputs, toolStatuses: new Map(toolStatuses).set(toolCallId, event) };
	return new Map(tools).set(conversationId, next);
}

/** Full history on resync, only appended messages on a chained checkpoint. */
export function pruneToolState(
	tools: ConversationTools,
	conversationId: string,
	messages: readonly UiMessage[],
): ConversationTools {
	const state = tools.get(conversationId);
	if (!state || !messages.length) return tools;
	let outputs: Map<string, LiveOutput> | undefined;
	let statuses: Map<string, ToolStatus> | undefined;
	for (const m of messages) {
		const id = resultId(m);
		if (!id) continue;
		if (state.liveOutputs.has(id)) (outputs ??= new Map(state.liveOutputs)).delete(id);
		if (m.role === "toolResult" && state.toolStatuses.has(id)) (statuses ??= new Map(state.toolStatuses)).delete(id);
	}
	if (!outputs && !statuses) return tools;
	const liveOutputs = outputs ?? state.liveOutputs;
	const toolStatuses = statuses ?? state.toolStatuses;
	const next = new Map(tools);
	if (liveOutputs.size || toolStatuses.size) next.set(conversationId, { liveOutputs, toolStatuses });
	else next.delete(conversationId);
	return next;
}
