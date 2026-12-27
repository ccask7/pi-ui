import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatState } from "./use-chat";
import { normalizeCollabCwd, type CollabAckMsg } from "./collab-client";
import { projectHistory } from "./session-list";
import type {
	CollabCommand,
	CollabLink,
	CollabTaskSummary,
	ConversationSummary,
	SessionSummary,
	UiMessage,
} from "./types";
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
	kind: "result" | "member";
}
interface ReplyRef {
	entryId: string;
	preview: string;
}
interface CollabDraft {
	choices: Choice[];
	reply?: ReplyRef;
}

/** Only settled replies are candidates. Keep a small preview, never a copy of the transcript. */
export function lastCompletedReply(messages: UiMessage[] = []): ReplyRef | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "assistant" || m.stopReason !== "stop" || m.content.some((b) => b.type === "toolCall")) continue;
		for (const block of m.content) {
			if (block.type !== "text" || typeof block.text !== "string" || !block.text.trim()) continue;
			// Do not substitute an older reply while the visible one lacks an entry ID.
			if (!m.entryId) return;
			const text = block.text.trim();
			return { entryId: m.entryId, preview: text.length > 320 ? text.slice(0, 320) + "…" : text };
		}
	}
}

export interface CollabComposer extends CollabDraft {
	members: Member[];
	panelOpen: boolean;
	request: CollabRequest;
	setReply: (reply?: ReplyRef) => void;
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
	const enabled = !!plugin;
	const quoteByDefault = plugin?.settingsValues?.quoteLastReply === true;
	const messages = chat.state?.messages;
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
	const members = useMemo(() => memberList(sid, state, history, live), [sid, state, history, live]);
	const available = !!sid && !temporary && !hidden && (enabled || members.length > 0 || !!parentLink);
	const open = available && !parentLink && openFor === scope;
	const choices = drafts[scope]?.choices ?? EMPTY;
	const reply = drafts[scope]?.reply;
	const setReply = useCallback(
		(value?: ReplyRef) => {
			setDrafts((prev) => {
				const draft = prev[scope];
				if (draft?.choices[0]?.kind !== "member") return prev;
				return { ...prev, [scope]: { ...draft, reply: value } };
			});
		},
		[scope],
	);
	const add = useCallback(
		(item: Choice) => {
			if (choices.length && choices[0].kind !== item.kind) {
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
				// Apply the plugin preference just once, even if the user then unchecks it.
				const pinned = !draft && item.kind === "member" && quoteByDefault ? lastCompletedReply(messages) : draft?.reply;
				return { ...prev, [scope]: { choices: [...group, item], reply: pinned } };
			});
			focusComposer();
		},
		[scope, choices, notice, t, quoteByDefault, messages],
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
						reply,
						setReply,
						add,
						remove,
					}
				: undefined,
		[hidden, sid, parentLink, choices, reply, setReply, enabled, members, request, add, remove, open],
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
				// An open panel shows these changes in place. Do not cover the chat with duplicate notices.
				if (open && key === project && task.parentSessionId === sid && task.status === "succeeded") continue;
				if (needsReply(task) && !needsReply(prev))
					notice(
						"warning",
						t("collabAlert", {
							name: task.title,
							status: t(task.pending === "approval" ? "collabPendingApproval" : "collabPendingQuestion"),
						}),
					);
				if (isActiveTask(task) || task.status === "stopped") continue;
				const ok = task.status === "succeeded";
				notice(
					ok ? "info" : "warning",
					t("collabAlert", {
						name: task.title,
						status: t(
							ok ? "collabTaskSucceeded" : task.status === "failed" ? "collabTaskFailed" : "collabTaskInterrupted",
						),
					}),
				);
			}
		}
	}, [chat.collab, notice, t, open, key, sid]);
	return {
		available,
		enabled,
		open,
		members,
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
