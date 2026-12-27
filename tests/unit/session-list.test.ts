import { expect, it } from "vitest";
import {
	buildSessionList,
	projectHistory,
	sessionPreview,
	switchPending,
	switchTarget,
} from "../../web/src/session-list.js";
import { chatReducer, initialChatState } from "../../web/src/use-chat.js";

const file = "D:/Sessions/a.jsonl";
const row = { path: file, sessionId: "a", modified: 10, firstMessage: "A", messageCount: 2 };
const conv = {
	cwd: "D:/P",
	id: "ca",
	title: "A",
	sessionId: "a",
	sessionFile: file,
	messageCount: 2,
	isStreaming: false,
	isSubagent: false,
};
const base = {
	projectSessions: { "d:/p": [] },
	pinnedSessions: [],
	conversations: [conv],
	currentCwd: "D:/P",
	currentFile: file,
	activeConversationId: "ca",
	fallbackTime: 99,
};

it("scopes both history responses to the originating directory, including delayed and empty replies", () => {
	let chat = chatReducer(initialChatState(), { type: "project_sessions", path: "D:/Q", sessions: [] });
	chat = chatReducer(chat, { type: "sessions", path: "D:\\P\\", sessions: [row] });
	expect(chat.projectSessions).toEqual({ "d:/p": [row], "d:/q": [] });
	expect(chatReducer(chat, { type: "sessions", sessions: [] })).toBe(chat);
	expect(projectHistory(chat.projectSessions, [{ ...row, cwd: "D:/P" }], "D:/Q")).toEqual([]);
});

it("keeps the creation time until history takes over and never promotes a persisted, missing row", () => {
	const live = { ...conv, messageCount: 4, pendingHistorySince: 11 };
	const draft = buildSessionList({ ...base, conversations: [live] });
	expect(draft.current?.modified).toBe(11);
	const persisted = buildSessionList({ ...base, projectSessions: { "d:/p": [row] }, conversations: [live] });
	expect(persisted.projects.get("d:/p")).toEqual([persisted.current]);
	expect(persisted.current?.modified).toBe(10);
	for (const messageCount of [0, 1, 4]) {
		const archived = { ...conv, pendingHistorySince: null, messageCount, isStreaming: true };
		expect(buildSessionList({ ...base, conversations: [archived] }).projects.get("d:/p")).toEqual([]);
	}
});

it("matches a path-only summary and scopes duplicate SDK IDs to their own projects", () => {
	const copy = { ...row, path: "D:/Sessions/b.jsonl" };
	const result = buildSessionList({
		...base,
		projectSessions: { "D:/P": [{ ...row, sessionId: undefined, path: "d:\\sessions\\A.jsonl" }], "D:/Q": [copy] },
		pinnedSessions: [{ ...row, cwd: "D:/P" }],
	});
	expect(result.pins).toEqual([result.current]);
	expect(result.current?.conv).toBe(conv);
	expect(result.projects.get("d:/p")).toEqual([]);
	expect(result.projects.get("d:/q")?.[0]?.path).toBe(copy.path);
	expect(result.projects.get("d:/q")?.[0]?.conv).toBeUndefined();
	expect(switchPending(conv, file, row.sessionId, null, "d:\\sessions\\A.jsonl")).toBe(true);
});

it("opens a saved collaboration tab by file even if its runtime was just released", () => {
	const member = { ...conv, lastRunKind: "collab" as const, pendingHistorySince: null };
	expect(switchTarget(member, file, row.sessionId)).toEqual({ type: "switch_session", path: file });
	for (const live of [conv, { ...member, pendingHistorySince: 10 }, { ...member, isSubagent: true }]) {
		expect(switchTarget(live, file, row.sessionId)).toEqual({ type: "switch_conversation", id: conv.id });
	}
});

it("applies the five-row limit once across all projects and preserves the selected pin", () => {
	const pinnedSessions = Array.from({ length: 7 }, (_, i) => ({
		...row,
		sessionId: String(i),
		path: String(i),
		cwd: i % 2 ? "D:/P" : "D:/Q",
	}));
	const list = buildSessionList({ ...base, pinnedSessions, currentFile: "6" });
	expect(sessionPreview(list.pins, false, list.selectedRoot).shown.map((r) => r.path)).toEqual([
		"0",
		"1",
		"2",
		"3",
		"6",
	]);
	expect(sessionPreview(list.pins, true, list.selectedRoot).shown.map((r) => r.path)).toEqual(
		pinnedSessions.map((r) => r.path),
	);
});
