import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function writeSessionFile(root: string, id: string, modified: number, name = id) {
	const path = resolve(root, `${id}.jsonl`);
	const timestamp = new Date(modified).toISOString();
	const entries = [
		{ type: "session", version: 3, id, timestamp, cwd: root },
		{ type: "session_info", id: `${id}-info`, parentId: null, timestamp, name },
		{
			type: "message",
			id: `${id}-msg`,
			parentId: null,
			timestamp,
			message: { role: "user", content: `hello ${id}`, timestamp: modified },
		},
	];
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	// 固定文件 mtime，便于验证外部修改后按 mtime 只重读目标文件。
	utimesSync(path, new Date(1_600_000_000_000 + modified), new Date(1_600_000_000_000 + modified));
	return path;
}

function memoryStores(archives: string[], pins: [string, number][]) {
	const archiveSet = new Set(archives.map((path) => resolve(path)));
	const pinMap = new Map(pins.map(([path, at]) => [resolve(path), at]));
	return {
		archiveSet,
		pinMap,
		archives: {
			paths: () => new Set(archiveSet),
			set: (path: string, archived: boolean) => {
				const abs = resolve(path);
				if (archived) archiveSet.add(abs);
				else archiveSet.delete(abs);
			},
			has: (path: string) => archiveSet.has(resolve(path)),
		},
		pins: {
			entries: () => new Map(pinMap),
			set: (path: string, pinned: boolean) => {
				const abs = resolve(path);
				if (pinned) pinMap.set(abs, Date.now());
				else pinMap.delete(abs);
			},
		},
	};
}

function fixture(hasArchives: boolean, hasPins: boolean) {
	const root = mkdtempSync(join(tmpdir(), "piweb-session-lists-"));
	tempRoots.push(root);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
	const ids = ["A", "B", "C", "D", "other"];
	const paths: Record<string, string> = {};
	const infos = ids.map((id, i) => {
		const path = writeSessionFile(root, id, (i + 1) * 1000);
		paths[id] = path;
		return {
			path,
			id,
			cwd: root,
			name: id,
			created: new Date(0),
			modified: new Date((i + 1) * 1000),
			messageCount: 1,
			firstMessage: `hello ${id}`,
			allMessagesText: `hello ${id}`,
		};
	});
	const stores = memoryStores(
		hasArchives ? [paths.A, paths.B] : [],
		hasPins
			? [
					[paths.C, 2],
					[paths.D, 1],
				]
			: [],
	);
	const emit = vi.fn();
	const client: ClientSession = Object.assign(Object.create(ClientSession.prototype), {
		agentDir: root,
		cwd: root,
		convs: new Map(),
		activeId: "active",
		projectSessionsRequested: new Set(),
		sessionReads: new Map(),
		sessionsRequested: false,
		emit,
		sessionArchives: stores.archives,
		sessionPins: stores.pins,
	}) as ClientSession;
	return { client, emit, root, infos, paths, stores };
}

it.each([
	[false, false],
	[true, false],
	[false, true],
	[true, true],
])("refreshes archives (%s) and pins (%s) from targeted summaries without a full scan", async (archives, pins) => {
	const { client, emit, paths, root } = fixture(archives, pins);
	const listAll = vi.spyOn(SessionManager, "listAll");
	const list = vi.spyOn(SessionManager, "list");
	await client["refreshSavedSessions"]("both");
	expect(listAll).not.toHaveBeenCalled();
	expect(list).not.toHaveBeenCalled();
	expect(emit).toHaveBeenCalledTimes(2);
	expect(emit).toHaveBeenCalledWith({
		type: "archived_sessions",
		sessions: archives
			? [
					{ path: paths.B, name: "B", firstMessage: "hello B" },
					{ path: paths.A, name: "A", firstMessage: "hello A" },
				].map((row) => expect.objectContaining({ ...row, cwd: root }))
			: [],
	});
	expect(emit).toHaveBeenCalledWith({
		type: "pinned_sessions",
		sessions: pins
			? [
					{ path: paths.C, name: "C" },
					{ path: paths.D, name: "D" },
				].map((row) => expect.objectContaining({ ...row, pinned: true, cwd: root }))
			: [],
	});
});

it("archive/restore reuses cached summaries instead of rescanning even after TTL expiry", async () => {
	const { client, emit, paths, root } = fixture(false, false);
	const list = vi.spyOn(SessionManager, "list");
	const listAll = vi.spyOn(SessionManager, "listAll");
	await client.refreshSessions();
	expect(list).toHaveBeenCalledTimes(1);
	emit.mockClear();
	list.mockClear();
	listAll.mockClear();
	// 模拟 3s TTL 已过期：仅保留轻量摘要缓存，不应重新扫盘。
	client["sessionInfosCache"] = null;

	await client.archiveSession(paths.A, true);
	expect(list).not.toHaveBeenCalled();
	expect(listAll).not.toHaveBeenCalled();
	expect(emit).toHaveBeenCalledWith(
		expect.objectContaining({
			type: "sessions",
			sessions: expect.not.arrayContaining([expect.objectContaining({ path: paths.A })]),
		}),
	);
	expect(emit).toHaveBeenCalledWith({
		type: "archived_sessions",
		sessions: [expect.objectContaining({ path: paths.A, name: "A", cwd: root })],
	});

	emit.mockClear();
	await client.archiveSession(paths.A, false);
	expect(list).not.toHaveBeenCalled();
	expect(listAll).not.toHaveBeenCalled();
	expect(emit).toHaveBeenCalledWith(
		expect.objectContaining({
			type: "sessions",
			sessions: expect.arrayContaining([expect.objectContaining({ path: paths.A, name: "A" })]),
		}),
	);
	expect(emit).toHaveBeenCalledWith({ type: "archived_sessions", sessions: [] });
});

