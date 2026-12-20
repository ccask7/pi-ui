import { resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function fixture(hasArchives: boolean, hasPins: boolean) {
	const root = resolve("fixture-sessions");
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
	const infos = ["A", "B", "C", "D", "other"].map((id, i) => ({
		path: resolve(root, id),
		id,
		cwd: root,
		name: id,
		created: new Date(0),
		modified: new Date(i),
		messageCount: 1,
		firstMessage: id,
		allMessagesText: id,
	}));
	const list = vi.spyOn(SessionManager, "listAll").mockResolvedValue(infos);
	const emit = vi.fn();
	const client: ClientSession = Object.assign(Object.create(ClientSession.prototype), {
		agentDir: root,
		cwd: root,
		projectSessionsRequested: new Set(),
		sessionReads: new Map(),
		emit,
		refreshSessions: vi.fn(),
		sessionArchives: { paths: () => new Set(hasArchives ? [infos[0].path, infos[1].path] : []), set: vi.fn() },
		sessionPins: {
			entries: () =>
				new Map(
					hasPins
						? [
								[infos[2].path, 2],
								[infos[3].path, 1],
							]
						: [],
				),
			set: vi.fn(),
		},
	});
	return { client, list, infos, emit, root, refresh: () => client.archiveSession(infos[4].path, false) };
}

it.each([
	[false, false],
	[true, false],
	[false, true],
	[true, true],
])("refreshes archives (%s) and pins (%s) with at most one scan per operation", async (archives, pins) => {
	const { list, emit, refresh, root } = fixture(archives, pins);
	await refresh();
	expect(list).toHaveBeenCalledTimes(archives || pins ? 1 : 0);
	if (archives || pins) expect(list).toHaveBeenCalledWith(root);
	expect(emit).toHaveBeenCalledTimes(2);
	expect(emit).toHaveBeenCalledWith({
		type: "archived_sessions",
		sessions: archives ? ["B", "A"].map((name) => expect.objectContaining({ name, cwd: root })) : [],
	});
	expect(emit).toHaveBeenCalledWith({
		type: "pinned_sessions",
		sessions: pins ? ["C", "D"].map((name) => expect.objectContaining({ name, pinned: true })) : [],
	});
});

it("keeps an old search hit in the 200 displayed sessions until archived", () => {
	const { client, infos, root } = fixture(false, false);
	const current = infos[0].path;
	Object.assign(client, { activeId: "active", convs: new Map([["active", { session: { sessionFile: current } }]]) });
	const rows = Array.from({ length: 205 }, (_, i) => ({
		...infos[0],
		path: i ? resolve(root, String(i)) : current,
		modified: new Date(i),
	}));
	const list = (archives = new Set<string>()) => client["listSessions"](rows, archives, new Map()).map((s) => s.path);
	expect(list()).toHaveLength(200);
	expect(list().at(-1)).toBe(current);
	expect(list(new Set([current]))).not.toContain(current);
	expect(
		client["listSessions"]([infos[0], { ...infos[1], parentSessionPath: current }], new Set(), new Map()).map(
			(s) => s.path,
		),
	).toContain(current);
});

it("refreshes either list independently and retries after a failed read", async () => {
	const { client, list, emit, refresh } = fixture(true, true);
	list.mockRejectedValueOnce(new Error("read failed"));
	await refresh();
	expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
	emit.mockClear();
	await client.refreshArchivedSessions();
	await client.refreshPinnedSessions();
	expect(emit.mock.calls.map(([event]) => event.type)).toEqual(["archived_sessions", "pinned_sessions"]);
	expect(list).toHaveBeenCalledTimes(3);
});

it("shares a pending read per project and clears failed reads for retry", async () => {
	const { client, infos, root, emit } = fixture(false, false);
	const list = vi.spyOn(SessionManager, "list").mockRejectedValueOnce(new Error("failed")).mockResolvedValue(infos);
	await Promise.all([client.refreshProjectSessions(root), client.refreshProjectSessions(root)]);
	expect(list).toHaveBeenCalledTimes(1);
	expect(emit).toHaveBeenCalledWith({ type: "project_sessions", path: root, sessions: [] });
	await Promise.all([client.refreshProjectSessions(root), client.refreshProjectSessions("other")]);
	expect(list).toHaveBeenCalledTimes(3);
	expect(list).toHaveBeenCalledWith(root, root);
	expect(list).toHaveBeenCalledWith("other", root);
});

it("does not republish stale data when a mutation overtakes a pending read", async () => {
	const { client, infos, root, emit, refresh } = fixture(false, false);
	let finish!: (rows: typeof infos) => void;
	const old = new Promise<typeof infos>((resolve) => {
		finish = resolve;
	});
	const list = vi.spyOn(SessionManager, "list").mockReturnValueOnce(old).mockResolvedValue([]);
	const first = client.refreshProjectSessions(root);
	await refresh();
	await client.refreshProjectSessions(root);
	finish(infos);
	await first;
	await client.refreshProjectSessions(root);
	expect(list).toHaveBeenCalledTimes(2);
	expect(emit.mock.calls.filter(([m]) => m.type === "project_sessions").map(([m]) => m.sessions)).toEqual([[], [], []]);
});

it("shares archive and pin metadata across one refresh, keeping both active project events", async () => {
	const { client, infos, root, emit } = fixture(true, true);
	const list = vi.spyOn(SessionManager, "list").mockResolvedValue(infos);
	const pins = vi.spyOn(client["sessionPins"], "entries");
	const archives = vi.spyOn(client["sessionArchives"], "paths");
	client["projectSessionsRequested"].add(root).add("other");
	await ClientSession.prototype.refreshSessions.call(client);
	expect(list).toHaveBeenCalledTimes(2);
	expect(pins).toHaveBeenCalledOnce();
	expect(archives).toHaveBeenCalledOnce();
	expect(emit.mock.calls.map(([m]) => m.type)).toEqual(["sessions", "project_sessions", "project_sessions"]);
	const sessions = emit.mock.calls[0][0].sessions;
	expect(emit.mock.calls[1][0].sessions).toBe(sessions);
	expect(sessions).toMatchObject([
		{ name: "other", pinned: false },
		{ name: "D", pinned: true },
		{ name: "C", pinned: true },
	]);
});
