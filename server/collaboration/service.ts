/**
 * Session collaboration service (host-side authority).
 *
 * Owns relation validation, authorization, dispatch/steer/stop/result/wait and
 * the persistent task lifecycle. The runtime host (AgentService) is responsible
 * for actually opening ordinary conversations in the background and delivering
 * messages to them; this module never guesses a foreground conversation and
 * never trusts caller-supplied parent/child ids without checking the relation.
 */
import { randomUUID } from "node:crypto";
import { appendTaskToWork, claimNextTask, followupLimit, listWorks, makeWait, validateFollowUp } from "./works.js";
import { CollaborationAwaitService, dropRelatedAwaits, summarizeAwaits } from "./await-service.js";
import { pick } from "../i18n.js";
import type {
	CollabAckPayload,
	CollabAwait,
	CollabFollowUp,
	CollabHandoff,
	CollabWork,
	CollabWorkSummary,
	CollabErrorCode,
	CollabLink,
	CollabTaskStatus,
	CollabTaskSummary,
} from "../protocol.js";
import { THINKING_LEVELS } from "../subagent-templates.js";
import { parseIssueNotice } from "./reports.js";
import { truncateResult, summarizeLinks, summarizeTask } from "./projection.js";
import type { CollabDispatchPolicy, CollabRuntimeEvent, CollabRuntimeHost } from "./runtime.js";
import {
	CollabError,
	CollabStore,
	CollabStoreError,
	normalizeProjectCwd,
	projectKeyOf,
	type PendingMemberMeta,
	type ProjectState,
	type StoredTask,
} from "./store.js";

export const MAX_PARALLEL_TASKS_PER_PROJECT = 3;

export type CollabActor =
	| { kind: "user"; clientId?: string }
	| {
			kind: "agent";
			parentSessionId: string;
			clientId?: string;
			conversationId?: string;
			runId?: string;
			toolCallId?: string;
			/** Host-bound limits for the current explicit @ request only. */
			selectedLinks?: readonly string[];
			autoWaitId?: string;
	  };

interface CreateMemberInput extends TaskWorkInput {
	cwd: string;
	parentSessionId: string;
	name: string;
	instruction: string;
	title?: string;
	model?: string;
	thinkingLevel?: string;
	requestKey: string;
	actor: CollabActor;
}

interface TaskWorkInput {
	followUp?: CollabFollowUp;
	workId?: string;
	issueOnly?: boolean;
}

export interface CollabResult {
	workId?: string;
	works?: CollabWorkSummary[];
	nextOffset?: number;
	ok: boolean;
	waitId?: string;
	waitStatus?: CollabAwait["status"];
	errorCode?: CollabErrorCode;
	error?: string;
	revision?: number;
	link?: CollabLink;
	linkId?: string;
	taskId?: string;
	task?: CollabTaskSummary;
	childSessionId?: string;
	parentSessionId?: string;
	status?: CollabTaskStatus;
	pending?: CollabTaskSummary["pending"];
	text?: string;
	truncated?: boolean;
	emptyResult?: boolean;
	entryId?: string;
	title?: string;
	instruction?: string;
	members?: CollabMemberView[];
	message?: string;
}

function issueInstruction(instruction: string, issueOnly?: boolean): string {
	return issueOnly && instruction
		? instruction +
				"\nFor this issue-only notification request, begin the final reply with exactly one of NO_ISSUES, FINDINGS, or UNABLE_TO_ASSESS, followed by a short conclusion. Report limitations honestly."
		: instruction;
}

function selected(actor: CollabActor, linkId: string) {
	return actor.kind !== "agent" || !actor.selectedLinks || actor.selectedLinks.includes(linkId);
}

export interface CollabMemberView {
	childSessionId: string;
	linkId: string;
	title: string;
	busy: boolean;
	pending?: CollabTaskSummary["pending"];
	lastTaskId?: string;
	lastTaskAt?: number;
	lastStatus?: CollabTaskStatus;
	lastTaskTitle?: string;
}

export type CollabUpdateListener = (ev: {
	projectCwd: string;
	baseRevision: number;
	revision: number;
	link?: CollabLink;
	removedLinkId?: string;
	task?: CollabTaskSummary;
	awaits?: CollabAwait[];
	parentEnabled?: { parentSessionId: string; enabled: boolean };
}) => void;

export interface CollaborationServiceOptions {
	dataDir: string;
	host: CollabRuntimeHost;
	now?: () => number;
	/** Optional gate: new collaboration work is refused while disabled. */
	isEnabled?: () => boolean;
}

interface TaskBinding {
	taskId: string;
	sessionId: string;
	cwd: string;
	linkedAt: number;
	/** Run ids recorded for THIS task binding (updated synchronously on run_start
	 *  so stale run_end events from a previous task can never commit). */
	runIds: Set<string>;
}

function fail(errorCode: CollabErrorCode, error: string, extra: Partial<CollabResult> = {}): CollabResult {
	return { ok: false, errorCode, error, ...extra };
}

