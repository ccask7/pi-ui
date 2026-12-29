/**
 * Collaboration runtime contract.
 *
 * CollaborationService owns relations/tasks; the runtime host (AgentService)
 * owns ordinary session instances: opening them on demand in the background,
 * single-writer checks, slot reservation, task run binding and resource release.
 * `server/collaboration/runtime.ts` also holds small pure helpers shared by the
 * host event bridge.
 */
import type { CollabErrorCode, CollabTaskSummary } from "../protocol.js";

/** SDK run lifecycle events forwarded by the runtime host for a bound task. */
export interface CollabRuntimeEvent {
	kind: "run_start" | "run_end" | "pending" | "input" | "delivery_settled";
	conversationId: string;
	sessionId: string;
	/** Task this event belongs to (late events from an older delivery are ignored). */
	taskId?: string;
	runId?: string;
	/** run_end only */
	willRetry?: boolean;
	outcome?: "succeeded" | "failed" | "stopped";
	text?: string;
	truncated?: boolean;
	resultEntryId?: string | null;
	memberName?: string;
	inputEntryId?: string | null;
	errorCode?: string;
	errorMessage?: string;
	/** delivery_settled only: user stop requested / delivery canceled before run start. */
	canceled?: boolean;
}

/** Stricter-of dispatch policy intersection (dispatcher ∩ target/workspace/global). */
export interface CollabDispatchPolicy {
	permissionPreset?: string;
	agentPreset?: string;
}

export interface CollabOpenMemberOptions {
	preferClientId?: string;
	policy?: CollabDispatchPolicy;
	/** Task this dispatch belongs to (for atomic write ownership checks). */
	taskId?: string;
}

export interface CollabWriteClaimResult {
	ok: boolean;
	errorCode?: CollabErrorCode;
	error?: string;
	clientId?: string;
	convId?: string;
}

export interface CollabRuntimeHost {
	/** Light persisted sessions of one project (id/title/modified only). */
	listProjectSessions(
		cwd: string,
		opts?: { fresh?: boolean },
	): Promise<Array<{ sessionId: string; path: string; cwd: string; title: string; modified: number }>>;
	/** Ensure an open background conversation for an existing member session.
	 *  Must reuse any existing instance (any client), reserve a slot before any
	 *  async creation, and open with the ordinary session path — never switch the
	 *  active conversation. */
	openMember(
		cwd: string,
		sessionId: string,
		opts?: CollabOpenMemberOptions,
	): Promise<{ conversationId: string; sessionId: string }>;
	/** Create a brand-new ordinary persisted session for a new member. */
	createMember(
		cwd: string,
		opts: {
			name?: string;
			followSessionId?: string;
			model?: string;
			thinkingLevel?: string;
			preferClientId?: string;
			policy?: CollabDispatchPolicy;
		},
	): Promise<{
		conversationId: string;
		sessionId: string;
		title?: string;
		sessionFile?: string;
		model?: string;
		thinkingLevel?: string;
	}>;
	/** Resolve the dispatcher's current permission/agent preset (null = cannot
	 *  determine → dispatch must be refused rather than escalating privileges). */
	resolveDispatchPolicy?(parentSessionId: string, preferClientId?: string): CollabDispatchPolicy | null;
	/** Read an open conversation's personal (non-task) preset snapshot (for attach). */
	readPersonalPolicy?(sessionId: string): {
		agentPreset?: string;
		permissionPreset?: string;
		presetLocked?: boolean;
	} | null;
	/** Atomically reserve single-writer ownership of a member session for a task.
	 *  Rejects when any holder (any client/window) is busy or waiting on user
	 *  input, when another task holds the reservation, or when multiple idle
	 *  copies cannot be reconciled. Synchronous (runs inside the store critical section). */
	claimMemberWrite?(sessionId: string, taskId: string, preferClientId?: string): CollabWriteClaimResult;
	releaseMemberWrite?(sessionId: string, taskId: string): void;
	/** Deliver the task as an ordinary user message to the bound instance. */
	dispatchTask(conversationId: string, text: string, taskId: string): Promise<void>;
	steerTask(conversationId: string, text: string, taskId: string): Promise<void>;
	abortTask(conversationId: string, reason: string, taskId?: string): Promise<void>;
	isConversationBusy(conversationId: string): boolean;
	findOpenBySession(sessionId: string): { conversationId: string; busy: boolean } | null;
	pendingState(conversationId: string): CollabTaskSummary["pending"];
	releaseIdle(conversationId: string): void;
	readEntryText(cwd: string, sessionId: string, entryId: string, freshOnMiss?: boolean): Promise<string | null>;
	discardEmptyMember?(conversationId: string, sessionId: string): Promise<boolean>;
}

