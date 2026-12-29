import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatState } from "./use-chat";
import { normalizeCollabCwd, type CollabAckMsg } from "./collab-client";
import { projectHistory } from "./session-list";
import type { CollabCommand, CollabLink, CollabTaskSummary, ConversationSummary, SessionSummary } from "./types";
import { cleanSessionTitle } from "./session-title";
import { useT } from "./i18n";
import { focusComposer } from "./composer-bridge";

export type CollabRequest = (command: CollabCommand) => Promise<CollabAckMsg>;
export interface Member {
	link: CollabLink;
	name: string;
	tasks: CollabTaskSummary[];
	live?: ConversationSummary;
	path?: string;
}
export interface Choice {
	id: string;
	name: string;
	kind: "result" | "member" | "work";
}
interface CollabDraft {
	choices: Choice[];
}
export interface CollabComposer extends CollabDraft {
	members: Member[];
	panelOpen: boolean;
	request: CollabRequest;
	add: (item: Choice) => void;
	remove: (ids: string[]) => void;
}
export function isActiveTask(task?: CollabTaskSummary) {
	return task?.status === "running" || task?.status === "starting";
}
export function canSteerTask(task?: CollabTaskSummary) {
	return task?.status === "running";
}
export function needsReply(task?: CollabTaskSummary) {
	return isActiveTask(task) && (task?.pending === "approval" || task?.pending === "question");
}
export function memberList(
	parent: string,
	state: ChatState["collab"][string] | undefined,
	history: SessionSummary[],
	live: ConversationSummary[],
): Member[] {
	if (!state || !parent) return [];
	const tasks = new Map<string, CollabTaskSummary[]>();
	for (const task of state.tasks) {
		if (task.parentSessionId !== parent) continue;
		const group = tasks.get(task.linkId) ?? [];
		group.push(task);
		tasks.set(task.linkId, group);
	}
	return state.links
		.filter((l) => l.parentSessionId === parent)
		.map((link) => {
			const id = link.childSessionId;
			const conv = live.find((c) => c.sessionId === id);
			const row = history.find((s) => s.sessionId === id);
			const runs = (tasks.get(link.linkId) ?? []).reverse().sort((a, b) => b.createdAt - a.createdAt);
			const name =
				row?.name || conv?.title || cleanSessionTitle(row?.firstMessage ?? "") || runs.at(-1)?.title || id.slice(0, 8);
			return { link, name, tasks: runs, live: conv, path: row?.path || conv?.sessionFile || undefined };
		})
		.sort(
			(a, b) =>
				Number(needsReply(b.tasks[0])) - Number(needsReply(a.tasks[0])) ||
				Number(isActiveTask(b.tasks[0])) - Number(isActiveTask(a.tasks[0])) ||
				(b.tasks[0]?.createdAt ?? b.link.createdAt) - (a.tasks[0]?.createdAt ?? a.link.createdAt),
		);
}

