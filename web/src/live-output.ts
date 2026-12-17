import type { ToolStatus, UiMessage } from "./types";

export interface LiveOutput {
	text: string;
	omitted: number;
}

// Keep only the newest output. Localized notices must never enter the buffer.
const LIMIT = 200_000;

export function appendLiveOutput(prev: LiveOutput | undefined, delta: string): LiveOutput {
	const text = (prev?.text ?? "") + delta;
	const dropped = Math.max(0, text.length - LIMIT);
	return { text: text.slice(dropped), omitted: (prev?.omitted ?? 0) + dropped };
}

/** Prune both maps in one pass without mutating the previous React state. */
export function pruneToolState(
	state: { liveOutputs: Map<string, LiveOutput>; toolStatuses: Map<string, ToolStatus> },
	messages: readonly UiMessage[],
) {
	let { liveOutputs, toolStatuses } = state;
	for (const m of messages) {
		if (!liveOutputs.size && !toolStatuses.size) break;
		const id = m.role === "bashExecution" ? `bash-${m.id}` : m.role === "toolResult" && m.toolCallId;
		if (!id) continue;
		if (liveOutputs.has(id)) {
			if (liveOutputs === state.liveOutputs) liveOutputs = new Map(liveOutputs);
			liveOutputs.delete(id);
		}
		if (m.role === "toolResult" && toolStatuses.has(id)) {
			if (toolStatuses === state.toolStatuses) toolStatuses = new Map(toolStatuses);
			toolStatuses.delete(id);
		}
	}
	return { liveOutputs, toolStatuses };
}
