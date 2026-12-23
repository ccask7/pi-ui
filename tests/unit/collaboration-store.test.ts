import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollabStore, projectKeyOf, normalizeProjectCwd } from "../../server/collaboration/store.js";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "collab-store-"));
}

describe("collaboration store", () => {
	it("normalizes cwd and derives stable project keys", () => {
		const a = normalizeProjectCwd("D:\\Work\\Demo\\");
		const b = normalizeProjectCwd("d:/work/demo");
		expect(a).toBe(b);
		expect(projectKeyOf("D:\\Work\\Demo")).toBe(projectKeyOf("d:/work/demo/"));
		expect(projectKeyOf("D:\\Work\\Demo")).not.toContain(":");
	});

	it("persists relations/tasks atomically with monotonic revision", async () => {
		const dir = tempDir();
		try {
			const store = new CollabStore({ dataDir: dir });
			const cwd = join(dir, "project");
			const r1 = await store.mutate(cwd, (draft) => {
				draft.links.push({
					linkId: "l1",
					parentSessionId: "s-parent",
					childSessionId: "s-child",
					createdAt: 1,
				});
				return { changed: true, result: "ok" };
			});
			expect(r1.revision).toBe(1);
			const r2 = await store.mutate(cwd, (draft) => {
				if (draft.links.length === 0) return { changed: false, result: "none" };
				return { changed: false, result: "noop" };
			});
			expect(r2.revision).toBe(1);
			const raw = JSON.parse(readFileSync(store.stateFile(cwd), "utf8")) as { revision: number; links: unknown[] };
			expect(raw.revision).toBe(1);
			expect(raw.links).toHaveLength(1);
			// A fresh store instance reads the persisted state back.
			const store2 = new CollabStore({ dataDir: dir });
			expect(store2.load(cwd).links[0].linkId).toBe("l1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reconciles non-terminal tasks to interrupted on load (restart)", async () => {
		const dir = tempDir();
		try {
			const cwd = join(dir, "project");
			const store = new CollabStore({ dataDir: dir });
			await store.mutate(cwd, (draft) => {
				draft.links.push({ linkId: "l1", parentSessionId: "p", childSessionId: "c", createdAt: 1 });
				draft.tasks.push({
					taskId: "t1",
					linkId: "l1",
					parentSessionId: "p",
					targetSessionId: "c",
					requestKey: "k1",
					title: "running task",
					status: "running",
					runIds: ["r1"],
					createdAt: 1,
					updatedAt: 1,
				});
				draft.tasks.push({
					taskId: "t2",
					linkId: "l1",
					parentSessionId: "p",
					targetSessionId: "c",
					requestKey: "k2",
					title: "done task",
					status: "succeeded",
					resultEntryId: "e1",
					runIds: ["r2"],
					createdAt: 2,
					updatedAt: 2,
				});
				return { changed: true, result: null };
			});
			// New process simulation: fresh store instance reconciles once.
			const restarted = new CollabStore({ dataDir: dir });
			const state = restarted.load(cwd);
			const t1 = state.tasks.find((t) => t.taskId === "t1")!;
			const t2 = state.tasks.find((t) => t.taskId === "t2")!;
			expect(t1.status).toBe("interrupted");
			expect(t1.errorCode).toBe("INTERRUPTED");
			expect(t2.status).toBe("succeeded");
			expect(t2.resultEntryId).toBe("e1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("treats entry-level / wrong-typed member prefs as corrupt and refuses to overwrite", () => {
		const dir = tempDir();
		try {
			const cwd = join(dir, "project");
			const store = new CollabStore({ dataDir: dir });
			const prefsFile = join(dir, "collaboration", "v1", projectKeyOf(cwd), "member-prefs.json");
			mkdirSync(join(prefsFile, ".."), { recursive: true });
			// Non-object entry.
			writeFileSync(prefsFile, JSON.stringify({ "sess-1": "not-an-object" }));
			expect(store.readMemberPrefsResult(cwd).ok).toBe(false);
			expect(store.writeMemberPrefs(cwd, { "sess-1": { agentPreset: "standard" } })).toBe(false);
			expect(readFileSync(prefsFile, "utf8")).toBe(JSON.stringify({ "sess-1": "not-an-object" }));
			// Wrong field type.
			const badType = JSON.stringify({ "sess-1": { agentPreset: "reader", permissionPreset: 123 } });
			writeFileSync(prefsFile, badType);
			expect(store.readMemberPrefsResult(cwd).ok).toBe(false);
			expect(store.writeMemberPrefs(cwd, { "sess-1": { agentPreset: "standard" } })).toBe(false);
			expect(readFileSync(prefsFile, "utf8")).toBe(badType);
			// Unknown preset enum strings are also treated as corrupt (fail closed).
			const bogus = JSON.stringify({ "sess-1": { agentPreset: "bogus-preset" } });
			writeFileSync(prefsFile, bogus);
			expect(store.readMemberPrefsResult(cwd).ok).toBe(false);
			expect(store.writeMemberPrefs(cwd, { "sess-1": { agentPreset: "standard" } })).toBe(false);
			expect(readFileSync(prefsFile, "utf8")).toBe(bogus);
			const bogusPerm = JSON.stringify({ "sess-1": { permissionPreset: "bogus-perm" } });
			writeFileSync(prefsFile, bogusPerm);
			expect(store.readMemberPrefsResult(cwd).ok).toBe(false);
			expect(readFileSync(prefsFile, "utf8")).toBe(bogusPerm);
			// Valid record still reads and writes.
			writeFileSync(
				prefsFile,
				JSON.stringify({ "sess-1": { agentPreset: "reader", permissionPreset: "read-only", presetLocked: true } }),
			);
			const ok = store.readMemberPrefsResult(cwd);
			expect(ok.ok).toBe(true);
			expect(ok.prefs["sess-1"]?.agentPreset).toBe("reader");
			expect(store.writeMemberPrefs(cwd, { "sess-1": { agentPreset: "reader", permissionPreset: "read-only" } })).toBe(
				true,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports STORAGE_ERROR on corrupt state instead of wiping it", async () => {
		const dir = tempDir();
		try {
			const cwd = join(dir, "project");
			const store = new CollabStore({ dataDir: dir });
			const file = store.stateFile(cwd);
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, "{not valid json");
			expect(() => store.load(cwd)).toThrow(/无法解析|STORAGE_ERROR|协作状态/);
			// Corrupt file is left in place (never silently replaced with empty state).
			expect(readFileSync(file, "utf8")).toBe("{not valid json");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
