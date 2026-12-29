import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimNextTask, listWorks } from "../../server/collaboration/works.js";
import { describe, expect, it } from "vitest";
import { CollabStore, type StoredTask } from "../../server/collaboration/store.js";
import {
	CollaborationAwaitService,
	dropRelatedAwaits,
	summarizeAwaits,
} from "../../server/collaboration/await-service.js";

function task(id: string, status: StoredTask["status"] = "running"): StoredTask {
	return {
		taskId: id,
		parentSessionId: "p",
		targetSessionId: "child-" + id,
		linkId: "link-" + id,
		title: id,
		requestKey: id,
		status,
		runIds: [],
		createdAt: 1,
	};
}

async function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "collab-await-"));
	const cwd = join(dir, "project");
	const store = new CollabStore({ dataDir: dir });
	const updates: number[] = [];
	const service = new CollaborationAwaitService(store, (_cwd, revision) => updates.push(revision));
	await store.mutate(cwd, (state) => {
		state.enabledParentIds = ["p"];
		state.tasks.push(task("a"), task("b"));
		state.links.push(
			...state.tasks.map((t) => ({
				linkId: t.linkId,
				parentSessionId: "p",
				childSessionId: t.targetSessionId,
				createdAt: 1,
			})),
		);
		return { changed: true, result: null };
	});
	const register = (ids: string[] = ["a", "b"], parent = "p") =>
		service.register(cwd, parent, ids, "combine results", (_state, t) =>
			t?.parentSessionId === parent ? null : { ok: false, errorCode: "FORBIDDEN" },
		);
	const finishTask = (id: string, status: StoredTask["status"]) =>
		store.mutate(cwd, (state) => {
			state.tasks.find((t) => t.taskId === id)!.status = status;
			return { changed: true, result: null };
		});
	return {
		dir,
		cwd,
		store,
		service,
		register,
		finishTask,
		updates,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

describe("durable collaboration awaits", () => {
	it("normalizes a task set, waits for all outcomes and atomically claims once", async () => {
		const f = await fixture();
		try {
			const [one, two] = await Promise.all([f.register(), f.register(["b", "a", "a"])]);
			expect(one.ok).toBe(true);
			expect(two.waitId).toBe(one.waitId);
			expect(f.updates).toHaveLength(1);
			expect(f.store.load(f.cwd).awaits?.[0].objective).toBe("combine results");
			expect(summarizeAwaits(f.store.load(f.cwd))[0]).not.toHaveProperty("objective");
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(0);
			await f.finishTask("a", "succeeded");
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(0);
			await f.finishTask("b", "failed");
			expect(f.service.checkReady(f.cwd, "p")[0].tasks.map((t) => t.status)).toEqual(["succeeded", "failed"]);
			expect(await Promise.all([f.service.claim(f.cwd, one.waitId!), f.service.claim(f.cwd, one.waitId!)])).toEqual([
				true,
				false,
			]);
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(0);
			await f.service.finish(f.cwd, one.waitId!, "completed");
			expect(f.store.load(f.cwd).awaits).toEqual([]);
		} finally {
			f.cleanup();
		}
	});

	it("handles already-finished members, independent waits, and recovery without replay", async () => {
		const f = await fixture();
		try {
			await f.finishTask("a", "succeeded");
			await f.finishTask("b", "succeeded");
			const a = (await f.register(["a"])).waitId!;
			const b = (await f.register(["b"])).waitId!;
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(2);
			expect(await f.service.claim(f.cwd, a)).toBe(true);
			expect(await f.service.claim(f.cwd, b)).toBe(false);
			const reopened = new CollabStore({ dataDir: f.dir });
			const restarted = new CollaborationAwaitService(reopened, () => {});
			expect(reopened.load(f.cwd).awaits?.find((w) => w.waitId === a)?.status).toBe("interrupted");
			expect(restarted.checkReady(f.cwd, "p").map((w) => w.wait.waitId)).toEqual([b]);
			expect(await restarted.claim(f.cwd, a)).toBe(false);
		} finally {
			f.cleanup();
		}
	});

	it("authorizes ownership, cancels without stopping tasks, and drops detached/stopped waits", async () => {
		const f = await fixture();
		try {
			expect((await f.register(["a"], "foreign")).ok).toBe(false);
			expect((await f.register(["missing"])).ok).toBe(false);
			const wait = (await f.register(["a"])).waitId!;
			expect((await f.service.cancel(f.cwd, "foreign", wait)).ok).toBe(false);
			expect((await f.service.cancel(f.cwd, "p", wait)).ok).toBe(true);
			expect(f.store.load(f.cwd).tasks.find((t) => t.taskId === "a")?.status).toBe("running");
			await f.register();
			await f.store.mutate(f.cwd, (state) => {
				state.tasks[0].stopRequestedAt = Date.now();
				return { changed: dropRelatedAwaits(state, new Set(["a"])), result: null };
			});
			expect(f.store.load(f.cwd).awaits).toEqual([]);
			expect((await f.register()).ok).toBe(false);
			expect((await f.register(["b"])).ok).toBe(true);
			await f.service.cancelAllWaiting();
			expect(f.store.load(f.cwd).awaits).toEqual([]);
		} finally {
			f.cleanup();
		}
	});

	it("defers a claimed wait without executing it, or interrupts a failed resume", async () => {
		const f = await fixture();
		try {
			await f.finishTask("a", "succeeded");
			const wait = (await f.register(["a"])).waitId!;
			expect(await f.service.claim(f.cwd, wait)).toBe(true);
			expect(f.service.isClaimValid(f.cwd, wait)).toBe(true);
			await f.service.finish(f.cwd, wait, "deferred");
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(1);
			expect(await f.service.claim(f.cwd, wait)).toBe(true);
			await f.service.finish(f.cwd, wait, "interrupted");
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(0);
			expect(f.store.load(f.cwd).awaits?.[0].status).toBe("interrupted");
		} finally {
			f.cleanup();
		}
	});

	it("updates only a waiting goal, invalidates its old identity and preserves allowance", async () => {
		const f = await fixture();
		try {
			const authorize = (_s: unknown, t?: StoredTask) =>
				t?.parentSessionId === "p" ? null : { ok: false as const, errorCode: "FORBIDDEN" as const };
			const first = await f.service.register(f.cwd, "p", ["a"], "review", authorize, {
				handoff: "withinScope",
				selectedLinks: ["link-a", "link-b"],
			});
			const diff = await f.service.register(f.cwd, "p", ["a"], "changed", authorize, { handoff: "readOnly" });
			expect(diff.ok).toBe(false);
			const changed = await f.service.update(f.cwd, "p", first.waitId!, "summary");
			expect(changed.waitId).not.toBe(first.waitId);
			expect((await f.service.cancel(f.cwd, "p", first.waitId!)).ok).toBe(false);
			expect(f.store.load(f.cwd).awaits?.[0]).toMatchObject({
				objective: "summary",
				workId: "a",
				used: 0,
				selectedLinks: ["link-a", "link-b"],
			});
			await f.finishTask("a", "succeeded");
			expect(await f.service.claim(f.cwd, changed.waitId!)).toBe(true);
			expect((await f.service.update(f.cwd, "p", changed.waitId!, "another")).errorCode).toBe("BUSY");
		} finally {
			f.cleanup();
		}
	});
	it("serializes next-task association, one dispatch per claim and preserves interrupted activity", async () => {
		const f = await fixture();
		try {
			await f.finishTask("a", "succeeded");
			const one = await f.service.register(f.cwd, "p", ["a"], "check", () => null, {
				handoff: "readOnly",
				selectedLinks: ["link-b"],
			});
			await f.service.claim(f.cwd, one.waitId!);
			await f.store.mutate(f.cwd, (state) => {
				expect(() => claimNextTask(state, "p", one.waitId!, state.tasks[0], 2)).toThrow(/selected members/);
				expect(claimNextTask(state, "p", one.waitId!, state.tasks[1], 2)).toBe("a");
				expect(() => claimNextTask(state, "p", one.waitId!, state.tasks[1], 2)).toThrow();
				return { changed: true, result: null };
			});
			await f.service.finish(f.cwd, one.waitId!, "completed", "reply-1");
			const next = f.store.load(f.cwd).awaits![0];
			expect(next).toMatchObject({ workId: "a", taskIds: ["b"], used: 1, status: "waiting" });
			expect(next.waitId).not.toBe(one.waitId);
			await f.finishTask("b", "succeeded");
			await f.service.claim(f.cwd, next.waitId);
			await f.store.mutate(f.cwd, (state) => {
				expect(() => claimNextTask(state, "p", next.waitId, state.tasks[0], 3)).toThrow();
				return { changed: false, result: null };
			});
			await f.service.finish(f.cwd, next.waitId, "interrupted");
			expect(listWorks(f.store.load(f.cwd), "p")).toEqual([
				expect.objectContaining({ workId: "a", taskIds: ["a", "b"], replyEntryId: "reply-1" }),
			]);
			expect(f.service.checkReady(f.cwd, "p")).toHaveLength(0);
		} finally {
			f.cleanup();
		}
	});
});