type Notice = (level: "info" | "error" | "warning", text: string) => void;
export function useCollabWorkspace(chat: ChatState, request: CollabRequest, notice: Notice, hidden: boolean) {
	const t = useT();
	const cwd = chat.state?.cwd ?? "";
	const key = normalizeCollabCwd(cwd);
	const sid = chat.state?.sessionId ?? "";
	const state = chat.collab[key];
	const parentLink = state?.links.find((l) => l.childSessionId === sid);
	const plugin = chat.plugins.find((p) => p.id === "session-collab" && p.active === true);
	const pluginActive = !!plugin;
	const enabled = pluginActive && !!state?.enabledParentIds?.includes(sid);
	const known = Array.isArray(state?.enabledParentIds);
	const temporary =
		chat.state?.isEphemeral || chat.conversations.find((c) => c.id === chat.activeConversationId)?.isSubagent;
	const scope = JSON.stringify([key, sid]);
	const [openFor, setOpenFor] = useState("");
	const [drafts, setDrafts] = useState<Record<string, CollabDraft>>({});
	const history = useMemo(
		() => projectHistory(chat.projectSessions, chat.pinnedSessions, key),
		[chat.pinnedSessions, chat.projectSessions, key],
	);
	const live = useMemo(
		() => chat.conversations.filter((c) => normalizeCollabCwd(c.cwd) === key),
		[chat.conversations, key],
	);
	const members = useMemo(
		() => (enabled || state?.links.some((l) => l.parentSessionId === sid) ? memberList(sid, state, history, live) : []),
		[sid, state, history, live, enabled],
	);
	const available = !!sid && !temporary && !hidden && (pluginActive || members.length > 0 || !!parentLink);
	const open = available && !parentLink && openFor === scope;
	const draftChoices = drafts[scope]?.choices ?? EMPTY;
	const choices = useMemo(
		() =>
			enabled || !draftChoices.some((c) => c.kind !== "result")
				? draftChoices
				: draftChoices.filter((c) => c.kind === "result"),
		[draftChoices, enabled],
	);
	useEffect(() => {
		if (!known || enabled) return;
		setDrafts((old) => {
			const draft = old[scope];
			if (!draft?.choices.some((c) => c.kind !== "result")) return old;
			return { ...old, [scope]: { choices: draft.choices.filter((c) => c.kind !== "member") } };
		});
	}, [scope, enabled, known]);
	const add = useCallback(
		(item: Choice) => {
			if (item.kind !== "result" && !enabled) return;
			if (choices.length && (choices[0].kind !== item.kind || item.kind === "work")) {
				notice("warning", t("collabMixed"));
				return;
			}
			if (choices.length >= 8) {
				notice("warning", t("collabLimit"));
				return;
			}
			setDrafts((prev) => {
				const draft = prev[scope];
				const group = draft?.choices ?? EMPTY;
				if (group.some((c) => c.id === item.id) || group.length >= 8 || (group.length && group[0].kind !== item.kind))
					return prev;
				return { ...prev, [scope]: { choices: [...group, item] } };
			});
			focusComposer();
		},
		[scope, choices, notice, t, enabled],
	);
	const remove = useCallback(
		(ids: string[]) => {
			setDrafts((prev) => {
				const draft = prev[scope];
				if (!draft || !ids.length) return prev;
				const remaining = draft.choices.filter((c) => !ids.includes(c.id));
				if (remaining.length) return { ...prev, [scope]: { ...draft, choices: remaining } };
				const next = { ...prev };
				delete next[scope];
				return next;
			});
		},
		[scope],
	);
	const composer = useMemo<CollabComposer | undefined>(
		() =>
			!hidden && sid && !parentLink && (choices.length || (enabled && members.length))
				? {
						members: enabled ? members : [],
						panelOpen: open,
						request,
						choices,
						add,
						remove,
					}
				: undefined,
		[hidden, sid, parentLink, choices, enabled, members, request, add, remove, open],
	);

	// Report transitions only. A restored snapshot is history, not a new completion.
	const previous = useRef(chat.collab);
	useEffect(() => {
		const old = previous.current;
		previous.current = chat.collab;
		for (const [project, st] of Object.entries(chat.collab)) {
			if (!old[project] || old[project] === st) continue;
			const before = new Map(old[project].tasks.map((task) => [task.taskId, task]));
			for (const task of st.tasks) {
				const prev = before.get(task.taskId);
				if (!isActiveTask(prev)) continue;
				// Successful tasks appear in the parent transcript. Avoid a duplicate toast.
				if (task.status === "succeeded") {
					if (task.attention)
						notice(
							"warning",
							t("collabAlert", {
								name: task.title,
								status: t(task.attention === "finding" ? "collabFinding" : "collabNeedsReview"),
							}),
						);
					continue;
				}
				if (needsReply(task) && !needsReply(prev))
					notice(
						"warning",
						t("collabAlert", {
							name: task.title,
							status: t(task.pending === "approval" ? "collabPendingApproval" : "collabPendingQuestion"),
						}),
					);
				if (isActiveTask(task) || task.status === "stopped") continue;
				notice(
					"warning",
					t("collabAlert", {
						name: task.title,
						status: t(task.status === "failed" ? "collabTaskFailed" : "collabTaskInterrupted"),
					}),
				);
			}
		}
	}, [chat.collab, notice, t, key, sid]);
	return {
		available,
		enabled,
		pluginActive,
		known,
		conversationId: chat.activeConversationId,
		mainBusy: !!(
			chat.state?.isStreaming ||
			chat.state?.compaction ||
			chat.state?.retry ||
			chat.state?.pendingQuestion ||
			chat.state?.pendingApproval ||
			chat.state?.queue?.steering.length ||
			chat.state?.queue?.followUp.length ||
			state?.awaits?.some((w) => w.parentSessionId === sid && w.status === "resuming")
		),
		open,
		members,
		awaits: (state?.awaits ?? []).filter((w) => w.parentSessionId === sid),
		composer,
		parentLink,
		history,
		choices,
		add,
		revision: state?.revision,
		toggle: () => setOpenFor(open ? "" : scope),
		scope,
	};
}
const EMPTY: Choice[] = [];
