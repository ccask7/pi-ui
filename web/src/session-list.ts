import { normalizeCollabCwd } from "./collab-client";
import { normalizePathForCompare } from "./dir-browse";
import type { CollabLink, CollabTaskSummary, ConversationSummary, SessionSummary } from "./types";

type History = Record<string, SessionSummary[]>;
type Collaboration = Record<string, { links: CollabLink[]; tasks: CollabTaskSummary[] }>;

export interface SessionRow extends SessionSummary {
	cwd: string;
	conv?: ConversationSummary;
	running?: number;
	waiting?: number;
}

/** 协作入口只使用所属项目的历史，补入项目截断范围外的置顶项。 */
export function projectHistory(history: History, pins: SessionSummary[], cwd: string) {
	const key = normalizeCollabCwd(cwd);
	const rows = history[key] ?? [];
	const seen = new Set(rows.map((s) => normalizePathForCompare(s.path)));
	return rows.concat(
		pins.filter((s) => s.cwd && normalizeCollabCwd(s.cwd) === key && !seen.has(normalizePathForCompare(s.path))),
	);
}

export function sessionIdentity(cwd: string, sid: string) {
	return normalizeCollabCwd(cwd) + "\0" + sid;
}

export function sessionKey(row: SessionRow): string {
	if (row.sessionId) return "sid:" + sessionIdentity(row.cwd, row.sessionId);
	return row.path ? "file:" + normalizePathForCompare(row.path) : "conv:" + row.conv?.id;
}

export function switchPending(
	conv: ConversationSummary | undefined,
	path: string | undefined,
	sid: string | undefined,
	pendingConversationId?: string | null,
	pendingSessionPath?: string | null,
) {
	return !!(
		(pendingConversationId && pendingConversationId === conv?.id) ||
		(pendingSessionPath &&
			(pendingSessionPath === sid ||
				(path && normalizePathForCompare(pendingSessionPath) === normalizePathForCompare(path))))
	);
}

/** 反向切换或协作任务收尾时，原实例可能已被释放。已落盘的会话可按文件复用或重新打开。 */
export function switchTarget(conv?: ConversationSummary, path?: string, sessionId?: string, returning = false) {
	const byFile = returning || (conv?.lastRunKind === "collab" && conv.pendingHistorySince == null);
	if (conv && !(byFile && path && !conv.isSubagent && !conv.isEphemeral)) {
		return { type: "switch_conversation" as const, id: conv.id };
	}
	if (path) return { type: "switch_session" as const, path };
	if (sessionId) return { type: "switch_session" as const, path: "", sessionId };
}

/** 历史和置顶决定行的归属。运行实例只补充状态，以及尚未进入历史的新会话。 */
export function buildSessionList(input: {
	projectSessions: History;
	pinnedSessions: SessionSummary[];
	conversations: ConversationSummary[];
	collab?: Collaboration;
	currentCwd: string;
	currentFile: string | null;
	activeConversationId: string;
	fallbackTime: number;
}) {
	const { projectSessions, pinnedSessions, conversations, collab, currentCwd, currentFile, activeConversationId } =
		input;
	const bySid = new Map<string, SessionRow>();
	const byFile = new Map<string, SessionRow>();
	const rows: SessionRow[] = [];
	const pins: SessionRow[] = [];
	const projects = new Map<string, SessionRow[]>();
	const register = (row: SessionRow) => {
		if (row.sessionId) bySid.set(sessionIdentity(row.cwd, row.sessionId), row);
		if (row.path) byFile.set(normalizePathForCompare(row.path), row);
	};
	const findSession = (cwd: string, sid: string) => bySid.get(sessionIdentity(cwd, sid));
	const lookup = (cwd: string, sid: string | undefined, path: string) =>
		(sid && findSession(cwd, sid)) || (path ? byFile.get(normalizePathForCompare(path)) : undefined);
	const add = (s: SessionSummary, cwd: string) => {
		const found = lookup(cwd, s.sessionId, s.path);
		if (found) {
			if (!found.sessionId && s.sessionId) {
				found.sessionId = s.sessionId;
				register(found);
			}
			return found;
		}
		const row: SessionRow = { ...s, cwd, pinned: false };
		rows.push(row);
		register(row);
		return row;
	};
	for (const [cwd, history] of Object.entries(projectSessions)) {
		projects.set(normalizeCollabCwd(cwd), []);
		for (const s of history) add(s, cwd);
	}
	// 全局序列是置顶位置、操作和顺序的唯一依据。两路消息先后抵达时仍保留一行。
	for (const s of pinnedSessions) {
		const row = add(s, s.cwd || currentCwd);
		if (row.pinned) continue;
		row.pinned = true;
		if (s.cwd) row.cwd = s.cwd;
		pins.push(row);
	}
	for (const conv of conversations) {
		if (conv.isSubagent || conv.isEphemeral) continue;
		const path = conv.sessionFile ?? "";
		let row = lookup(conv.cwd, conv.sessionId, path);
		if (!row) {
			// 兼容不发送 pendingHistorySince 的旧服务端，限于首发窗口。
			const firstRound =
				conv.pendingHistorySince === undefined &&
				conv.id === activeConversationId &&
				(conv.messageCount === 0 || (conv.messageCount === 1 && conv.isStreaming));
			if (path && conv.pendingHistorySince == null && !firstRound) continue;
			row = add(
				{
					path,
					sessionId: conv.sessionId,
					firstMessage: conv.title,
					messageCount: conv.messageCount,
					modified: conv.pendingHistorySince ?? conv.lastRunAt ?? input.fallbackTime,
				},
				conv.cwd,
			);
		}
		if (!row.sessionId && conv.sessionId) {
			row.sessionId = conv.sessionId;
			register(row);
		}
		row.conv = conv;
	}
	const current =
		(currentFile ? byFile.get(normalizePathForCompare(currentFile)) : undefined) ??
		rows.find((r) => r.conv?.id === activeConversationId);
	let selectedRoot = current;
	const hidden = new Set<SessionRow>();
	for (const [cwd, state] of Object.entries(collab ?? {})) {
		const latest = new Map<string, CollabTaskSummary>();
		for (const task of state.tasks) {
			const prev = latest.get(task.linkId);
			if (!prev || task.createdAt > prev.createdAt) latest.set(task.linkId, task);
		}
		for (const link of state.links) {
			const parent = findSession(cwd, link.parentSessionId);
			if (!parent) continue;
			const child = findSession(cwd, link.childSessionId);
			if (child) {
				hidden.add(child);
				if (child === current) selectedRoot = parent;
			}
			const task = latest.get(link.linkId);
			if (task?.status !== "running" && task?.status !== "starting") continue;
			parent.running = (parent.running ?? 0) + 1;
			if (task.pending === "approval" || task.pending === "question") parent.waiting = (parent.waiting ?? 0) + 1;
		}
	}
	for (const row of rows) {
		if (row.pinned || hidden.has(row)) continue;
		const key = normalizeCollabCwd(row.cwd);
		const group = projects.get(key) ?? [];
		group.push(row);
		projects.set(key, group);
	}
	for (const group of projects.values()) group.sort((a, b) => b.modified - a.modified);
	return { projects, pins: pins.filter((r) => !hidden.has(r)), findSession, current, selectedRoot };
}

export function sessionPreview(rows: SessionRow[], all: boolean, selected?: SessionRow) {
	const limit = 5;
	const extra = rows.length - limit;
	if (all || extra <= 0) return { shown: rows, extra };
	const shown = rows.slice(0, limit);
	if (selected && !shown.includes(selected) && rows.includes(selected)) shown[limit - 1] = selected;
	return { shown, extra };
}
