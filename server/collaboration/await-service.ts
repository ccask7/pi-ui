/** Durable async waits; deliberately independent of model/runtime execution. */
import { randomUUID } from "node:crypto";
import type { CollabAwait, CollabHandoff } from "../protocol.js";
import type { CollabResult } from "./service.js";
import { bindWork, makeWait, settleWork, validateFollowUp } from "./works.js";
import type { CollabStore, ProjectState, StoredTask, StoredCollabAwait } from "./store.js";

function tasksFor(state: ProjectState, wait: Pick<CollabAwait, "parentSessionId" | "taskIds">): StoredTask[] | null {
	const tasks: StoredTask[] = [];
	for (const id of wait.taskIds) {
		const task = state.tasks.find((t) => t.taskId === id && t.parentSessionId === wait.parentSessionId);
		if (
			!task ||
			task.stopRequestedAt ||
			task.status === "stopped" ||
			!state.links.some(
				(l) =>
					l.linkId === task.linkId &&
					l.parentSessionId === wait.parentSessionId &&
					l.childSessionId === task.targetSessionId,
			)
		)
			return null;
		tasks.push(task);
	}
	return tasks;
}

function readyTasks(state: ProjectState, wait: StoredCollabAwait): StoredTask[] | null {
	if (wait.status !== "waiting") return null;
	const tasks = tasksFor(state, wait);
	return tasks?.every((t) => t.status !== "starting" && t.status !== "running") ? tasks : null;
}

export function summarizeAwaits(state: ProjectState): CollabAwait[] {
	return (state.awaits ?? []).map(({ waitId, parentSessionId, taskIds, workId, status, createdAt, updatedAt }) => ({
		waitId,
		parentSessionId,
		taskIds,
		workId,
		status,
		createdAt,
		updatedAt,
	}));
}

export function dropRelatedAwaits(state: ProjectState, taskIds: Set<string>): boolean {
	const old = state.awaits ?? [];
	const next = old.filter((w) => w.status === "resuming" || !w.taskIds.some((id) => taskIds.has(id)));
	if (next.length === old.length) return false;
	state.awaits = next;
	return true;
}

export class CollaborationAwaitService {
	constructor(
		private readonly store: CollabStore,
		private readonly emit: (cwd: string, revision: number, awaits: CollabAwait[]) => void,
		private readonly now = () => Date.now(),
	) {}

	private async change<T>(cwd: string, mutate: (state: ProjectState) => { changed: boolean; result: T }): Promise<T> {
		const res = await this.store.mutate(cwd, mutate);
		if (res.changed) this.emit(cwd, res.revision, summarizeAwaits(res.state));
		return res.result;
	}

