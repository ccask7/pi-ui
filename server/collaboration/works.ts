import { randomUUID } from "node:crypto";
import type { CollabFollowUp, CollabHandoff, CollabWork } from "../protocol.js";
import type { ProjectState, StoredTask, StoredCollabAwait } from "./store.js";
import { CollabError } from "./store.js";

export const MAX_FOLLOWUPS = 2;
export function followupLimit(handoff?: CollabHandoff): number {
	return handoff === "readOnly" ? 1 : handoff === "withinScope" ? MAX_FOLLOWUPS : 0;
}
export function validateFollowUp(input: CollabFollowUp): void {
	if (
		!input ||
		typeof input.objective !== "string" ||
		!input.objective.trim() ||
		input.objective.length > 4000 ||
		(input.handoff !== undefined && input.handoff !== "readOnly" && input.handoff !== "withinScope")
	)
		throw new CollabError("INVALID", "Invalid follow-up objective or handoff.");
}
function ownTasks(state: ProjectState, parentId: string): StoredTask[] {
	const links = new Set(state.links.filter((l) => l.parentSessionId === parentId).map((l) => l.linkId));
	return state.tasks.filter((t) => t.parentSessionId === parentId && links.has(t.linkId));
}
export function listWorks(state: ProjectState, parentId: string): CollabWork[] {
	const tasks = ownTasks(state, parentId);
	const byId = new Map(tasks.map((t) => [t.taskId, t]));
	const grouped = new Set<string>();
	const works: CollabWork[] = [];
	for (const w of state.works ?? []) {
		if (w.parentSessionId !== parentId) continue;
		const ids = w.taskIds.filter((id) => byId.has(id));
		if (!ids.length) continue;
		ids.forEach((id) => grouped.add(id));
		const updatedAt = Math.max(w.updatedAt, ...ids.map((id) => byId.get(id)!.updatedAt ?? byId.get(id)!.createdAt));
		works.push({ ...w, taskIds: ids, updatedAt });
	}
	for (const t of tasks)
		if (!grouped.has(t.taskId))
			works.push({
				workId: t.taskId,
				parentSessionId: parentId,
				title: t.title,
				taskIds: [t.taskId],
				updatedAt: t.updatedAt ?? t.createdAt,
			});
	return works.sort((a, b) => b.updatedAt - a.updatedAt || a.workId.localeCompare(b.workId));
}
export function findWork(state: ProjectState, parentId: string, workId: string): CollabWork | undefined {
	return listWorks(state, parentId).find((w) => w.workId === workId);
}
function persist(state: ProjectState, work: CollabWork): CollabWork {
	const works = state.works ?? (state.works = []);
	const index = works.findIndex((w) => w.workId === work.workId && w.parentSessionId === work.parentSessionId);
	if (index >= 0) {
		// Preserve historical ids internally; the public projection filters detach.
		work.taskIds = [...new Set([...works[index].taskIds, ...work.taskIds])];
		works[index] = work;
	} else works.push(work);
	return work;
}
export function bindWork(
	state: ProjectState,
	parentId: string,
	taskIds: string[],
	now: number,
	explicit?: string,
): string {
	const candidates = listWorks(state, parentId).filter((w) => w.taskIds.some((id) => taskIds.includes(id)));
	const existing = candidates.filter((w) => state.works?.some((saved) => saved.workId === w.workId));
	if (existing.length > 1 || (existing.length && candidates.length > 1))
		throw new CollabError("RELATION_CONFLICT", "Tasks already belong to different works.");
	const work = explicit ? findWork(state, parentId, explicit) : (existing[0] ?? candidates.at(-1));
	if (!work || (explicit && taskIds.some((id) => !work.taskIds.includes(id))))
		throw new CollabError("FORBIDDEN", "Work not found or task does not belong to it.");
	if (taskIds.length > 1)
		persist(state, { ...work, taskIds: [...new Set([...work.taskIds, ...taskIds])], updatedAt: now });
	return work.workId;
}
export function settleWork(state: ProjectState, wait: StoredCollabAwait, now: number, replyEntryId?: string): void {
	const id = wait.workId ?? wait.taskIds[0];
	const w = findWork(state, wait.parentSessionId, id);
	if (w) persist(state, { ...w, updatedAt: now, ...(replyEntryId ? { replyEntryId } : {}) });
}
export function appendTaskToWork(state: ProjectState, task: StoredTask, workId: string, now: number): void {
	const work = findWork(state, task.parentSessionId, workId);
	if (!work) throw new CollabError("FORBIDDEN", "Work unavailable.");
	persist(state, { ...work, taskIds: [...work.taskIds, task.taskId], updatedAt: now });
}
export function makeWait(
	state: ProjectState,
	parentId: string,
	taskIds: string[],
	followUp: CollabFollowUp,
	now: number,
	selectedLinks?: readonly string[],
	workId?: string,
): StoredCollabAwait {
	validateFollowUp(followUp);
	const waits = state.awaits ?? (state.awaits = []);
	if (waits.filter((w) => w.parentSessionId === parentId).length >= 16)
		throw new CollabError("LIMIT_REACHED", "Too many waits.");
	const id = workId ?? bindWork(state, parentId, taskIds, now);
	if (
		waits.some(
			(w) =>
				w.parentSessionId === parentId &&
				w.status !== "interrupted" &&
				(w.workId === id || w.taskIds.some((t) => taskIds.includes(t))),
		)
	)
		throw new CollabError("BUSY", "Work already has a wait; update it instead.");
	const wait: StoredCollabAwait = {
		waitId: randomUUID(),
		workId: id,
		parentSessionId: parentId,
		taskIds,
		objective: followUp.objective.trim(),
		...(followUp.handoff ? { handoff: followUp.handoff, used: 0 } : {}),
		...(selectedLinks ? { selectedLinks: [...new Set(selectedLinks)].sort() } : {}),
		status: "waiting",
		createdAt: now,
		updatedAt: now,
	};
	waits.push(wait);
	return wait;
}
export function claimNextTask(
	state: ProjectState,
	parentId: string,
	waitId: string,
	task: StoredTask,
	now: number,
): string {
	const wait = state.awaits?.find(
		(w) => w.waitId === waitId && w.parentSessionId === parentId && w.status === "resuming",
	);
	if (
		!wait ||
		!state.enabledParentIds?.includes(parentId) ||
		wait.nextTaskId ||
		(wait.used ?? 0) >= followupLimit(wait.handoff)
	)
		throw new CollabError("FORBIDDEN", "No remaining authorized follow-up.");
	if (
		!wait.taskIds.every((id) =>
			ownTasks(state, parentId).some((t) => t.taskId === id && !t.stopRequestedAt && t.status !== "stopped"),
		)
	)
		throw new CollabError("FORBIDDEN", "Original task unavailable.");
	if (wait.selectedLinks && !wait.selectedLinks.includes(task.linkId))
		throw new CollabError("FORBIDDEN", "Only the originally selected members may be used.");
	const id = wait.workId ?? wait.taskIds[0];
	appendTaskToWork(state, task, id, now);
	wait.nextTaskId = task.taskId;
	wait.updatedAt = now;
	return id;
}