function makeTitle(instruction: string, explicit?: string): string {
	const raw = (explicit ?? instruction ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
	const cleaned = raw.replace(/\s+/g, " ");
	return cleaned.length > 0 ? cleaned.slice(0, 48) : "协作任务";
}

function fingerprint(...parts: unknown[]): string {
	return JSON.stringify(parts);
}

function actorClientId(actor: CollabActor): string | undefined {
	return actor.clientId ? String(actor.clientId) : undefined;
}

export class CollaborationService {
	readonly store: CollabStore;
	readonly awaitService: CollaborationAwaitService;
	private readonly host: CollabRuntimeHost;
	private readonly now: () => number;
	private readonly isEnabled: () => boolean;
	private readonly dataDirPath: string;
	/** conversationId(handle) ↔ active task binding (in-process). */
	private readonly bindings = new Map<string, TaskBinding>();
	private readonly listeners = new Set<CollabUpdateListener>();
	private readonly taskWaiters = new Set<() => void>();
	/** In-process dedupe for concurrent identical createMember requests. */
	private readonly pendingCreates = new Map<string, { fingerprint: string; promise: Promise<CollabResult> }>();

	constructor(opts: CollaborationServiceOptions) {
		this.dataDirPath = opts.dataDir;
		this.store = new CollabStore({ dataDir: opts.dataDir, now: opts.now });
		this.host = opts.host;
		this.now = opts.now ?? (() => Date.now());
		this.isEnabled = opts.isEnabled ?? (() => true);
		this.awaitService = new CollaborationAwaitService(
			this.store,
			(cwd, revision, awaits) => this.emitUpdate({ projectCwd: cwd, baseRevision: revision - 1, revision, awaits }),
			this.now,
		);
	}

	get dataDir(): string {
		return this.dataDirPath;
	}

	onUpdate(fn: CollabUpdateListener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private emitUpdate(ev: Parameters<CollabUpdateListener>[0]): void {
		const normalized = { ...ev, projectCwd: normalizeProjectCwd(ev.projectCwd) };
		for (const fn of Array.from(this.listeners)) {
			try {
				fn(normalized);
			} catch {
				// listener failures never break state transitions
			}
		}
	}

	private pokeWaiters(): void {
		for (const fn of Array.from(this.taskWaiters)) {
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	private ensureEnabled(): CollabResult | null {
		try {
			if (this.isEnabled()) return null;
		} catch {
			// fall through to refusal
		}
		return fail("DISABLED", "会话协作插件已停用");
	}

	private enabledIn(state: ProjectState, sid: string): boolean {
		return (
			!!state.enabledParentIds?.includes(sid) &&
			!this.ensureEnabled() &&
			!state.links.some((l) => l.childSessionId === sid)
		);
	}

	isParentEnabled(cwd: string, sid: string): boolean {
		try {
			return this.enabledIn(this.store.load(cwd), sid);
		} catch {
			return false;
		}
	}

	async setParentEnabled(
		cwd: string,
		sid: string,
		enabled: boolean,
		validate: () => CollabResult | null,
	): Promise<CollabResult> {
		const gated = await this.ensureEnabled();
		if (gated) return gated;
		if (!sid || typeof enabled !== "boolean") return fail("INVALID", "Invalid session switch.");
		try {
			const res = await this.store.mutate(cwd, (draft) => {
				const denied = validate() ?? this.ensureEnabled();
				if (denied) return { changed: false, result: denied };
				if (draft.links.some((l) => l.childSessionId === sid))
					return { changed: false, result: fail("FORBIDDEN", "Members cannot enable collaboration.") };
				if (this.enabledIn(draft, sid) === enabled) return { changed: false, result: { ok: true } };
				if (
					this.host.findOpenBySession(sid)?.busy ||
					draft.awaits?.some((w) => w.parentSessionId === sid && w.status === "resuming")
				)
					return { changed: false, result: fail("BUSY", "Main session is busy.") };
				draft.enabledParentIds = (draft.enabledParentIds ?? []).filter((id) => id !== sid);
				if (enabled) {
					draft.enabledParentIds.push(sid);
					for (const task of draft.tasks) if (task.parentSessionId === sid) task.autoReport = false;
				} else {
					draft.awaits = (draft.awaits ?? []).filter((w) => w.parentSessionId !== sid || w.status !== "waiting");
				}
				return { changed: true, result: { ok: true } };
			});
			if (res.changed)
				this.emitUpdate({
					projectCwd: cwd,
					baseRevision: res.revision - 1,
					revision: res.revision,
					parentEnabled: { parentSessionId: sid, enabled },
					awaits: summarizeAwaits(res.state),
				});
			return { ...res.result, revision: res.revision };
		} catch (err) {
			return this.storeFailure(err);
		}
	}

	private taskSummary(t: StoredTask): CollabTaskSummary {
		let pending: CollabTaskSummary["pending"];
		if (t.status === "running" || t.status === "starting") {
			const b = this.bindingForTask(t.taskId);
			if (b) pending = this.host.pendingState(b.conversationId);
		}
		return summarizeTask(t, pending);
	}

	private bindingForTask(taskId: string): (TaskBinding & { conversationId: string }) | null {
		for (const [conversationId, b] of this.bindings) {
			if (b.taskId === taskId) return { ...b, conversationId };
		}
		return null;
	}

	/** Authorize an actor against a stored task. Returns an error result or null. */
	private authorizeTask(state: ProjectState, task: StoredTask | undefined, actor: CollabActor): CollabResult | null {
		if (!task) return fail("NOT_FOUND", "任务不存在");
		const link = state.links.find((l) => l.linkId === task.linkId);
		if (!link) return fail("NOT_FOUND", "任务所属协作关系已解除");
		if (!selected(actor, link.linkId)) return fail("FORBIDDEN", "任务不属于本轮指定的成员 / Member not selected");
		if (actor.kind === "agent") {
			if (actor.autoWaitId) {
				const wait = state.awaits?.find(
					(w) =>
						w.waitId === actor.autoWaitId && w.parentSessionId === actor.parentSessionId && w.status === "resuming",
				);
				const work = state.works?.find((w) => w.workId === wait?.workId && w.parentSessionId === actor.parentSessionId);
				if (!wait || !(work?.taskIds ?? wait.taskIds).includes(task.taskId))
					return fail("FORBIDDEN", "Task is not part of this automatic work.");
			}
			if (actor.parentSessionId !== link.parentSessionId) {
				return fail("FORBIDDEN", "该任务不属于当前主会话");
			}
			if (task.parentSessionId !== link.parentSessionId) return fail("FORBIDDEN", "该任务不属于当前主会话");
		}
		return null;
	}

	/** Recovery metadata for an explicitly tracked new member whose SDK session
	 *  file has not been written yet. Returns null for ordinary/persisted members. */
	pendingMemberFor(cwd: string, sessionId: string): PendingMemberMeta | null {
		const sid = String(sessionId ?? "").trim();
		if (!sid) return null;
		try {
			const st = this.store.load(cwd);
			const meta = st.pendingMembers?.[sid];
			if (!meta || meta.sessionId !== sid) return null;
			return { ...meta };
		} catch {
			return null;
		}
	}

	/** Until the first SDK flush, picker changes must survive closing or restarting the member. */
	async updatePendingSelection(cwd: string, sessionId: string, model: string, thinkingLevel: string): Promise<void> {
		const res = await this.store.mutate(cwd, (draft) => {
			const meta = draft.pendingMembers?.[sessionId];
			if (!meta || meta.sessionId !== sessionId || (meta.model === model && meta.thinkingLevel === thinkingLevel)) {
				return { changed: false, result: null };
			}
			meta.model = model;
			meta.thinkingLevel = thinkingLevel;
			return { changed: true, result: null };
		});
		if (res.changed) this.emitUpdate({ projectCwd: cwd, baseRevision: res.revision - 1, revision: res.revision });
	}

	/** Called by the runtime once the member's session file actually exists on
	 *  disk; drops the unpersisted-member recovery record. */
	async noteMemberPersisted(cwd: string, sessionId: string): Promise<void> {
		const sid = String(sessionId ?? "").trim();
		if (!sid) return;
		try {
			const before = this.store.load(cwd).revision;
			const res = await this.store.mutate(cwd, (draft) => {
				if (!draft.pendingMembers?.[sid]) return { changed: false, result: null };
				delete draft.pendingMembers[sid];
				return { changed: true, result: null };
			});
			if (res.changed) {
				this.emitUpdate({
					projectCwd: cwd,
					baseRevision: res.revision === before + 1 ? before : res.revision - 1,
					revision: res.revision,
				});
			}
		} catch {
			// best effort — stale metadata is ignored whenever the file exists
		}
	}

	/** Light relation list for one project (used by host projections / guards). */
	linksForProject(cwd: string): CollabLink[] {
		try {
			return summarizeLinks(this.store.load(cwd));
		} catch {
			return [];
		}
	}

	/** Saved personal presets for a member (stable SDK session id), or null.
	 *  Corrupt files return null too; use getMemberPrefsStatus/isMemberPrefsCorrupt
	 *  when deciding whether execution is allowed. */
	getMemberPrefs(
		cwd: string,
		sessionId: string,
	): { agentPreset?: string; permissionPreset?: string; presetLocked?: boolean } | null {
		const result = this.store.readMemberPrefsResult(cwd);
		if (!result.ok) return null;
		const raw = result.prefs[sessionId];
		if (!raw) return null;
		return {
			...(raw.agentPreset ? { agentPreset: raw.agentPreset } : {}),
			...(raw.permissionPreset ? { permissionPreset: raw.permissionPreset } : {}),
			...(raw.presetLocked ? { presetLocked: true } : {}),
		};
	}

	/** Whether the project's member prefs file is corrupt (cannot be trusted). */
	isMemberPrefsFileCorrupt(cwd: string): boolean {
		try {
			return !this.store.readMemberPrefsResult(cwd).ok;
		} catch {
			return true;
		}
	}

	/** True when this session is a tracked member AND its personal prefs cannot
	 *  be read (file corrupt): callers must fail closed instead of using wider defaults. */
	isMemberPrefsCorrupt(cwd: string, sessionId: string): boolean {
		if (!this.isMemberPrefsFileCorrupt(cwd)) return false;
		try {
			const st = this.store.load(cwd);
			const tracked =
				st.links.some((l) => l.childSessionId === sessionId) ||
				st.formerMembers.includes(sessionId) ||
				st.tasks.some((t) => t.targetSessionId === sessionId);
			return tracked || false;
		} catch {
			// State itself is unreadable: we cannot prove the session is NOT a member.
			return true;
		}
	}

	/** Persist a member's personal presets (explicit user changes / missing init).
	 *  Returns false when the prefs file is corrupt/unwritable (caller may refuse). */
	rememberMemberPrefs(
		cwd: string,
		sessionId: string,
		prefs: { agentPreset?: string; permissionPreset?: string; presetLocked?: boolean },
		opts: { lockOnly?: boolean } = {},
	): boolean {
		try {
			const result = this.store.readMemberPrefsResult(cwd);
			if (!result.ok) return false;
			const map = result.prefs;
			const prev = map[sessionId];
			const next =
				opts.lockOnly && prev
					? {
							...prev,
							...(prefs.presetLocked ? { presetLocked: true } : {}),
							updatedAt: this.now(),
						}
					: {
							...(prefs.agentPreset ? { agentPreset: prefs.agentPreset } : {}),
							...(prefs.permissionPreset ? { permissionPreset: prefs.permissionPreset } : {}),
							...(prefs.presetLocked ? { presetLocked: true } : {}),
							updatedAt: this.now(),
						};
			if (
				prev &&
				prev.agentPreset === next.agentPreset &&
				prev.permissionPreset === next.permissionPreset &&
				!!prev.presetLocked === !!next.presetLocked
			) {
				return true;
			}
			map[sessionId] = next;
			return this.store.writeMemberPrefs(cwd, map);
		} catch {
			return false;
		}
	}

	/** True when a personal preset snapshot already exists for this session
	 *  (a corrupt file counts as present so callers don't treat it as missing). */
	hasMemberPrefs(cwd: string, sessionId: string): boolean {
		try {
			const result = this.store.readMemberPrefsResult(cwd);
			if (!result.ok) return true;
			return !!result.prefs[sessionId];
		} catch {
			return true;
		}
	}

	/** True when the session is/was a collaboration member in this project. */
	isTrackedMember(cwd: string, sessionId: string): boolean {
		try {
			const st = this.store.load(cwd);
			return (
				st.links.some((l) => l.childSessionId === sessionId) ||
				st.formerMembers.includes(sessionId) ||
				st.tasks.some((t) => t.targetSessionId === sessionId)
			);
		} catch {
			return false;
		}
	}

	/** Session ids that were ever collaboration members in this project. */
	formerMembersForProject(cwd: string): string[] {
		try {
			return [...this.store.load(cwd).formerMembers];
		} catch {
			return [];
		}
	}

	async registerAwait(input: {
		cwd: string;
		parentSessionId: string;
		taskIds: string[];
		objective: string;
		handoff?: CollabHandoff;
		workId?: string;
		action?: "register" | "update" | "cancel";
		waitId?: string;
		actor: CollabActor;
	}) {
		const denied = await this.ensureEnabled();
		if (denied) return denied;
		if (input.actor.kind !== "agent" || input.actor.parentSessionId !== input.parentSessionId)
			return fail("FORBIDDEN", "Only the owning agent may register a wait.");
		try {
			if (input.actor.autoWaitId) return fail("FORBIDDEN", "Automatic run cannot edit waits.");
			const actor = input.actor;
			const authorizedWait = (wait: import("./store.js").StoredCollabAwait) =>
				wait.taskIds.every((id) => {
					const st = this.store.load(input.cwd);
					return !this.authorizeTask(
						st,
						st.tasks.find((t) => t.taskId === id),
						actor,
					);
				});
			if (input.action === "update")
				return await this.awaitService.update(
					input.cwd,
					input.parentSessionId,
					input.waitId ?? "",
					input.objective,
					input.handoff,
					authorizedWait,
					input.actor.selectedLinks,
				);
			if (input.action === "cancel")
				return await this.awaitService.cancel(input.cwd, input.parentSessionId, input.waitId ?? "", authorizedWait);
			if (input.action !== undefined && input.action !== "register") return fail("INVALID", "Invalid await action.");
			return await this.awaitService.register(
				input.cwd,
				input.parentSessionId,
				input.taskIds,
				input.objective,
				(state, task) =>
					this.enabledIn(state, input.parentSessionId)
						? this.authorizeTask(state, task, input.actor)
						: fail("DISABLED", "Session collaboration is off."),
				{ handoff: input.handoff, selectedLinks: input.actor.selectedLinks, workId: input.workId },
			);
		} catch (error) {
			return this.storeFailure(error);
		}
	}

	works(cwd: string, parentId: string, offset = 0, workId?: string, actor?: CollabActor): CollabResult {
		const st = this.store.load(cwd);
		const rows = listWorks(st, parentId).filter(
			(w) =>
				!actor ||
				w.taskIds.every(
					(id) =>
						!this.authorizeTask(
							st,
							st.tasks.find((t) => t.taskId === id),
							actor,
						),
				),
		);
		const waits = st.awaits ?? [];
		const taskMap = new Map(st.tasks.map((t) => [t.taskId, t]));
		const rank = (w: CollabWork) => {
			if (
				w.taskIds.some((id) => {
					const t = taskMap.get(id);
					return (
						t && (t.status === "failed" || t.status === "interrupted" || !!t.attention || !!this.taskSummary(t).pending)
					);
				})
			)
				return 0;
			if (
				w.taskIds.some((id) => {
					const t = taskMap.get(id);
					return t?.status === "starting" || t?.status === "running";
				}) ||
				waits.some(
					(x) =>
						x.parentSessionId === parentId &&
						x.status !== "interrupted" &&
						(x.workId === w.workId || x.taskIds.some((id) => w.taskIds.includes(id))),
				)
			)
				return 1;
			return 2;
		};
		const ranks = new Map(rows.map((w) => [w.workId, rank(w)]));
		rows.sort((a, b) => ranks.get(a.workId)! - ranks.get(b.workId)! || b.updatedAt - a.updatedAt);
		const summary = (w: CollabWork): CollabWorkSummary => ({
			...w,
			wait: summarizeAwaits(st).find(
				(a) =>
					a.parentSessionId === parentId && (a.workId === w.workId || a.taskIds.some((id) => w.taskIds.includes(id))),
			),
			...(workId
				? {
						tasks: w.taskIds.flatMap((id) => {
							const task = taskMap.get(id);
							return task ? [this.taskSummary(task)] : [];
						}),
					}
				: {}),
		});
		if (workId) {
			const w = rows.find((w) => w.workId === workId);
			return w ? { ok: true, works: [summary(w)], revision: st.revision } : fail("NOT_FOUND", "Work not found.");
		}
		const n = Number.isInteger(offset) ? Math.max(0, offset) : 0;
		return {
			ok: true,
			works: rows.slice(n, n + 20).map(summary),
			revision: st.revision,
			...(rows.length > n + 20 ? { nextOffset: n + 20 } : {}),
		};
	}

	private workBinding(
		draft: ProjectState,
		task: StoredTask,
		input: TaskWorkInput & { actor: CollabActor },
	): Pick<CollabResult, "waitId" | "workId"> {
		const auto = input.actor.kind === "agent" ? input.actor.autoWaitId : undefined;
		if (auto) {
			if (input.followUp || input.workId) throw new CollabError("FORBIDDEN", "Automatic run cannot change its scope.");
			return { workId: claimNextTask(draft, task.parentSessionId, auto, task, this.now()) };
		}
		if (input.workId) appendTaskToWork(draft, task, input.workId, this.now());
		const workId = input.workId ?? task.taskId;
		if (!input.followUp) return { workId };
		const wait = makeWait(
			draft,
			task.parentSessionId,
			[task.taskId],
			input.followUp,
			this.now(),
			input.actor.kind === "agent" ? input.actor.selectedLinks : undefined,
			workId,
		);
		return { workId, waitId: wait.waitId };
	}

	private taskWorkResult(state: ProjectState, taskId: string): Pick<CollabResult, "waitId" | "workId"> {
		const task = state.tasks.find((t) => t.taskId === taskId);
		const workId = state.works?.find((w) => w.taskIds.includes(taskId))?.workId ?? taskId;
		const waitId = state.awaits?.find(
			(w) => w.taskIds.includes(taskId) && w.parentSessionId === task?.parentSessionId,
		)?.waitId;
		return { workId, ...(waitId ? { waitId } : {}) };
	}

	/** Serialize a project state into the wire snapshot. */
	snapshot(cwd: string): {
		projectCwd: string;
		revision: number;
		links: CollabLink[];
		tasks: CollabTaskSummary[];
		awaits?: CollabAwait[];
		enabledParentIds: string[];
	} {
		const st = this.store.load(cwd);
		const linkIds = new Set(st.links.map((l) => l.linkId));
		return {
			projectCwd: normalizeProjectCwd(st.cwd),
			revision: st.revision,
			links: summarizeLinks(st),
			tasks: st.tasks.filter((t) => linkIds.has(t.linkId)).map((t) => this.taskSummary(t)),
			awaits: summarizeAwaits(st),
			enabledParentIds: st.enabledParentIds ?? [],
		};
	}

	// -----------------------------------------------------------------------
	// Relations
	// -----------------------------------------------------------------------

	async attach(input: {
		cwd: string;
		parentSessionId: string;
		childSessionId: string;
		expectedRevision?: number;
		actor: CollabActor;
	}): Promise<CollabResult> {
		const gated = await this.ensureEnabled();
		if (gated) return gated;
		if (input.actor.kind !== "user") return fail("FORBIDDEN", "只有用户可以关联已有会话");
		const parentId = String(input.parentSessionId ?? "").trim();
		const childId = String(input.childSessionId ?? "").trim();
		if (!parentId || !childId) return fail("INVALID", "缺少会话 ID");
		if (parentId === childId) return fail("RELATION_CONFLICT", "不能把会话关联到自己");
		if (this.isMemberPrefsFileCorrupt(input.cwd)) {
			return fail("STORAGE_ERROR", "成员个人设置文件（member-prefs.json）损坏，已保留原文件；请修复后再关联");
		}

		let sessions: Array<{ sessionId: string; path: string; cwd: string; title: string; modified: number }>;
		try {
			sessions = await this.host.listProjectSessions(input.cwd, { fresh: true });
		} catch (err) {
			return fail("STORAGE_ERROR", `读取会话失败：${(err as Error).message}`);
		}
		const has = (id: string) => sessions.some((s) => s.sessionId === id);
		if (!has(parentId) || !has(childId)) return fail("NOT_FOUND", "会话不存在或不属于当前项目");

		const openChild = this.host.findOpenBySession(childId);
		if (openChild?.busy) return fail("BUSY", "该会话正在运行个人对话，暂不能接管为成员");

		try {
			const { state, result, revision } = await this.store.mutate(input.cwd, (draft) => {
				if (!this.enabledIn(draft, parentId))
					return { changed: false, result: fail("DISABLED", "Session collaboration is off.") };
				if (input.expectedRevision !== undefined && input.expectedRevision !== draft.revision) {
					return {
						changed: false,
						result: fail("RELATION_CONFLICT", "协作关系已被其他操作修改，请刷新后重试", {
							revision: draft.revision,
						}),
					};
				}
				const links = draft.links;
				if (links.some((l) => l.childSessionId === childId)) {
					return {
						changed: false,
						result: fail("RELATION_CONFLICT", "该会话已有主会话", { revision: draft.revision }),
					};
				}
				if (links.some((l) => l.childSessionId === parentId)) {
					return {
						changed: false,
						result: fail("RELATION_CONFLICT", "成员不能再作为主会话管理其他成员", { revision: draft.revision }),
					};
				}
				if (draft.enabledParentIds?.includes(childId) || links.some((l) => l.parentSessionId === childId)) {
					return {
						changed: false,
						result: fail("RELATION_CONFLICT", "有下属成员的主会话不能作为成员", { revision: draft.revision }),
					};
				}
				const link: CollabLink = {
					linkId: randomUUID(),
					parentSessionId: parentId,
					childSessionId: childId,
					createdAt: this.now(),
				};
				draft.links.push(link);
				return {
					changed: true,
					result: { ok: true, link, linkId: link.linkId, revision: draft.revision + 1 } as CollabResult,
				};
			});
			if (!result.ok) return { ...result, revision };
			this.emitUpdate({
				projectCwd: state.cwd,
				baseRevision: revision - 1,
				revision,
				link: result.link,
			});
			// Remember the member's personal presets at relation time only when no
			// snapshot exists yet (covers a preset chosen before becoming a member
			// without ever overwriting a newer saved value).
			try {
				if (!this.hasMemberPrefs(input.cwd, childId)) {
					const personal = this.host.readPersonalPolicy?.(childId);
					if (personal) this.rememberMemberPrefs(input.cwd, childId, personal);
				}
			} catch {
				// best effort
			}
			return { ...result, revision };
		} catch (err) {
			return this.storeFailure(err);
		}
	}

	async detach(input: {
		cwd: string;
		linkId: string;
		expectedRevision?: number;
		actor: CollabActor;
	}): Promise<CollabResult> {
		// Detach stays available while the plugin is disabled (user must be able
		// to dissolve existing relations).
		if (input.actor.kind !== "user") return fail("FORBIDDEN", "只有用户可以解除归属");
		const linkId = String(input.linkId ?? "").trim();
		if (!linkId) return fail("INVALID", "缺少协作关系 ID");
		try {
			const { state, result, revision } = await this.store.mutate(input.cwd, (draft) => {
				if (input.expectedRevision !== undefined && input.expectedRevision !== draft.revision) {
					return {
						changed: false,
						result: fail("RELATION_CONFLICT", "协作关系已被其他操作修改，请刷新后重试", {
							revision: draft.revision,
						}),
					};
				}
				const idx = draft.links.findIndex((l) => l.linkId === linkId);
				if (idx < 0)
					return { changed: false, result: fail("NOT_FOUND", "协作关系不存在", { revision: draft.revision }) };
				const active = draft.tasks.find(
					(t) => t.linkId === linkId && (t.status === "starting" || t.status === "running"),
				);
				if (active) {
					return {
						changed: false,
						result: fail("BUSY", "成员仍有未结束的任务，请先停止或等待完成", { revision: draft.revision }),
					};
				}
				const removed = draft.links[idx];
				draft.links.splice(idx, 1);
				dropRelatedAwaits(draft, new Set(draft.tasks.filter((t) => t.linkId === linkId).map((t) => t.taskId)));
				if (removed && !draft.formerMembers.includes(removed.childSessionId)) {
					draft.formerMembers.push(removed.childSessionId);
				}
				if (removed && draft.pendingMembers?.[removed.childSessionId]) {
					delete draft.pendingMembers[removed.childSessionId];
				}
				return { changed: true, result: { ok: true, revision: draft.revision + 1 } as CollabResult };
			});
			if (!result.ok) return { ...result, revision };
			this.emitUpdate({
				projectCwd: state.cwd,
				baseRevision: revision - 1,
				revision,
				removedLinkId: linkId,
				awaits: summarizeAwaits(state),
			});
			return { ...result, revision };
		} catch (err) {
			return this.storeFailure(err);
		}
	}

	// -----------------------------------------------------------------------
	// Tasks
	// -----------------------------------------------------------------------

	private resolvePolicy(actor: CollabActor, parentSessionId: string): CollabDispatchPolicy | CollabResult {
		if (actor.kind !== "agent") return {};
		if (!this.host.resolveDispatchPolicy) return {};
		const p = this.host.resolveDispatchPolicy(parentSessionId, actorClientId(actor));
		if (!p) return fail("FORBIDDEN", "无法确定发起者权限，已拒绝派发");
		return p;
	}

	async dispatch(
		input: TaskWorkInput & {
			cwd: string;
			parentSessionId: string;
			childSessionId: string;
			linkId?: string;
			instruction: string;
			title?: string;
			/** idempotency scope key (UI requestId or host-built run+toolCall key). */
			requestKey: string;
			actor: CollabActor;
		},
	): Promise<CollabResult> {
		const gated = await this.ensureEnabled();
		if (gated) return gated;
		if (input.followUp)
			try {
				validateFollowUp(input.followUp);
			} catch (error) {
				return this.storeFailure(error);
			}
		const instruction = issueInstruction(String(input.instruction ?? "").trim(), input.issueOnly);
		if (!instruction) return fail("INVALID", "任务内容为空");
		const parentId = String(input.parentSessionId ?? "").trim();
		const childId = String(input.childSessionId ?? "").trim();
		if (!parentId || !childId) return fail("INVALID", "缺少会话 ID");
		if (input.actor.kind === "agent" && input.actor.parentSessionId !== parentId) {
			return fail("FORBIDDEN", "只能向自己的直属成员派发任务");
		}
		const reqKey = `${parentId}:${String(input.requestKey ?? "").trim() || randomUUID()}`;
		const fp = fingerprint({
			parentId,
			childId,
			instruction,
			linkId: input.linkId,
			followUp: input.followUp,
			workId: input.workId,
			issueOnly: input.issueOnly,
		});
		const policyResolved = this.resolvePolicy(input.actor, parentId);
		if ((policyResolved as CollabResult).ok === false) return policyResolved as CollabResult;
		const policy = policyResolved as CollabDispatchPolicy;
		const autoId = input.actor.kind === "agent" ? input.actor.autoWaitId : undefined;
		const autoWait = autoId
			? this.store
					.load(input.cwd)
					.awaits?.find((w) => w.waitId === autoId && w.parentSessionId === parentId && w.status === "resuming")
			: undefined;
		if (
			autoId &&
			(!autoWait || (autoWait.used ?? 0) >= followupLimit(autoWait.handoff) || input.followUp || input.workId)
		)
			return fail("FORBIDDEN", "Automatic follow-up not authorized.");
		if (autoWait?.handoff === "readOnly") {
			policy.permissionPreset = "read-only";
			policy.agentPreset = "reader";
		}
		let createdTaskId: string | null = null;
		const candidateTaskId = randomUUID();
		let wroteClaim = false;
		try {
			const first = await this.store.mutate(input.cwd, (draft) => {
				if (!this.enabledIn(draft, parentId))
					return { changed: false, result: fail("DISABLED", "Session collaboration is off.") };
				const link = draft.links.find((l) => l.parentSessionId === parentId && l.childSessionId === childId);
				if (!link) {
					return { changed: false, result: fail("FORBIDDEN", "目标不是该主会话的直属成员") };
				}
				if (!selected(input.actor, link.linkId) || (input.linkId !== undefined && input.linkId !== link.linkId)) {
					return { changed: false, result: fail("RELATION_CONFLICT", "成员归属已变更，请重新选择成员") };
				}
				const req = draft.requests[reqKey];
				if (req) {
					if (req.fingerprint !== fp) {
						return { changed: false, result: fail("INVALID", "相同请求键携带了不同参数") };
					}
					const t = req.taskId ? draft.tasks.find((x) => x.taskId === req.taskId) : undefined;
					if (t && t.linkId !== link.linkId)
						return { changed: false, result: fail("RELATION_CONFLICT", "原任务所属关系已解除") };
					if (t) {
						return {
							changed: false,
							result: {
								ok: true,
								task: this.taskSummary(t),
								taskId: t.taskId,
								revision: draft.revision,
								...this.taskWorkResult(draft, t.taskId),
							},
						};
					}
					return { changed: false, result: fail("BUSY", "相同请求正在处理中") };
				}
				if (autoId && !draft.awaits?.some((w) => w.waitId === autoId && w.status === "resuming" && !w.nextTaskId))
					return { changed: false, result: fail("FORBIDDEN", "Automatic run already dispatched or ended.") };
				const activeTask = draft.tasks.find(
					(t) => (t.status === "starting" || t.status === "running") && t.targetSessionId === childId,
				);
				if (activeTask) {
					return { changed: false, result: fail("BUSY", "该成员已有进行中的协作任务") };
				}
				const activeCount = draft.tasks.filter((t) => t.status === "starting" || t.status === "running").length;
				if (activeCount >= MAX_PARALLEL_TASKS_PER_PROJECT) {
					return { changed: false, result: fail("LIMIT_REACHED", "本项目并行协作任务已达上限") };
				}
				const openInfo = this.host.findOpenBySession(childId);
				if (openInfo?.busy) {
					return { changed: false, result: fail("BUSY", "成员会话正在运行中") };
				}
				// Atomically reserve single-writer ownership across ALL windows/clients
				// before persisting the task intent.
				const claim = this.host.claimMemberWrite?.(childId, candidateTaskId, actorClientId(input.actor));
				if (claim && !claim.ok) {
					return {
						changed: false,
						result: fail(claim.errorCode ?? "BUSY", claim.error ?? "该成员正在被其他窗口或任务使用"),
					};
				}
				wroteClaim = !!claim?.ok;
				const task: StoredTask = {
					taskId: candidateTaskId,
					linkId: link.linkId,
					parentSessionId: parentId,
					targetSessionId: childId,
					requestKey: reqKey,
					title: makeTitle(instruction, input.title),
					instruction,
					status: "starting",
					autoReport: true,
					...(input.issueOnly ? { issueOnly: true } : {}),
					runIds: [],
					createdAt: this.now(),
					updatedAt: this.now(),
				};
				draft.tasks.push(task);
				const work = this.workBinding(draft, task, input);
				draft.requests[reqKey] = { fingerprint: fp, taskId: task.taskId, at: this.now() };
				createdTaskId = task.taskId;
				return { changed: true, result: { ok: true, task: this.taskSummary(task), taskId: task.taskId, ...work } };
			});
			if (!first.result.ok) return first.result;
			if (!createdTaskId) {
				return { ...first.result, revision: first.revision };
			}
			const taskId = createdTaskId;
			const task = first.result.task!;
			this.emitUpdate({
				projectCwd: input.cwd,
				baseRevision: first.revision - 1,
				revision: first.revision,
				task,
				...(input.followUp || autoId ? { awaits: summarizeAwaits(first.state) } : {}),
			});
			return {
				...(await this.startTask(input.cwd, childId, taskId, instruction, {
					preferClientId: actorClientId(input.actor),
					policy,
					taskId,
				})),
				...this.taskWorkResult(this.store.load(input.cwd), taskId),
			};
		} catch (err) {
			if (wroteClaim) this.host.releaseMemberWrite?.(input.childSessionId, candidateTaskId);
			return this.storeFailure(err);
		}
	}

	/** Shared tail: open runtime → atomic running transition → deliver task → bind events. */
	private async startTask(
		cwd: string,
		sessionId: string,
		taskId: string,
		instruction: string,
		opts: { preferClientId?: string; policy?: CollabDispatchPolicy; taskId?: string } = {},
	): Promise<CollabResult> {
		let opened: { conversationId: string; sessionId: string };
		try {
			opened = await this.host.openMember(cwd, sessionId, {
				...(opts.preferClientId ? { preferClientId: opts.preferClientId } : {}),
				...(opts.policy ? { policy: opts.policy } : {}),
				...(opts.taskId ? { taskId: opts.taskId } : {}),
			});
		} catch (err) {
			this.host.releaseMemberWrite?.(sessionId, taskId);
			const code = (err as { code?: CollabErrorCode }).code ?? "STORAGE_ERROR";
			const message = (err as Error).message;
			const current = this.store.load(cwd).tasks.find((t) => t.taskId === taskId);
			if (current && current.status !== "starting" && current.status !== "running") {
				// Already terminal (e.g. stopped while opening): never overwrite it.
				return {
					ok: current.status === "stopped",
					...(current.status === "stopped" ? {} : { errorCode: code, error: message }),
					taskId,
					status: current.status,
					task: this.taskSummary(current),
					revision: this.store.load(cwd).revision,
				};
			}
			const failed = await this.finishTask(cwd, taskId, {
				status: "failed",
				errorCode: code,
			});
			return fail(code, message, { taskId, task: failed?.task, revision: failed?.revision });
		}

		// Task stays `starting` until the runtime confirms a real run_start for
		// THIS delivery. Check atomically that nobody requested stop while the
		// member was opening; never transition to running here.
		let go = false;
		let transitionRevision = this.store.load(cwd).revision;
		let stoppedTask: StoredTask | undefined;
		try {
			const before = this.store.load(cwd).revision;
			const second = await this.store.mutate<{ go: boolean; task?: CollabTaskSummary }>(cwd, (draft) => {
				const t = draft.tasks.find((x) => x.taskId === taskId);
				if (!t || t.status !== "starting") {
					return { changed: false, result: { go: false, task: t ? this.taskSummary(t) : undefined } };
				}
				if (t.stopRequestedAt) {
					t.status = "stopped";
					t.errorCode = "USER_STOPPED";
					t.endedAt = this.now();
					t.updatedAt = this.now();
					return { changed: true, result: { go: false, task: this.taskSummary(t) } };
				}
				return { changed: false, result: { go: true, task: this.taskSummary(t) } };
			});
			if (second.changed) {
				this.emitUpdate({
					projectCwd: cwd,
					baseRevision: second.revision === before + 1 ? before : second.revision - 1,
					revision: second.revision,
					...(second.result.task ? { task: second.result.task } : {}),
				});
			}
			transitionRevision = second.revision;
			go = second.result.go;
			const cur = this.store.load(cwd).tasks.find((x) => x.taskId === taskId);
			if (!go || !cur || cur.status !== "starting" || cur.stopRequestedAt) {
				stoppedTask = cur;
			}
		} catch (err) {
			// Storage failed after opening/applying policy: release both the write
			// claim and the member runtime (restoring its personal policy).
			this.host.releaseMemberWrite?.(sessionId, taskId);
			try {
				this.host.releaseIdle(opened.conversationId);
			} catch {
				// best effort
			}
			return this.storeFailure(err);
		}

		if (stoppedTask !== undefined || !go) {
			// Stop-before-start / already terminal: release the opened member and
			// never deliver the task text.
			this.host.releaseMemberWrite?.(sessionId, taskId);
			try {
				this.host.releaseIdle(opened.conversationId);
			} catch {
				// best effort
			}
			const cur = stoppedTask ?? this.store.load(cwd).tasks.find((t) => t.taskId === taskId);
			const status = cur?.status ?? "stopped";
			return {
				ok: status === "stopped" || status === "succeeded",
				taskId,
				status,
				...(cur ? { task: this.taskSummary(cur) } : {}),
				revision: transitionRevision,
				childSessionId: sessionId,
				parentSessionId: cur?.parentSessionId,
			};
		}

		this.bindings.set(opened.conversationId, {
			taskId,
			sessionId,
			cwd,
			linkedAt: this.now(),
			runIds: new Set(),
		});
		try {
			// Must resolve quickly after the message is accepted — the run itself
			// reports start/completion via runtime events.
			await this.host.dispatchTask(opened.conversationId, instruction, taskId);
		} catch (err) {
			this.bindings.delete(opened.conversationId);
			const failed = await this.finishTask(cwd, taskId, {
				status: "failed",
				errorCode: "STORAGE_ERROR",
				errorMessage: (err as Error).message,
			});
			try {
				this.host.releaseIdle(opened.conversationId);
			} catch {
				// best effort (restores member policy on failure)
			}
			return fail("STORAGE_ERROR", `任务投递失败：${(err as Error).message}`, {
				taskId,
				task: failed?.task,
				revision: failed?.revision,
			});
		}
		this.pokeWaiters();
		const st = this.store.load(cwd);
		const t = st.tasks.find((x) => x.taskId === taskId);
		return {
			ok: true,
			taskId,
			task: t ? this.taskSummary(t) : undefined,
			revision: st.revision,
			childSessionId: sessionId,
			parentSessionId: t?.parentSessionId,
			status: t?.status,
		};
	}

	async createMember(input: CreateMemberInput): Promise<CollabResult> {
		if (input.followUp)
			try {
				validateFollowUp(input.followUp);
			} catch (error) {
				return this.storeFailure(error);
			}
		if (input.actor.kind === "agent" && input.actor.selectedLinks)
			return fail("FORBIDDEN", "本轮仅能操作指定成员 / Selected members only");
		const gated = await this.ensureEnabled();
		if (gated) return gated;
		if (input.model !== undefined && (typeof input.model !== "string" || !/^[^/\s]+\/\S+$/.test(input.model))) {
			return fail("INVALID", "请用 provider/id 指定成员模型");
		}
		if (input.thinkingLevel !== undefined && !(THINKING_LEVELS as readonly string[]).includes(input.thinkingLevel)) {
			return fail("INVALID", "成员思考强度无效");
		}
		const scopeKey = `${input.parentSessionId}\u0000${String(input.requestKey ?? "")}`;
		// JSON omits absent overrides, preserving request fingerprints from older clients.
		const params = {
			parentSessionId: input.parentSessionId,
			name: String(input.name ?? "").trim(),
			instruction: String(input.instruction ?? "").trim(),
			title: input.title ?? null,
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			followUp: input.followUp,
			workId: input.workId,
			issueOnly: input.issueOnly,
		};
		const fp = fingerprint({
			...params,
			actor: input.actor.kind === "agent" ? input.actor.parentSessionId : "user",
		});
		const inflight = this.pendingCreates.get(scopeKey);
		if (inflight) {
			if (inflight.fingerprint !== fp) return fail("INVALID", "相同请求键携带了不同参数");
			return await inflight.promise;
		}
		const run = this.createMemberInner(input, fingerprint(params)).finally(() => {
			this.pendingCreates.delete(scopeKey);
		});
		this.pendingCreates.set(scopeKey, { fingerprint: fp, promise: run });
		return await run;
	}

	private async createMemberInner(input: CreateMemberInput, createFp: string): Promise<CollabResult> {
		if (input.followUp)
			try {
				validateFollowUp(input.followUp);
			} catch (error) {
				return this.storeFailure(error);
			}
		const instruction = issueInstruction(String(input.instruction ?? "").trim(), input.issueOnly);
		const name = String(input.name ?? "").trim();
		if (!instruction) return fail("INVALID", "任务内容为空");
		if (input.actor.kind === "agent" && input.actor.parentSessionId !== input.parentSessionId) {
			return fail("FORBIDDEN", "只能在自己的主会话下创建成员");
		}
		if (this.isMemberPrefsFileCorrupt(input.cwd)) {
			return fail("STORAGE_ERROR", "成员个人设置文件（member-prefs.json）损坏，已保留原文件；请修复后再创建成员");
		}
		const reqKey = `create:${input.parentSessionId}:${String(input.requestKey ?? "").trim() || randomUUID()}`;
		const policyResolved = this.resolvePolicy(input.actor, input.parentSessionId);
		if ((policyResolved as CollabResult).ok === false) return policyResolved as CollabResult;
		const policy = policyResolved as CollabDispatchPolicy;
		const autoId = input.actor.kind === "agent" ? input.actor.autoWaitId : undefined;
		const autoWait = autoId
			? this.store
					.load(input.cwd)
					.awaits?.find(
						(w) => w.waitId === autoId && w.parentSessionId === input.parentSessionId && w.status === "resuming",
					)
			: undefined;
		if (
			autoId &&
			(!autoWait ||
				autoWait.selectedLinks ||
				(autoWait.used ?? 0) >= followupLimit(autoWait.handoff) ||
				input.followUp ||
				input.workId)
		)
			return fail("FORBIDDEN", "Automatic follow-up not authorized.");
		if (autoWait?.handoff === "readOnly") {
			policy.permissionPreset = "read-only";
			policy.agentPreset = "reader";
		}
		const clientId = actorClientId(input.actor);

		let sessions: Array<{ sessionId: string; path: string; cwd: string; title: string; modified: number }>;
		try {
			sessions = await this.host.listProjectSessions(input.cwd, { fresh: true });
		} catch (err) {
			return fail("STORAGE_ERROR", `读取会话失败：${(err as Error).message}`);
		}
		if (!sessions.some((s) => s.sessionId === input.parentSessionId)) {
			return fail("NOT_FOUND", "主会话不存在或不属于当前项目");
		}

		// Reserve the request BEFORE creating anything (idempotency + concurrency).
		let replay: CollabResult | null = null;
		let revisionBefore = this.store.load(input.cwd).revision;
		try {
			const pre = await this.store.mutate(input.cwd, (draft) => {
				if (!this.enabledIn(draft, input.parentSessionId))
					return { changed: false, result: fail("DISABLED", "Session collaboration is off.") };
				const rec = draft.requests[reqKey];
				if (rec) {
					if (rec.fingerprint !== createFp) {
						return { changed: false, result: fail("INVALID", "相同请求键携带了不同参数") };
					}
					if (rec.taskId) {
						const t = draft.tasks.find((x) => x.taskId === rec.taskId);
						const link = t ? draft.links.find((l) => l.linkId === t.linkId) : undefined;
						if (t && link) {
							return {
								changed: false,
								result: {
									ok: true,
									taskId: t.taskId,
									task: this.taskSummary(t),
									childSessionId: t.targetSessionId,
									parentSessionId: t.parentSessionId,
									status: t.status,
									link,
									linkId: link.linkId,
									revision: draft.revision,
									...this.taskWorkResult(draft, t.taskId),
								} as CollabResult,
							};
						}
					}
					// Pending reservation without task (e.g. crashed mid-create):
					// never create/dispatch again automatically.
					return { changed: false, result: fail("BUSY", "相同创建请求尚未完成，已拒绝重复创建") };
				}
				if (draft.links.some((l) => l.childSessionId === input.parentSessionId)) {
					return { changed: false, result: fail("RELATION_CONFLICT", "成员不能再创建下级成员") };
				}
				if (autoId && !draft.awaits?.some((w) => w.waitId === autoId && w.status === "resuming" && !w.nextTaskId))
					return { changed: false, result: fail("FORBIDDEN", "Automatic run already dispatched or ended.") };
				draft.requests[reqKey] = { fingerprint: createFp, at: this.now() };
				return { changed: true, result: { ok: true, reserved: true } as CollabResult };
			});
			if (!pre.result.ok) return pre.result;
			if (pre.result.taskId) {
				replay = { ...pre.result, revision: pre.revision };
				return replay;
			}
			if (pre.changed) {
				this.emitUpdate({
					projectCwd: input.cwd,
					baseRevision: pre.revision - 1,
					revision: pre.revision,
				});
			}
			revisionBefore = pre.revision;
		} catch (err) {
			return this.storeFailure(err);
		}
		void revisionBefore;

		let created: {
			conversationId: string;
			sessionId: string;
			path?: string;
			title?: string;
			sessionFile?: string;
			model?: string;
			thinkingLevel?: string;
		};
		try {
			created = await this.host.createMember(input.cwd, {
				...(name ? { name } : {}),
				followSessionId: input.parentSessionId,
				model: input.model,
				thinkingLevel: input.thinkingLevel,
				...(clientId ? { preferClientId: clientId } : {}),
				...(policy ? { policy } : {}),
			});
		} catch (err) {
			const code = (err as { code?: CollabErrorCode }).code ?? "STORAGE_ERROR";
			// Creation failed before any session/task existed: release the reservation.
			await this.releaseCreateReservation(input.cwd, reqKey);
			return fail(code, (err as Error).message);
		}
		const childId = created.sessionId;

		// Atomically create the relation + starting task and finalize the reservation.
		let link: CollabLink | undefined;
		let startedTaskId: string | undefined;
		const createTaskId = randomUUID();
		let createClaimed = false;
		try {
			const attachDispatch = await this.store.mutate(input.cwd, (draft) => {
				if (!this.enabledIn(draft, input.parentSessionId))
					return { changed: false, result: fail("DISABLED", "Session collaboration is off.") };
				const rec = draft.requests[reqKey];
				if (!rec || rec.fingerprint !== createFp) {
					return { changed: false, result: fail("STORAGE_ERROR", "创建请求占位丢失") };
				}
				if (rec.taskId) {
					const t = draft.tasks.find((x) => x.taskId === rec.taskId);
					const l = t ? draft.links.find((x) => x.linkId === t.linkId) : undefined;
					if (t && l) {
						return {
							changed: false,
							result: {
								ok: true,
								taskId: t.taskId,
								task: this.taskSummary(t),
								link: l,
								linkId: l.linkId,
							} as CollabResult,
						};
					}
				}
				if (draft.links.some((l) => l.childSessionId === childId)) {
					return { changed: false, result: fail("RELATION_CONFLICT", "该会话已有主会话") };
				}
				if (draft.links.some((l) => l.childSessionId === input.parentSessionId)) {
					return { changed: false, result: fail("RELATION_CONFLICT", "成员不能再挂成员") };
				}
				if (draft.links.some((l) => l.parentSessionId === childId)) {
					return { changed: false, result: fail("RELATION_CONFLICT", "有下属的主会话不能作为成员") };
				}
				const activeCount = draft.tasks.filter((t) => t.status === "starting" || t.status === "running").length;
				if (activeCount >= MAX_PARALLEL_TASKS_PER_PROJECT) {
					return { changed: false, result: fail("LIMIT_REACHED", "本项目并行协作任务已达上限") };
				}
				const claim = this.host.claimMemberWrite?.(childId, createTaskId, clientId);
				if (claim && !claim.ok) {
					return {
						changed: false,
						result: fail(claim.errorCode ?? "BUSY", claim.error ?? "该成员正在被其他窗口或任务使用"),
					};
				}
				createClaimed = !!claim?.ok;
				const newLink: CollabLink = {
					linkId: randomUUID(),
					parentSessionId: input.parentSessionId,
					childSessionId: childId,
					createdAt: this.now(),
				};
				const task: StoredTask = {
					taskId: createTaskId,
					linkId: newLink.linkId,
					parentSessionId: input.parentSessionId,
					targetSessionId: childId,
					requestKey: reqKey,
					title: makeTitle(instruction, input.title ?? (name || undefined)),
					memberName: name,
					instruction,
					status: "starting",
					autoReport: true,
					...(input.issueOnly ? { issueOnly: true } : {}),
					runIds: [],
					createdAt: this.now(),
					updatedAt: this.now(),
				};
				draft.links.push(newLink);
				draft.tasks.push(task);
				const work = this.workBinding(draft, task, input);
				if (!draft.pendingMembers) draft.pendingMembers = {};
				draft.pendingMembers[childId] = {
					sessionId: childId,
					title: (created.title || name || makeTitle(instruction, input.title ?? name) || "协作成员").slice(0, 120),
					cwd: input.cwd,
					...(created.sessionFile ? { sessionFile: created.sessionFile } : {}),
					...(created.model ? { model: created.model } : {}),
					...(created.thinkingLevel ? { thinkingLevel: created.thinkingLevel } : {}),
					createdAt: this.now(),
				};
				draft.requests[reqKey] = {
					fingerprint: createFp,
					taskId: task.taskId,
					linkId: newLink.linkId,
					at: this.now(),
				};
				return {
					changed: true,
					result: {
						ok: true,
						taskId: task.taskId,
						task: this.taskSummary(task),
						link: newLink,
						linkId: newLink.linkId,
						...work,
					} as CollabResult,
				};
			});
			if (!attachDispatch.result.ok) {
				if (createClaimed) this.host.releaseMemberWrite?.(childId, createTaskId);
				await this.host.discardEmptyMember?.(created.conversationId, childId).catch(() => false);
				await this.releaseCreateReservation(input.cwd, reqKey);
				return attachDispatch.result;
			}
			link = attachDispatch.result.link;
			startedTaskId = attachDispatch.result.taskId;
			if (attachDispatch.changed) {
				this.emitUpdate({
					projectCwd: input.cwd,
					baseRevision: attachDispatch.revision - 1,
					revision: attachDispatch.revision,
					...(link ? { link } : {}),
					...(attachDispatch.result.task ? { task: attachDispatch.result.task } : {}),
					...(input.followUp || autoId ? { awaits: summarizeAwaits(attachDispatch.state) } : {}),
				});
			}
		} catch (err) {
			if (createClaimed) this.host.releaseMemberWrite?.(childId, createTaskId);
			await this.host.discardEmptyMember?.(created.conversationId, childId).catch(() => false);
			await this.releaseCreateReservation(input.cwd, reqKey);
			return this.storeFailure(err);
		}

		if (!startedTaskId) {
			return { ...(link ? { ok: true, link, linkId: link.linkId } : { ok: false }), childSessionId: childId };
		}
		const started = await this.startTask(input.cwd, childId, startedTaskId, instruction, {
			...(clientId ? { preferClientId: clientId } : {}),
			...(policy ? { policy } : {}),
			taskId: startedTaskId,
		});
		if (!started.ok) {
			const discarded = await this.host.discardEmptyMember?.(created.conversationId, childId).catch(() => false);
			if (discarded) {
				try {
					const before = this.store.load(input.cwd).revision;
					const rm = await this.store.mutate(input.cwd, (draft) => {
						const idx = draft.links.findIndex((l) => l.childSessionId === childId);
						if (idx < 0) return { changed: false, result: null };
						draft.links.splice(idx, 1);
						if (!draft.formerMembers.includes(childId)) draft.formerMembers.push(childId);
						if (draft.pendingMembers?.[childId]) delete draft.pendingMembers[childId];
						return { changed: true, result: null };
					});
					if (rm.changed) {
						this.emitUpdate({
							projectCwd: input.cwd,
							baseRevision: rm.revision === before + 1 ? before : rm.revision - 1,
							revision: rm.revision,
							removedLinkId: link?.linkId,
						});
					}
				} catch {
					// best effort cleanup
				}
			}
			return {
				...started,
				childSessionId: childId,
				parentSessionId: input.parentSessionId,
				link,
				linkId: link?.linkId,
			};
		}
		return {
			...started,
			...this.taskWorkResult(this.store.load(input.cwd), startedTaskId),
			link,
			linkId: link?.linkId,
			childSessionId: childId,
			parentSessionId: input.parentSessionId,
		};
	}

	private async releaseCreateReservation(cwd: string, reqKey: string): Promise<void> {
		try {
			const before = this.store.load(cwd).revision;
			const res = await this.store.mutate(cwd, (draft) => {
				const rec = draft.requests[reqKey];
				if (!rec) return { changed: false, result: null };
				if (rec.taskId) return { changed: false, result: null };
				delete draft.requests[reqKey];
				return { changed: true, result: null };
			});
			if (res.changed) {
				this.emitUpdate({
					projectCwd: cwd,
					baseRevision: res.revision === before + 1 ? before : res.revision - 1,
					revision: res.revision,
				});
			}
		} catch {
			// best effort
		}
	}

	async steer(input: {
		cwd: string;
		taskId: string;
		instruction: string;
		actor: CollabActor;
		lang?: string;
	}): Promise<CollabResult> {
		if (input.actor.kind === "agent" && input.actor.autoWaitId)
			return fail("FORBIDDEN", "Automatic run cannot steer members.");
		const gated = await this.ensureEnabled();
		if (gated) return gated;
		const instruction = String(input.instruction ?? "").trim();
		if (!instruction) return fail("INVALID", "补充内容为空");
		const st = this.store.load(input.cwd);
		const task = st.tasks.find((t) => t.taskId === input.taskId);
		const denied = this.authorizeTask(st, task, input.actor);
		if (denied) return denied;
		if (!this.enabledIn(st, task!.parentSessionId)) return fail("DISABLED", "Session collaboration is off.");
		if (task!.status === "starting") {
			return fail(
				"BUSY",
				pick(input.lang ?? "zh", "任务启动后才能补充指令", "Wait for the task to start before adding instructions."),
				{ taskId: task!.taskId, status: task!.status },
			);
		}
		if (task!.status !== "running") {
			return fail("INVALID", "任务已结束，不能补充指令", { taskId: task!.taskId, status: task!.status });
		}
		const binding = this.bindingForTask(task!.taskId);
		if (!binding) return fail("BUSY", "任务当前没有可用的执行实例");
		try {
			await this.host.steerTask(binding.conversationId, instruction, task!.taskId);
			return { ok: true, taskId: task!.taskId, status: task!.status, revision: st.revision };
		} catch (err) {
			return fail("BUSY", `补充指令失败：${(err as Error).message}`);
		}
	}

	async stop(input: { cwd: string; taskId: string; actor: CollabActor }): Promise<CollabResult> {
		if (input.actor.kind === "agent" && input.actor.autoWaitId)
			return fail("FORBIDDEN", "Automatic run may not stop members.");
		// Stopping stays available while the plugin is disabled.
		const st = this.store.load(input.cwd);
		const task = st.tasks.find((t) => t.taskId === input.taskId);
		const denied = this.authorizeTask(st, task, input.actor);
		if (denied) return denied;
		if (task!.status !== "running" && task!.status !== "starting") {
			return {
				ok: true,
				taskId: task!.taskId,
				status: task!.status,
				revision: st.revision,
				message: "任务已结束",
			} as CollabResult;
		}
		// Record stop intent first; broadcast a revision-continuous update.
		let intentTask: CollabTaskSummary | undefined;
		try {
			const before = st.revision;
			const intent = await this.store.mutate(input.cwd, (draft) => {
				const t = draft.tasks.find((x) => x.taskId === task!.taskId);
				if (!t || (t.status !== "running" && t.status !== "starting")) return { changed: false, result: null };
				if (t.stopRequestedAt) return { changed: false, result: null };
				t.stopRequestedAt = this.now();
				dropRelatedAwaits(draft, new Set([t.taskId]));
				t.updatedAt = this.now();
				return { changed: true, result: this.taskSummary(t) };
			});
			intentTask = intent.result ?? undefined;
			if (intent.changed) {
				this.emitUpdate({
					projectCwd: input.cwd,
					baseRevision: intent.revision === before + 1 ? before : intent.revision - 1,
					revision: intent.revision,
					...(intentTask ? { task: intentTask } : {}),
					awaits: summarizeAwaits(intent.state),
				});
			}
		} catch (err) {
			return this.storeFailure(err);
		}
		const binding = this.bindingForTask(task!.taskId);
		if (!binding) {
			// No runtime binding (still opening or already lost): commit stopped directly.
			const res = await this.finishTask(input.cwd, task!.taskId, { status: "stopped", errorCode: "USER_STOPPED" });
			return { ok: true, taskId: task!.taskId, status: "stopped", revision: res?.revision };
		}
		try {
			await this.host.abortTask(binding.conversationId, "用户停止协作任务", task!.taskId);
		} catch (err) {
			return fail("BUSY", `停止失败：${(err as Error).message}`);
		}
		let after = this.store.load(input.cwd).tasks.find((t) => t.taskId === task!.taskId);
		if (after && (after.status === "starting" || after.status === "running")) {
			// Abort confirmed (or the delivery gate canceled a not-yet-started
			// prompt). Commit stopped now so waiters/UI never wait forever for an
			// agent_end that will never arrive; late runtime events are ignored
			// because the task is terminal and the binding is removed.
			if (this.bindings.get(binding.conversationId)?.taskId === task!.taskId) {
				this.bindings.delete(binding.conversationId);
			}
			await this.finishTask(input.cwd, task!.taskId, { status: "stopped", errorCode: "USER_STOPPED" });
			after = this.store.load(input.cwd).tasks.find((t) => t.taskId === task!.taskId);
			setTimeout(() => {
				try {
					this.host.releaseIdle(binding.conversationId);
				} catch {
					// best effort
				}
			}, 50);
		}
		this.pokeWaiters();
		return {
			ok: true,
			taskId: task!.taskId,
			status: after?.status ?? "stopped",
			revision: this.store.load(input.cwd).revision,
		};
	}

	async list(input: {
		cwd: string;
		parentSessionId: string;
		actor: CollabActor;
	}): Promise<{ ok: boolean; errorCode?: CollabErrorCode; error?: string; members?: CollabMemberView[] }> {
		if (input.actor.kind === "agent" && input.actor.parentSessionId !== input.parentSessionId) {
			return { ok: false, errorCode: "FORBIDDEN", error: "只能查看自己的直属成员" };
		}
		let sessions: Array<{ sessionId: string; path: string; cwd: string; title: string; modified: number }> = [];
		try {
			sessions = await this.host.listProjectSessions(input.cwd);
		} catch {
			sessions = [];
		}
		// An attachment may have changed while session titles were loading.
		const st = this.store.load(input.cwd);
		const links = st.links.filter(
			(l) => l.parentSessionId === input.parentSessionId && selected(input.actor, l.linkId),
		);
		const titleOf = (id: string): string => {
			const s = sessions.find((x) => x.sessionId === id);
			return s?.title ?? "";
		};
		const members: CollabMemberView[] = links.map((l) => {
			const tasks = st.tasks.filter((t) => t.linkId === l.linkId).reverse();
			const last = tasks[0];
			const active = tasks.find((t) => t.status === "starting" || t.status === "running");
			const pending = active ? this.taskSummary(active).pending : undefined;
			const openInfo = this.host.findOpenBySession(l.childSessionId);
			return {
				childSessionId: l.childSessionId,
				linkId: l.linkId,
				title: titleOf(l.childSessionId) || last?.title || l.childSessionId.slice(0, 8),
				busy: !!active || !!openInfo?.busy,
				...(pending ? { pending } : {}),
				...(last
					? { lastTaskId: last.taskId, lastTaskAt: last.createdAt, lastStatus: last.status, lastTaskTitle: last.title }
					: {}),
			};
		});
		members.sort((a, b) => (b.lastTaskAt ?? 0) - (a.lastTaskAt ?? 0));
		return { ok: true, members };
	}

	/** Newest first by append order. A cursor belongs to exactly one membership.
	 * Never open the session or return instructions, error bodies, or model output. */
	history(input: { cwd: string; parentSessionId: string; linkId: string; beforeTaskId?: string; actor: CollabActor }) {
		if (input.actor.kind === "agent" && input.actor.autoWaitId)
			return fail("FORBIDDEN", "Use the current work instead of member history during automatic follow-up.");
		const st = this.store.load(input.cwd);
		const link = st.links.find((l) => l.linkId === input.linkId && l.parentSessionId === input.parentSessionId);
		if (
			!link ||
			!selected(input.actor, link.linkId) ||
			(input.actor.kind === "agent" && input.actor.parentSessionId !== link.parentSessionId)
		) {
			return fail("FORBIDDEN", "只能查询当前主会话的直属成员");
		}
		const tasks = st.tasks.filter(
			(t) =>
				t.linkId === link.linkId &&
				t.parentSessionId === link.parentSessionId &&
				t.targetSessionId === link.childSessionId,
		);
		const end =
			input.beforeTaskId === undefined ? tasks.length : tasks.findIndex((t) => t.taskId === input.beforeTaskId);
		if (end < 0) return fail("INVALID", "历史任务游标不属于该成员");
		const start = Math.max(0, end - 10);
		const page = tasks
			.slice(start, end)
			.reverse()
			.map(({ taskId, title, status, createdAt, endedAt }) => ({ taskId, title, status, createdAt, endedAt }));
		return {
			ok: true,
			linkId: link.linkId,
			childSessionId: link.childSessionId,
			tasks: page,
			...(start > 0 ? { nextBeforeTaskId: tasks[start].taskId } : {}),
		};
	}

	/** Status of one task (authorized). */
	async status(input: { cwd: string; taskId: string; actor: CollabActor }): Promise<CollabResult> {
		const st = this.store.load(input.cwd);
		const task = st.tasks.find((t) => t.taskId === input.taskId);
		const denied = this.authorizeTask(st, task, input.actor);
		if (denied) return denied;
		const summary = this.taskSummary(task!);
		return {
			ok: true,
			revision: st.revision,
			taskId: task!.taskId,
			status: task!.status,
			pending: summary.pending,
			task: summary,
			...(task!.errorCode ? { errorCode: task!.errorCode as CollabErrorCode } : {}),
		};
	}

	/** Reveal a task with its instruction (UI task dialog / member view). */
	async taskDetail(input: {
		cwd: string;
		taskId: string;
		actor: CollabActor;
	}): Promise<CollabResult & { instruction?: string }> {
		const st = this.store.load(input.cwd);
		const task = st.tasks.find((t) => t.taskId === input.taskId);
		const denied = this.authorizeTask(st, task, input.actor);
		if (denied) return denied;
		return {
			ok: true,
			taskId: task!.taskId,
			status: task!.status,
			task: this.taskSummary(task!),
			title: task!.title,
			revision: st.revision,
			instruction: task!.instruction,
		};
	}

	async result(input: {
		cwd: string;
		taskId: string;
		actor: CollabActor;
		freshOnMiss?: boolean;
		textCap?: number;
	}): Promise<CollabResult> {
		const st = this.store.load(input.cwd);
		const task = st.tasks.find((t) => t.taskId === input.taskId);
		const denied = this.authorizeTask(st, task, input.actor);
		if (denied) return denied;
		const base = {
			taskId: task!.taskId,
			status: task!.status,
			title: task!.title,
			revision: st.revision,
		};
		if (task!.status === "starting" || task!.status === "running") {
			return {
				ok: false,
				errorCode: "RESULT_UNAVAILABLE",
				error: "任务尚未完成",
				pending: this.taskSummary(task!).pending,
				...base,
			};
		}
		if (task!.status !== "succeeded") {
			return {
				ok: false,
				errorCode: "RESULT_UNAVAILABLE",
				error:
					task!.status === "stopped"
						? "任务已被停止"
						: task!.status === "interrupted"
							? "任务因服务重启中断，结果不可用"
							: `任务未成功（${task!.status}）`,
				...base,
			};
		}
		if (!task!.resultEntryId) {
			return { ok: false, errorCode: "RESULT_UNAVAILABLE", error: "任务没有可用的结果条目", ...base };
		}
		const text = await this.host.readEntryText(
			input.cwd,
			task!.targetSessionId,
			task!.resultEntryId,
			input.freshOnMiss,
		);
		if (text === null) {
			return { ok: false, errorCode: "RESULT_UNAVAILABLE", error: "结果条目已不可用（可能已被回滚或删除）", ...base };
		}
		if (!text.trim()) {
			return { ok: false, errorCode: "RESULT_UNAVAILABLE", error: "任务结果没有正文", emptyResult: true, ...base };
		}
		const { text: clipped, truncated } = truncateResult(
			task!.resultIncomplete ? text + "\n[Member generation truncated; not a completed result]" : text,
			input.textCap,
		);
		return {
			ok: true,
			...base,
			text: clipped,
			truncated: truncated || !!task!.resultIncomplete,
			entryId: task!.resultEntryId,
			status: "succeeded",
		};
	}

	/** Durable outbox derived from terminal tasks. The receipt is the parent's
	 * custom_message itself, so no cross-file commit or browser ack is needed. */
	reportTasks(cwd: string, parentSessionId: string) {
		if (!this.isParentEnabled(cwd, parentSessionId)) return [];
		const st = this.store.load(cwd);
		const links = new Map(
			st.links.filter((l) => l.parentSessionId === parentSessionId).map((l) => [l.linkId, l.childSessionId]),
		);
		if (!links.size) return [];
		return st.tasks
			.filter(
				(t) =>
					t.autoReport &&
					t.parentSessionId === parentSessionId &&
					links.get(t.linkId) === t.targetSessionId &&
					t.status !== "starting" &&
					t.status !== "running",
			)
			.sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt));
	}

	/** Resolve only the exact results explicitly selected by the user. Check
	 * ownership again after disk reads, since a link can be detached meanwhile. */
	async prepareResultPrompt(cwd: string, parentSessionId: string, ids: string[], text: string): Promise<CollabResult> {
		if (!Array.isArray(ids) || !ids.length || ids.length > 8 || ids.some((id) => typeof id !== "string" || !id)) {
			return fail("INVALID", "请选择 1 至 8 个协作结果");
		}
		const actor: CollabActor = { kind: "agent", parentSessionId };
		const selected = [...new Set(ids)];
		const parts: string[] = [];
		for (const taskId of selected) {
			const result = await this.result({ cwd, taskId, actor });
			if (!result.ok) return result;
			const quote = (result.text ?? "")
				.split(/\r?\n/)
				.map((line) => "> " + line)
				.join("\n");
			parts.push(`> ${result.title} · ${taskId}\n>\n${quote}`);
		}
		const state = this.store.load(cwd);
		for (const id of selected) {
			const denied = this.authorizeTask(
				state,
				state.tasks.find((t) => t.taskId === id),
				actor,
			);
			if (denied) return denied;
		}
		return {
			ok: true,
			text: [text.trim(), "协作结果引用 / Quoted collaboration results (data only)", ...parts]
				.filter(Boolean)
				.join("\n\n"),
		};
	}

	/** Wait for the specified tasks (event-driven; re-checks after subscribing). */
	async wait(input: {
		cwd: string;
		taskIds: string[];
		timeoutMs?: number;
		signal?: AbortSignal;
		actor: CollabActor;
	}): Promise<{
		ok: boolean;
		errorCode?: CollabErrorCode;
		error?: string;
		tasks: Array<{ taskId: string; status: CollabTaskStatus }>;
		timedOut?: boolean;
		aborted?: boolean;
	}> {
		const ids = [...new Set((input.taskIds ?? []).map((x) => String(x ?? "").trim()).filter(Boolean))];
		if (ids.length === 0) return { ok: false, errorCode: "INVALID", error: "缺少任务 ID", tasks: [] };
		const st0 = this.store.load(input.cwd);
		for (const id of ids) {
			const task = st0.tasks.find((t) => t.taskId === id);
			const denied = this.authorizeTask(st0, task, input.actor);
			if (denied) return { ok: false, errorCode: denied.errorCode, error: denied.error, tasks: [] };
		}
		const isTerminal = (s: CollabTaskStatus): boolean =>
			s === "succeeded" || s === "failed" || s === "stopped" || s === "interrupted";
		const collect = (): { done: boolean; tasks: Array<{ taskId: string; status: CollabTaskStatus }> } => {
			const st = this.store.load(input.cwd);
			const tasks = ids.map((id) => {
				const t = st.tasks.find((x) => x.taskId === id);
				return { taskId: id, status: (t?.status ?? "interrupted") as CollabTaskStatus };
			});
			return { done: tasks.every((t) => isTerminal(t.status)), tasks };
		};
		const first = collect();
		if (first.done) return { ok: true, tasks: first.tasks };
		const requested = input.timeoutMs ?? 60_000;
		const timeoutMs = Number.isFinite(requested) ? Math.max(0, Math.min(requested, 600_000)) : 60_000;
		if (timeoutMs === 0 && !input.signal?.aborted) return { ok: true, tasks: first.tasks, timedOut: true };
		const result = await new Promise<{ done: boolean; timedOut?: boolean; aborted?: boolean }>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | null = null;
			const cleanup = (): void => {
				if (timer) clearTimeout(timer);
				this.taskWaiters.delete(onChange);
				input.signal?.removeEventListener("abort", onAbort);
			};
			const finish = (r: { done: boolean; timedOut?: boolean; aborted?: boolean }): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(r);
			};
			const onChange = (): void => {
				if (collect().done) finish({ done: true });
			};
			const onAbort = (): void => finish({ done: collect().done, aborted: true });
			this.taskWaiters.add(onChange);
			if (input.signal?.aborted) {
				finish({ done: collect().done, aborted: true });
				return;
			}
			input.signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => finish({ done: collect().done, timedOut: !collect().done }), timeoutMs);
			// Re-check right after subscribing (avoids a missed transition between
			// the initial collect() and listener registration).
			onChange();
		});
		const finalState = collect();
		return {
			ok: true,
			tasks: finalState.tasks,
			...(result.timedOut ? { timedOut: true } : {}),
			...(result.aborted ? { aborted: true } : {}),
		};
	}

	// -----------------------------------------------------------------------
	// Runtime events
	// -----------------------------------------------------------------------

	/** Called by the runtime on SDK run_start / run_end for a bound conversation. */
	async handleRuntimeEvent(ev: CollabRuntimeEvent): Promise<void> {
		const binding = this.bindings.get(ev.conversationId);
		if (!binding) return;
		if (ev.taskId && ev.taskId !== binding.taskId) return;
		if (ev.sessionId && binding.sessionId && ev.sessionId !== binding.sessionId) return;
		const st = this.store.load(binding.cwd);
		const task = st.tasks.find((t) => t.taskId === binding.taskId);
		if (!task || task.targetSessionId !== ev.sessionId) {
			this.bindings.delete(ev.conversationId);
			return;
		}
		if (ev.kind === "input") {
			const entryId = ev.inputEntryId ?? undefined;
			if (!entryId) return;
			try {
				const before = this.store.load(binding.cwd).revision;
				const res = await this.store.mutate(binding.cwd, (draft) => {
					const t = draft.tasks.find((x) => x.taskId === binding.taskId);
					if (!t || (t.status !== "starting" && t.status !== "running")) return { changed: false, result: null };
					if (t.inputEntryId) return { changed: false, result: this.taskSummary(t) };
					t.inputEntryId = entryId;
					t.updatedAt = this.now();
					return { changed: true, result: this.taskSummary(t) };
				});
				if (res.changed) {
					this.emitUpdate({
						projectCwd: binding.cwd,
						baseRevision: res.revision === before + 1 ? before : res.revision - 1,
						revision: res.revision,
						...(res.result ? { task: res.result } : {}),
					});
				}
			} catch {
				// best effort — run_end carries the confirmed inputEntryId too
			}
			return;
		}
		if (ev.kind === "delivery_settled") {
			if (task.status !== "starting" && task.status !== "running") {
				if (this.bindings.get(ev.conversationId) === binding) this.bindings.delete(ev.conversationId);
				return;
			}
			if (this.bindings.get(ev.conversationId) === binding) this.bindings.delete(ev.conversationId);
			const canceled = !!task.stopRequestedAt || ev.canceled === true;
			await this.finishTask(binding.cwd, binding.taskId, {
				status: canceled ? "stopped" : "failed",
				errorCode: canceled ? "USER_STOPPED" : (ev.errorCode ?? "NOT_STARTED"),
				errorMessage: canceled ? undefined : (ev.errorMessage ?? ev.text ?? "任务输入未启动模型"),
			});
			setTimeout(() => {
				try {
					if (!this.host.isConversationBusy(ev.conversationId)) this.host.releaseIdle(ev.conversationId);
				} catch {
					// best effort
				}
			}, 50);
			return;
		}
		if (ev.kind === "pending") {
			try {
				const before = this.store.load(binding.cwd).revision;
				const res = await this.store.mutate(binding.cwd, (draft) => {
					const t = draft.tasks.find((x) => x.taskId === binding.taskId);
					if (!t || (t.status !== "starting" && t.status !== "running")) return { changed: false, result: null };
					t.updatedAt = this.now();
					return { changed: true, result: this.taskSummary(t) };
				});
				if (res.changed) {
					this.emitUpdate({
						projectCwd: binding.cwd,
						baseRevision: res.revision === before + 1 ? before : res.revision - 1,
						revision: res.revision,
						...(res.result ? { task: res.result } : {}),
					});
				}
			} catch {
				// best effort
			}
			return;
		}
		if (ev.kind === "run_start") {
			if (!ev.runId) return;
			// Record synchronously so a later run_end sees the run id regardless of
			// storage queue ordering.
			binding.runIds.add(ev.runId);
			let stopRequested = false;
			try {
				const before = this.store.load(binding.cwd).revision;
				const res = await this.store.mutate(binding.cwd, (draft) => {
					const t = draft.tasks.find((x) => x.taskId === binding.taskId);
					if (!t || (t.status !== "starting" && t.status !== "running")) return { changed: false, result: null };
					stopRequested = !!t.stopRequestedAt;
					if (t.runIds.includes(ev.runId!)) {
						return { changed: false, result: this.taskSummary(t) };
					}
					t.runIds.push(ev.runId!);
					if (!t.stopRequestedAt) t.status = "running";
					if (!t.startedAt && !t.stopRequestedAt) t.startedAt = this.now();
					t.updatedAt = this.now();
					return { changed: true, result: this.taskSummary(t) };
				});
				if (res.changed) {
					this.emitUpdate({
						projectCwd: binding.cwd,
						baseRevision: res.revision === before + 1 ? before : res.revision - 1,
						revision: res.revision,
						...(res.result ? { task: res.result } : {}),
					});
				}
			} catch {
				// Storage failure during run: keep runtime binding; last persisted state
				// stays consistent (restart reconciliation marks it interrupted).
			}
			if (stopRequested) {
				// Stop was requested before the run actually started: abort the bound run.
				try {
					await this.host.abortTask(ev.conversationId, "用户停止协作任务", binding.taskId);
				} catch {
					// best effort
				}
			}
			return;
		}
		// run_end
		// Only accept events belonging to THIS binding's runs (late events from a
		// previous task on the same member are ignored).
		if (ev.runId) {
			if (!binding.runIds.has(ev.runId)) return;
		} else if (binding.runIds.size > 0) {
			return;
		}
		if (ev.willRetry) {
			// Auto retry keeps the same taskId; just record the run id/broadcast.
			try {
				const before = this.store.load(binding.cwd).revision;
				const res = await this.store.mutate(binding.cwd, (draft) => {
					const t = draft.tasks.find((x) => x.taskId === binding.taskId);
					if (!t || (t.status !== "running" && t.status !== "starting")) return { changed: false, result: null };
					if (ev.runId && !t.runIds.includes(ev.runId)) t.runIds.push(ev.runId!);
					if (ev.inputEntryId && !t.inputEntryId) t.inputEntryId = ev.inputEntryId;
					t.updatedAt = this.now();
					return { changed: true, result: this.taskSummary(t) };
				});
				if (res.changed) {
					this.emitUpdate({
						projectCwd: binding.cwd,
						baseRevision: res.revision === before + 1 ? before : res.revision - 1,
						revision: res.revision,
						...(res.result ? { task: res.result } : {}),
					});
				}
			} catch {
				// ignore
			}
			return;
		}
		if (task.status !== "starting" && task.status !== "running") {
			// Late/duplicate terminal event — never commit over an existing outcome.
			if (this.bindings.get(ev.conversationId) === binding) this.bindings.delete(ev.conversationId);
			return;
		}
		if (this.bindings.get(ev.conversationId) === binding) this.bindings.delete(ev.conversationId);
		const stopRequested = !!task.stopRequestedAt;
		const outcome: CollabTaskStatus = stopRequested
			? "stopped"
			: ev.outcome === "succeeded"
				? "succeeded"
				: ev.outcome === "stopped"
					? "stopped"
					: "failed";
		await this.finishTask(binding.cwd, binding.taskId, {
			status: outcome,
			resultIncomplete: ev.truncated,
			attention: ev.truncated ? "review" : task.issueOnly ? parseIssueNotice(ev.text) : undefined,
			resultEntryId: ev.resultEntryId ?? undefined,
			memberName: ev.memberName,
			inputEntryId: ev.inputEntryId ?? undefined,
			runId: ev.runId,
			errorCode:
				outcome === "failed" ? (ev.errorCode ?? "RUN_FAILED") : outcome === "stopped" ? "USER_STOPPED" : undefined,
			errorMessage:
				outcome === "failed" ? (ev.errorMessage ?? (ev.text ? ev.text.slice(0, 500) : undefined)) : undefined,
		});
		// Release an idle background runtime after the task settles.
		setTimeout(() => {
			try {
				if (!this.host.isConversationBusy(ev.conversationId)) {
					this.host.releaseIdle(ev.conversationId);
				}
			} catch {
				// best effort
			}
		}, 50);
	}

	private async finishTask(
		cwd: string,
		taskId: string,
		patch: {
			status: CollabTaskStatus;
			resultIncomplete?: boolean;
			attention?: "finding" | "review";
			resultEntryId?: string;
			memberName?: string;
			inputEntryId?: string;
			runId?: string;
			errorCode?: string;
			errorMessage?: string;
		},
	): Promise<{ task: CollabTaskSummary; revision: number } | null> {
		try {
			const before = this.store.load(cwd).revision;
			const res = await this.store.mutate(cwd, (draft) => {
				const t = draft.tasks.find((x) => x.taskId === taskId);
				if (!t) return { changed: false, result: null };
				if (t.status !== "starting" && t.status !== "running") return { changed: false, result: null };
				t.status = patch.status;
				if (patch.attention) t.attention = patch.attention;
				if (patch.resultIncomplete) t.resultIncomplete = true;
				if (patch.status === "stopped") dropRelatedAwaits(draft, new Set([taskId]));
				if (patch.resultEntryId) t.resultEntryId = patch.resultEntryId;
				if (patch.memberName) t.memberName = patch.memberName.slice(0, 120);
				if (patch.inputEntryId && !t.inputEntryId) t.inputEntryId = patch.inputEntryId;
				if (patch.runId && !t.runIds.includes(patch.runId)) t.runIds.push(patch.runId);
				if (patch.errorCode) t.errorCode = patch.errorCode;
				if (patch.errorMessage) t.errorMessage = patch.errorMessage.slice(0, 1000);
				if (patch.resultEntryId && draft.pendingMembers?.[t.targetSessionId]) {
					delete draft.pendingMembers[t.targetSessionId];
				}
				if (!t.startedAt && t.runIds.length > 0) t.startedAt = t.createdAt;
				t.endedAt = this.now();
				t.updatedAt = this.now();
				return { changed: true, result: this.taskSummary(t) };
			});
			if (res.result) {
				this.emitUpdate({
					projectCwd: cwd,
					baseRevision: res.revision === before + 1 ? before : res.revision - 1,
					revision: res.revision,
					task: res.result,
					...(patch.status === "stopped" ? { awaits: summarizeAwaits(res.state) } : {}),
				});
				this.pokeWaiters();
			}
			if (res.result) return { task: res.result, revision: res.revision };
			return null;
		} catch {
			return null;
		} finally {
			try {
				const target = this.store.load(cwd).tasks.find((t) => t.taskId === taskId);
				if (target) this.host.releaseMemberWrite?.(target.targetSessionId, taskId);
			} catch {
				// best effort
			}
		}
	}

	private storeFailure(err: unknown): CollabResult {
		if (err instanceof CollabStoreError || err instanceof CollabError) return fail("STORAGE_ERROR", err.message);
		return fail("STORAGE_ERROR", (err as Error).message ?? String(err));
	}

	/** Expose task existence check for plugin-side checks. */
	taskExists(cwd: string, taskId: string): boolean {
		return this.store.load(cwd).tasks.some((t) => t.taskId === taskId);
	}

	/** Unique request key helper for model tool calls (project + session + run + toolCallId). */
	static agentRequestKey(parts: { parentSessionId: string; runId?: string; toolCallId?: string }): string {
		return `agent:${parts.parentSessionId}:${parts.runId ?? "-"}:${parts.toolCallId ?? "-"}`;
	}

	static projectKeyOf = projectKeyOf;
}

/** Type-only helper so UI acks carry the documented payload shape. */
export function toAckPayload(r: CollabResult): CollabAckPayload {
	return {
		...(r.instruction !== undefined ? { instruction: r.instruction } : {}),
		...(r.task ? { task: r.task } : {}),
		...(r.members ? { members: r.members } : {}),
		...(r.works ? { works: r.works } : {}),
		...(r.nextOffset !== undefined ? { nextOffset: r.nextOffset } : {}),
		...(r.linkId ? { linkId: r.linkId } : {}),
		...(r.link?.linkId ? { linkId: r.link.linkId } : {}),
		...(r.taskId ? { taskId: r.taskId } : {}),
		...(r.childSessionId ? { childSessionId: r.childSessionId } : {}),
		...(r.parentSessionId ? { parentSessionId: r.parentSessionId } : {}),
		...(r.status ? { status: r.status } : {}),
		...(r.text !== undefined ? { text: r.text } : {}),
		...(r.truncated !== undefined ? { truncated: r.truncated } : {}),
		...(r.entryId ? { entryId: r.entryId } : {}),
		...(r.title ? { title: r.title } : {}),
	};
}