	async register(
		cwd: string,
		parentSessionId: string,
		taskIds: string[],
		objective: string,
		authorize: (state: ProjectState, task: StoredTask | undefined) => CollabResult | null,
		options: { handoff?: CollabHandoff; selectedLinks?: readonly string[]; workId?: string } = {},
	): Promise<CollabResult & { waitId?: string; waitStatus?: CollabAwait["status"] }> {
		const ids = [...new Set(taskIds.map((id) => id.trim()).filter(Boolean))].sort();
		const goal = objective.trim();
		if (!ids.length || ids.length > 8 || !goal || goal.length > 4000)
			return { ok: false, errorCode: "INVALID", error: "Select 1-8 tasks and an objective (max 4000 characters)." };
		return this.change<CollabResult & { waitId?: string; waitStatus?: CollabAwait["status"] }>(cwd, (state) => {
			for (const id of ids) {
				const denied = authorize(
					state,
					state.tasks.find((t) => t.taskId === id),
				);
				if (denied) return { changed: false, result: denied };
			}
			if (!tasksFor(state, { parentSessionId, taskIds: ids }))
				return {
					changed: false,
					result: { ok: false, errorCode: "INVALID", error: "A task was stopped or detached." } as CollabResult,
				};
			const waits = state.awaits ?? (state.awaits = []);
			const existing = waits.find(
				(w) =>
					w.parentSessionId === parentSessionId &&
					w.status !== "interrupted" &&
					w.taskIds.length === ids.length &&
					ids.every((id) => w.taskIds.includes(id)),
			);
			if (existing) {
				if (
					(options.workId && options.workId !== (existing.workId ?? existing.taskIds[0])) ||
					existing.objective !== goal ||
					existing.handoff !== options.handoff ||
					JSON.stringify(existing.selectedLinks ?? null) !==
						JSON.stringify(options.selectedLinks ? [...new Set(options.selectedLinks)].sort() : null)
				)
					return {
						changed: false,
						result: {
							ok: false,
							errorCode: "INVALID",
							error: "Different objective or permissions; update the existing wait.",
							waitId: existing.waitId,
						},
					};
				return {
					changed: false,
					result: {
						ok: true,
						waitId: existing.waitId,
						waitStatus: existing.status,
						workId: existing.workId ?? existing.taskIds[0],
					},
				};
			}
			if (waits.filter((w) => w.parentSessionId === parentSessionId).length >= 16)
				return {
					changed: false,
					result: {
						ok: false,
						errorCode: "LIMIT_REACHED",
						error: "Too many waits; cancel old waits first.",
					} as CollabResult,
				};
			const id = bindWork(state, parentSessionId, ids, this.now(), options.workId);
			const wait = makeWait(
				state,
				parentSessionId,
				ids,
				{ objective: goal, handoff: options.handoff },
				this.now(),
				options.selectedLinks,
				id,
			);
			return { changed: true, result: { ok: true, waitId: wait.waitId, waitStatus: wait.status, workId: id } };
		});
	}

	checkReady(cwd: string, parentSessionId: string): Array<{ wait: StoredCollabAwait; tasks: StoredTask[] }> {
		const state = this.store.load(cwd);
		if (!state.enabledParentIds?.includes(parentSessionId)) return [];
		if (state.awaits?.some((w) => w.parentSessionId === parentSessionId && w.status === "resuming")) return [];
		return (state.awaits ?? []).flatMap((wait) => {
			if (wait.parentSessionId !== parentSessionId) return [];
			const tasks = readyTasks(state, wait);
			return tasks ? [{ wait, tasks }] : [];
		});
	}

	async claim(cwd: string, waitId: string): Promise<boolean> {
		return this.change(cwd, (state) => {
			const wait = state.awaits?.find((w) => w.waitId === waitId);
			if (
				!wait ||
				!state.enabledParentIds?.includes(wait.parentSessionId) ||
				!readyTasks(state, wait) ||
				state.awaits?.some((w) => w.parentSessionId === wait.parentSessionId && w.status === "resuming")
			)
				return { changed: false, result: false };
			wait.status = "resuming";
			wait.updatedAt = this.now();
			return { changed: true, result: true };
		});
	}

	isClaimValid(cwd: string, waitId: string): boolean {
		const state = this.store.load(cwd);
		const wait = state.awaits?.find((w) => w.waitId === waitId && w.status === "resuming");
		return !!wait && !!state.enabledParentIds?.includes(wait.parentSessionId) && !!tasksFor(state, wait);
	}

