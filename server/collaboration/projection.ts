/**
 * Lightweight projections and on-demand transcript reads for collaboration.
 *
 * Projections never load full chat transcripts: the left panel consumes only
 * relation/task summaries. Full text is read by SDK entry id only when a parent
 * explicitly fetches a task result (or the user opens the task detail).
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import type { CollabLink, CollabProjectSnapshot, CollabTaskSummary } from "../protocol.js";
import type { ProjectState, StoredTask } from "./store.js";

export const RESULT_TEXT_CAP = 8000;

export function summarizeTask(task: StoredTask, pending?: CollabTaskSummary["pending"]): CollabTaskSummary {
	return {
		taskId: task.taskId,
		linkId: task.linkId,
		parentSessionId: task.parentSessionId,
		targetSessionId: task.targetSessionId,
		title: task.title,
		status: task.status,
		...(pending ? { pending } : {}),
		...(task.attention ? { attention: task.attention } : {}),
		...(task.errorCode ? { errorCode: task.errorCode } : {}),
		...(task.errorMessage ? { errorMessage: task.errorMessage } : {}),
		...(task.inputEntryId ? { inputEntryId: task.inputEntryId } : {}),
		createdAt: task.createdAt,
		...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
		...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
	};
}

export function summarizeLinks(state: ProjectState): CollabLink[] {
	return toLinks(state);
}

export function toLinks(state: ProjectState): CollabLink[] {
	return state.links.map((l) => ({
		linkId: l.linkId,
		parentSessionId: l.parentSessionId,
		childSessionId: l.childSessionId,
		createdAt: l.createdAt,
	}));
}

/** Build the per-project snapshot delivered to clients (summaries only). */
export function buildSnapshot(
	projectCwd: string,
	state: ProjectState,
	pendingOf?: (task: StoredTask) => CollabTaskSummary["pending"],
): CollabProjectSnapshot {
	return {
		projectCwd,
		revision: state.revision,
		enabledParentIds: state.enabledParentIds ?? [],
		links: toLinks(state),
		tasks: state.tasks.map((t) => summarizeTask(t, pendingOf?.(t))),
	};
}

/** Keep only tasks whose link still exists (detached members' history is no
 *  longer reachable from the parent or snapshot). */
export function visibleTasks(state: ProjectState): StoredTask[] {
	const linkIds = new Set(state.links.map((l) => l.linkId));
	return state.tasks.filter((t) => linkIds.has(t.linkId));
}

export interface EntryTextResult {
	ok: boolean;
	text?: string;
	reason?: "missing" | "not_message" | "empty";
}

interface RawEntry {
	id?: string;
	type?: string;
	message?: {
		role?: string;
		content?: unknown;
		timestamp?: number;
		stopReason?: string;
		errorMessage?: string;
	};
}

export function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const b = block as { type?: string; text?: string };
		if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
	}
	return parts.join("\n").trim();
}

/** Find and extract the assistant/user text of ONE persisted SDK entry by id.
 *  Streams the JSONL line by line and stops at the match — never returns "the
 *  current last reply". */
export async function readEntryText(transcriptPath: string, entryId: string): Promise<EntryTextResult> {
	if (!entryId || !transcriptPath || !existsSync(transcriptPath)) return { ok: false, reason: "missing" };
	let size = 0;
	try {
		size = statSync(transcriptPath).size;
	} catch {
		return { ok: false, reason: "missing" };
	}
	if (size === 0) return { ok: false, reason: "missing" };
	const rl = createInterface({ input: createReadStream(transcriptPath, { encoding: "utf8" }), crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			if (!line.includes(entryId)) continue;
			let entry: RawEntry;
			try {
				entry = JSON.parse(line) as RawEntry;
			} catch {
				continue;
			}
			if (entry.id !== entryId) continue;
			if (entry.type !== "message" || !entry.message) return { ok: false, reason: "not_message" };
			const role = entry.message.role;
			if (role !== "assistant" && role !== "user") return { ok: false, reason: "not_message" };
			const text = extractMessageText(entry.message.content);
			if (!text) return { ok: false, reason: "empty" };
			return { ok: true, text };
		}
		return { ok: false, reason: "missing" };
	} finally {
		rl.close();
	}
}

export function truncateResult(text: string, cap = RESULT_TEXT_CAP): { text: string; truncated: boolean } {
	if (text.length <= cap) return { text, truncated: false };
	return {
		text: excerptText(text, cap),
		truncated: true,
	};
}

/** Bound text by UTF-16 characters, preserving both ends and labelling omissions. */
export function excerptText(text: string, cap: number): string {
	if (text.length <= cap) return text;
	const marker = "\n[节选 / Excerpt; middle omitted]\n";
	if (cap <= marker.length) return marker.slice(0, cap);
	const tail = Math.floor((cap - marker.length) / 2);
	return text.slice(0, cap - marker.length - tail) + marker + text.slice(-tail);
}