it("opens archived sessions with only targeted reads and picks up another client's new archive", async () => {
	const { client, emit, root, paths, stores } = fixture(false, false);
	await client.refreshSessions();
	emit.mockClear();
	const list = vi.spyOn(SessionManager, "list");
	const listAll = vi.spyOn(SessionManager, "listAll");

	// 另一个客户端直接写入归档侧车：已缓存摘要无需重读，未缓存的新路径只读该文件。
	const externalPath = writeSessionFile(root, "external", 9000, "外部归档");
	stores.archiveSet.add(resolve(paths.A));
	stores.archiveSet.add(resolve(externalPath));
	const before = readFileSync(externalPath, "utf8");
	await client.refreshArchivedSessions();
	expect(list).not.toHaveBeenCalled();
	expect(listAll).not.toHaveBeenCalled();
	expect(emit).toHaveBeenCalledWith({
		type: "archived_sessions",
		sessions: [
			expect.objectContaining({ path: externalPath, name: "外部归档", firstMessage: "hello external", cwd: root }),
			expect.objectContaining({ path: paths.A, name: "A" }),
		],
	});
	// 只读解析，不改写目标 transcript。
	expect(readFileSync(externalPath, "utf8")).toBe(before);

	// 外部修改已归档文件（重命名 + 新消息）时，只重读该文件并更新摘要。
	const changed = [
		{ type: "session", version: 3, id: "A", timestamp: new Date(1000).toISOString(), cwd: root },
		{ type: "session_info", id: "A-info", parentId: null, timestamp: new Date(2000).toISOString(), name: "改名后" },
		{
			type: "message",
			id: "A-msg",
			parentId: null,
			timestamp: new Date(2000).toISOString(),
			message: { role: "user", content: "changed", timestamp: 2000 },
		},
	];
	writeFileSync(paths.A, `${changed.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	emit.mockClear();
	await client.refreshArchivedSessions();
	expect(list).not.toHaveBeenCalled();
	expect(listAll).not.toHaveBeenCalled();
	expect(emit).toHaveBeenCalledWith({
		type: "archived_sessions",
		sessions: expect.arrayContaining([
			expect.objectContaining({ path: paths.A, name: "改名后", firstMessage: "changed" }),
		]),
	});

	// 已不存在的归档路径直接忽略，不报错也不阻塞其他条目。
	stores.archiveSet.add(resolve(root, "missing.jsonl"));
	emit.mockClear();
	await client.refreshArchivedSessions();
	expect(emit).toHaveBeenCalledWith({
		type: "archived_sessions",
		sessions: expect.not.arrayContaining([expect.objectContaining({ path: resolve(root, "missing.jsonl") })]),
	});
});

it("coalesces rapid unarchive + pin restore into one metadata refresh in order", async () => {
	const { client, emit, paths } = fixture(false, false);
	await client.refreshSessions();
	client["sessionArchives"].set(paths.A, true);
	// 重新加载归档列表，模拟用户打开撤销前的状态。
	await client.archiveSession(paths.A, true);
	emit.mockClear();
	const list = vi.spyOn(SessionManager, "list");
	const listAll = vi.spyOn(SessionManager, "listAll");
	const pathsSpy = vi.spyOn(client["sessionArchives"], "paths");
	const entriesSpy = vi.spyOn(client["sessionPins"], "entries");

	// LeftPanel 撤销置顶会话时连续发送两条消息，应在同一轮刷新中合并。
	const restore = client.archiveSession(paths.A, false);
	const pin = client.pinSession(paths.A, true);
	await Promise.all([restore, pin]);
	expect(list).not.toHaveBeenCalled();
	expect(listAll).not.toHaveBeenCalled();
	expect(pathsSpy).toHaveBeenCalledTimes(2);
	expect(entriesSpy).toHaveBeenCalledTimes(2);
	expect(emit.mock.calls.map(([event]) => event.type)).toEqual(["sessions", "archived_sessions", "pinned_sessions"]);
	expect(emit).toHaveBeenCalledWith({ type: "archived_sessions", sessions: [] });
	expect(emit).toHaveBeenCalledWith({
		type: "pinned_sessions",
		sessions: [expect.objectContaining({ path: paths.A, pinned: true })],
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

it("does not republish stale data when invalidation overtakes a pending read", async () => {
	const { client, infos, root, emit } = fixture(false, false);
	let finish!: (rows: typeof infos) => void;
	const old = new Promise<typeof infos>((resolvePromise) => {
		finish = resolvePromise;
	});
	const list = vi.spyOn(SessionManager, "list").mockReturnValueOnce(old).mockResolvedValue([]);
	const first = client.refreshProjectSessions(root);
	client["invalidateSessionInfos"]();
	const second = client.refreshProjectSessions(root);
	await second;
	finish(infos);
	await first;
	expect(list).toHaveBeenCalledTimes(2);
	const rows = emit.mock.calls.filter(([m]) => m.type === "project_sessions").map(([m]) => m.sessions);
	expect(rows.every((row) => row.length === 0)).toBe(true);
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