	async finish(
		cwd: string,
		waitId: string,
		outcome: "completed" | "interrupted" | "deferred",
		replyEntryId?: string,
	): Promise<void> {
		await this.change(cwd, (state) => {
			const wait = state.awaits?.find((w) => w.waitId === waitId && w.status === "resuming");
			if (!wait) return { changed: false, result: undefined };
			if (outcome !== "deferred") settleWork(state, wait, this.now(), replyEntryId);
			if (
				outcome === "completed" &&
				wait.nextTaskId &&
				state.enabledParentIds?.includes(wait.parentSessionId) &&
				tasksFor(state, { parentSessionId: wait.parentSessionId, taskIds: [wait.nextTaskId] })
			) {
				wait.taskIds = [wait.nextTaskId];
				wait.nextTaskId = undefined;
				wait.waitId = randomUUID();
				wait.status = "waiting";
				wait.used = (wait.used ?? 0) + 1;
				wait.updatedAt = this.now();
			} else if (outcome === "completed" && wait.nextTaskId) {
				wait.status = "interrupted";
				wait.updatedAt = this.now();
			} else if (outcome === "completed" || (outcome === "deferred" && !tasksFor(state, wait))) {
				state.awaits = state.awaits?.filter((w) => w !== wait);
			} else {
				wait.status = outcome === "deferred" ? "waiting" : "interrupted";
				wait.updatedAt = this.now();
			}
			return { changed: true, result: undefined };
		});
	}

	async update(
		cwd: string,
		parentSessionId: string,
		waitId: string,
		objective: string,
		handoff?: CollabHandoff,
		authorize?: (wait: StoredCollabAwait) => boolean,
		selectedLinks?: readonly string[],
	): Promise<CollabResult> {
		validateFollowUp({ objective, handoff });
		return this.change<CollabResult>(cwd, (state) => {
			const wait = state.awaits?.find((w) => w.parentSessionId === parentSessionId && w.waitId === waitId);
			if (!wait) return { changed: false, result: { ok: false, errorCode: "NOT_FOUND", error: "Wait not found." } };
			if (wait.status !== "waiting")
				return { changed: false, result: { ok: false, errorCode: "BUSY", error: "Wait is no longer waiting." } };
			if (!state.enabledParentIds?.includes(parentSessionId) || (authorize && !authorize(wait)))
				return { changed: false, result: { ok: false, errorCode: "FORBIDDEN", error: "Wait unavailable." } };
			wait.objective = objective.trim();
			wait.handoff = handoff;
			if (selectedLinks)
				wait.selectedLinks = wait.selectedLinks
					? wait.selectedLinks.filter((id) => selectedLinks.includes(id))
					: [...selectedLinks];
			wait.waitId = randomUUID();
			wait.updatedAt = this.now();
			return {
				changed: true,
				result: { ok: true, waitId: wait.waitId, waitStatus: wait.status, workId: wait.workId ?? wait.taskIds[0] },
			};
		});
	}

	async cancel(
		cwd: string,
		parentSessionId: string,
		waitId: string,
		authorize?: (wait: StoredCollabAwait) => boolean,
	): Promise<CollabResult> {
		return this.change<CollabResult>(cwd, (state) => {
			const wait = state.awaits?.find((w) => w.waitId === waitId && w.parentSessionId === parentSessionId);
			if (!wait) return { changed: false, result: { ok: false, errorCode: "NOT_FOUND", error: "Wait not found." } };
			if (authorize && !authorize(wait))
				return { changed: false, result: { ok: false, errorCode: "FORBIDDEN", error: "Wait unavailable." } };
			if (wait.status === "resuming")
				return {
					changed: false,
					result: { ok: false, errorCode: "BUSY", error: "Resume has already started; stop the main turn instead." },
				};
			state.awaits = state.awaits?.filter((w) => w !== wait);
			return { changed: true, result: { ok: true } };
		});
	}

	async cancelWaiting(cwd: string): Promise<void> {
		await this.change(cwd, (state) => {
			const old = state.awaits ?? [];
			const next = old.filter((w) => w.status !== "waiting");
			if (old.length === next.length) return { changed: false, result: undefined };
			state.awaits = next;
			return { changed: true, result: undefined };
		});
	}

	async cancelAllWaiting(): Promise<void> {
		for (const cwd of this.store.projectsWithState()) {
			try {
				await this.cancelWaiting(cwd);
			} catch (error) {
				console.warn("[collab] unable to cancel waits", error);
			}
		}
	}
}
