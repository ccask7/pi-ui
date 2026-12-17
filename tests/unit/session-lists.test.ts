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
		emit,
		refreshSessions: vi.fn(),
		invalidateSessionInfos: vi.fn(),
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
	return { client, list, emit, root, refresh: () => client.archiveSession(infos[4].path, false) };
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