export interface CollabRuntimeError extends Error {
	code: CollabErrorCode;
}

export function runtimeError(code: CollabErrorCode, message: string): CollabRuntimeError {
	const err = new Error(message) as CollabRuntimeError;
	err.code = code;
	return err;
}

/** True when targetSessionId is a collaboration member and NONE of the caller
 *  session ids (the caller conversation itself or its parent chain) is the
 *  member's parent session. Non-member targets are never restricted here. */
export function collabMemberAccessDenied(
	callerSessionIds: string[],
	targetSessionId: string,
	links: Array<{ parentSessionId: string; childSessionId: string }>,
): boolean {
	if (!targetSessionId || links.length === 0) return false;
	const link = links.find((l) => l.childSessionId === targetSessionId);
	if (!link) return false;
	return !callerSessionIds.includes(link.parentSessionId);
}

/** Access rule for legacy subagent tools (subagent_get_result/steer/stop/list/handoff).
 *  - Collaboration members (current OR former) are task-API only: even their
 *    parent cannot read/control them through old tools, and detaching must not
 *    re-grant access.
 *  - Ordinary conversations (not a legacy subagent/derived child) are never
 *    controllable through old subagent tools.
 *  - Legacy subagent/derived conversations stay accessible only to their own
 *    parent-chain conversations (or when no caller identity exists, legacy use). */
export function legacySubagentAccessDenied(ctx: {
	callerConvId?: string;
	targetIsLegacyChild: boolean;
	targetChainConvIds: string[];
	targetIsCollabMember: boolean;
	targetIsFormerMember: boolean;
}): boolean {
	if (ctx.targetIsCollabMember || ctx.targetIsFormerMember) return true;
	if (!ctx.targetIsLegacyChild) return true;
	if (!ctx.callerConvId) return false;
	return !ctx.targetChainConvIds.includes(ctx.callerConvId);
}

/** Resolve the persistent SDK entry id for the message that triggered a run
 *  end. Matches by role + timestamp (+ text when available) against the live
 *  context entries — never assumes "last assistant reply". */
export function resolveEntryIdForMessage(
	entries: Array<{ id?: string; type?: string; message?: { role?: string; timestamp?: number; content?: unknown } }>,
	message: { role?: string; timestamp?: number; content?: unknown } | undefined,
	extractText: (content: unknown) => string,
): string | undefined {
	if (!message || !message.role) return undefined;
	const wantText = extractText(message.content).trim();
	const ts = message.timestamp;
	let fallback: string | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (!e || e.type !== "message" || !e.id || !e.message) continue;
		if (e.message.role !== message.role) continue;
		if (typeof ts === "number" && typeof e.message.timestamp === "number" && e.message.timestamp !== ts) continue;
		const text = extractText(e.message.content).trim();
		if (wantText && text === wantText) return e.id;
		if (!fallback) fallback = e.id;
	}
	return fallback;
}

/** Find the user-message entry that immediately precedes a result entry. */
export function findInputEntryId(
	entries: Array<{ id?: string; type?: string; message?: { role?: string } }>,
	resultEntryId: string | undefined,
): string | undefined {
	if (!resultEntryId) return undefined;
	const idx = entries.findIndex((e) => e?.id === resultEntryId);
	if (idx < 0) return undefined;
	for (let i = idx - 1; i >= 0; i--) {
		const e = entries[i];
		if (e && e.type === "message" && e.id && e.message?.role === "user") return e.id;
	}
	return undefined;
}
