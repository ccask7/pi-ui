/**
 * Unified per-session visual status used by the left panel and the top chat tab
 * bar. One icon per session, computed from the CURRENT task/round only:
 *   question (needs user) > waiting (starting / retry / parent collab_wait) >
 *   executing > failure; finished/stopped rounds show no status icon.
 */
import type { CollabTaskSummary, ConversationSummary } from "./types";

export type CollabStatusKind = "executing" | "waiting" | "question" | "failure" | "none";

export interface SessionStatusInput {
	/** Latest task of this member (optional for ordinary/parent sessions). */
	task?: CollabTaskSummary;
	/** Live/background conversation summary (if open anywhere in this client). */
	conv?: Partial<
		Pick<
			ConversationSummary,
			"isStreaming" | "hasQuestion" | "error" | "collabWaiting" | "lastRunKind" | "lastRunAt" | "sessionActivity"
		>
	> | null;
	/** Current active approval belongs to this session. */
	isApproval?: boolean;
	/** Persisted session list activity (history rows without live conv). */
	sessionActivity?: "unread" | "failed";
}

export interface ResolvedSessionStatus {
	kind: CollabStatusKind;
	/** i18n key for hover / aria label. */
	labelKey: string;
}

export function resolveSessionStatus(input: SessionStatusInput): ResolvedSessionStatus {
	const { task, conv } = input;
	// A newer personal round clears a previous task's failure/interrupted mark.
	const personalAfterTask =
		!!task && conv?.lastRunKind === "personal" && (conv.lastRunAt ?? 0) > (task.endedAt ?? task.createdAt);
	const currentTask = task && !personalAfterTask ? task : undefined;
	const taskActive = !!currentTask && (currentTask.status === "starting" || currentTask.status === "running");
	const taskNeedsUser =
		taskActive &&
		currentTask!.pending !== undefined &&
		(currentTask!.pending === "approval" || currentTask!.pending === "question");

	// 1) Needs the user: question / approval.
	if (input.isApproval) return { kind: "question", labelKey: "collabPendingApproval" };
	if (conv?.hasQuestion) return { kind: "question", labelKey: "collabPendingQuestion" };
	if (taskNeedsUser) {
		return {
			kind: "question",
			labelKey: currentTask!.pending === "approval" ? "collabPendingApproval" : "collabPendingQuestion",
		};
	}

	// 2) Waiting: starting / retry / parent blocked in collab_wait.
	if (taskActive && currentTask!.status === "starting") {
		return { kind: "waiting", labelKey: "collabTaskStarting" };
	}
	if (taskActive && currentTask!.pending === "retry") {
		return { kind: "waiting", labelKey: "collabPendingRetry" };
	}
	if (conv?.collabWaiting) {
		return { kind: "waiting", labelKey: "collabStatusWaitingMembers" };
	}

	// 3) Executing: real active task, or a personal/ordinary streaming run.
	if (taskActive && currentTask!.status === "running") {
		return { kind: "executing", labelKey: "collabStatusExecuting" };
	}
	if (conv?.isStreaming) {
		return { kind: "executing", labelKey: "collabStatusExecuting" };
	}

	// 4) Failure: failed/interrupted task or a failed run. Completed/stopped clear it.
	if (currentTask && (currentTask.status === "failed" || currentTask.status === "interrupted")) {
		return {
			kind: "failure",
			labelKey: currentTask.status === "interrupted" ? "collabTaskInterrupted" : "collabTaskFailed",
		};
	}
	if (conv?.error || conv?.sessionActivity === "failed" || input.sessionActivity === "failed") {
		return { kind: "failure", labelKey: "collabTaskFailed" };
	}

	return { kind: "none", labelKey: "" };
}
