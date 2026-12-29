import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollaborationService } from "../../server/collaboration/service.js";
import type { CollabRuntimeHost } from "../../server/collaboration/runtime.js";

interface FakeSession {
	sessionId: string;
	path: string;
	cwd: string;
	title: string;
	modified: number;
}
interface FakeConv {
	conversationId: string;
	sessionId: string;
	busy: boolean;
	entries: Map<string, string>;
	lastUserEntry?: string;
	lastTaskId?: string;
	currentRunId?: string;
}

function makeHost(cwd: string) {
	const sessions: FakeSession[] = [];
	const convs = new Map<string, FakeConv>();
	const bySession = new Map<string, string>();
	let entrySeq = 0;
	let createSeq = 0;
	let runSeq = 0;
	const host: CollabRuntimeHost & {
		__sessions: FakeSession[];
		__convs: Map<string, FakeConv>;
		__addSession: (id: string, title?: string) => FakeSession;
		__complete: (sessionId: string, text: string, opts?: { entryId?: string }) => Promise<void>;
		__fail: (sessionId: string, code?: string) => Promise<void>;
		__independentChat: (sessionId: string) => void;
		__gates: Map<string, Promise<void>>;
		__openOpts: Array<{ sessionId: string; opts: unknown }>;
		__createCount: number;
		__dispatchCount: number;
		__policy: { permissionPreset?: string; agentPreset?: string } | null;
	} = {
		__gates: new Map(),
		__openOpts: [],
		__createCount: 0,
		__dispatchCount: 0,
		__policy: {},
		__sessions: sessions,
		__convs: convs,
		__addSession: (id: string, title = id) => {
			const s: FakeSession = {
				sessionId: id,
				path: join(cwd, `${id}.jsonl`),
				cwd,
				title,
				modified: Date.now(),
			};
			sessions.push(s);
			return s;
		},
		listProjectSessions: async (projectCwd) => sessions.filter((s) => s.cwd === projectCwd),
		resolveDispatchPolicy: () => host.__policy,
		openMember: async (_cwd, sessionId, opts) => {
			host.__openOpts.push({ sessionId, opts });
			const gate = host.__gates.get(sessionId);
			if (gate) await gate;
			const existing = bySession.get(sessionId);
			if (existing) return { conversationId: existing, sessionId };
			const conversationId = `conv-${sessionId}`;
			convs.set(conversationId, { conversationId, sessionId, busy: false, entries: new Map() });
			bySession.set(sessionId, conversationId);
			return { conversationId, sessionId };
		},
		createMember: async (_cwd, opts) => {
			host.__createCount += 1;
			createSeq += 1;
			const sessionId = `new-session-${createSeq}`;
			const created = host.__addSession(sessionId, opts.name ?? sessionId);
			const conversationId = `conv-${sessionId}`;
			convs.set(conversationId, { conversationId, sessionId, busy: false, entries: new Map() });
			bySession.set(sessionId, conversationId);
			// Simulate SDK creating a file only after the first assistant entry.
			created.path = join(cwd, `${sessionId}.jsonl`);
			return { conversationId, sessionId };
		},
		dispatchTask: async (conversationId, text, taskId) => {
			const conv = convs.get(conversationId);
			if (!conv) throw new Error("no conv");
			if (conv.busy) throw new Error("busy");
			conv.busy = true;
			conv.lastTaskId = taskId;
			host.__dispatchCount += 1;
			conv.currentRunId = `run-${++runSeq}`;
			entrySeq += 1;
			conv.lastUserEntry = `entry-u-${entrySeq}`;
			conv.entries.set(conv.lastUserEntry, text);
			void service.handleRuntimeEvent({
				kind: "run_start",
				conversationId,
				sessionId: conv.sessionId,
				runId: conv.currentRunId,
			});
		},
		steerTask: async (conversationId) => {
			const conv = convs.get(conversationId);
			if (!conv) throw new Error("no conv");
		},
		abortTask: async (conversationId) => {
			const conv = convs.get(conversationId);
			if (!conv) throw new Error("no conv");
			// Simulate an aborted run end arriving asynchronously.
			const taskId = conv.lastTaskId!;
			setTimeout(() => {
				void host.__fail(conv.sessionId, "STOPPED").catch(() => {});
				void taskId;
			}, 0);
		},
		isConversationBusy: (conversationId) => !!convs.get(conversationId)?.busy,
		findOpenBySession: (sessionId) => {
			const cid = bySession.get(sessionId);
			if (!cid) return null;
			const conv = convs.get(cid)!;
			return { conversationId: cid, busy: conv.busy };
		},
		pendingState: () => undefined,
		releaseIdle: () => {},
		readEntryText: async (_cwd, sessionId, entryId) => {
			const cid = bySession.get(sessionId);
			const conv = cid ? convs.get(cid) : undefined;
			return conv?.entries.get(entryId) ?? null;
		},
		__complete: async (sessionId, text, opts) => {
			const cid = bySession.get(sessionId)!;
			const conv = convs.get(cid)!;
			entrySeq += 1;
			const entryId = opts?.entryId ?? `entry-a-${entrySeq}`;
			conv.entries.set(entryId, text);
			const taskId = conv.lastTaskId;
			conv.busy = false;
			if (!taskId) return;
			await service.handleRuntimeEvent({
				kind: "run_end",
				conversationId: cid,
				sessionId,
				outcome: "succeeded",
				resultEntryId: entryId,
				inputEntryId: conv.lastUserEntry,
				runId: conv.currentRunId,
			});
		},
		__fail: async (sessionId, code = "RUN_FAILED") => {
			const cid = bySession.get(sessionId)!;
			const conv = convs.get(cid)!;
			const taskId = conv.lastTaskId;
			conv.busy = false;
			await service.handleRuntimeEvent({
				kind: "run_end",
				conversationId: cid,
				sessionId,
				outcome: code === "STOPPED" ? "stopped" : "failed",
				errorCode: code,
				runId: conv.currentRunId,
			});
			void taskId;
		},
		__independentChat: () => {},
	};
	let service!: CollaborationService;
	return { host, setService: (s: CollaborationService) => (service = s), getService: () => service };
}

async function setup() {
	const dir = mkdtempSync(join(tmpdir(), "collab-service-"));
	const cwd = join(dir, "project");
	const made = makeHost(cwd);
	const service = new CollaborationService({ dataDir: dir, host: made.host });
	made.setService(service);
	made.host.__addSession("sess-A", "开发总控");
	made.host.__addSession("sess-B", "前端开发");
	made.host.__addSession("sess-C", "需求讨论");
	made.host.__addSession("sess-D", "代码审查");
	await service.setParentEnabled(cwd, "sess-A", true, () => null);
	return { dir, cwd, host: made.host, service, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const user = { kind: "user" as const, clientId: "c1" };

describe("collaboration service", () => {
	it("isolates enabled parents, cancels waiting follow-up, and never replays old reports", async () => {
		const t = await setup();
		try {
			const { cwd, service, host } = t;
			expect(service.snapshot(cwd).enabledParentIds).toEqual(["sess-A"]);
			expect(
				(await service.attach({ cwd, parentSessionId: "sess-C", childSessionId: "sess-D", actor: user })).errorCode,
			).toBe("DISABLED");
			await service.attach({ cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			const actor = { kind: "agent" as const, parentSessionId: "sess-A" };
			const input = {
				cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "test",
				requestKey: "test",
				actor,
			};
			const task = await service.dispatch(input);
			expect(task.ok).toBe(true);
			const wait = await service.registerAwait({
				cwd,
				parentSessionId: "sess-A",
				taskIds: [task.taskId!],
				objective: "review",
				actor,
			});
			expect(wait.ok).toBe(true);
			expect((await service.setParentEnabled(cwd, "sess-A", false, () => null)).ok).toBe(true);
			expect(service.snapshot(cwd).awaits).toEqual([]);
			expect((await service.dispatch({ ...input, requestKey: "late" })).errorCode).toBe("DISABLED");
			await host.__complete("sess-B", "done");
			expect((await service.result({ cwd, taskId: task.taskId!, actor: user })).ok).toBe(true);
			expect(service.reportTasks(cwd, "sess-A")).toEqual([]);
			expect((await service.setParentEnabled(cwd, "sess-A", true, () => null)).ok).toBe(true);
			expect(service.reportTasks(cwd, "sess-A")).toEqual([]);
			const revision = service.snapshot(cwd).revision;
			expect((await service.setParentEnabled(cwd, "sess-A", true, () => null)).revision).toBe(revision);
		} finally {
			t.cleanup();
		}
	});

	it("preserves legacy waiting records but claims only after explicit session enable", async () => {
		const t = await setup();
		try {
			const { cwd, service, host, dir } = t;
			const actor = { kind: "agent" as const, parentSessionId: "sess-A" };
			await service.attach({ cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			const task = await service.dispatch({
				cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "legacy",
				requestKey: "legacy",
				actor,
			});
			const wait = await service.registerAwait({
				cwd,
				parentSessionId: "sess-A",
				taskIds: [task.taskId!],
				objective: "legacy",
				actor,
			});
			await host.__complete("sess-B", "legacy result");
			await service.store.mutate(cwd, (draft) => {
				delete draft.enabledParentIds;
				return { changed: true, result: null };
			});
			const restarted = new CollaborationService({ dataDir: dir, host });
			expect(restarted.snapshot(cwd).enabledParentIds).toEqual([]);
			expect(restarted.snapshot(cwd).awaits?.[0].waitId).toBe(wait.waitId);
			expect(restarted.awaitService.checkReady(cwd, "sess-A")).toEqual([]);
			expect(await restarted.awaitService.claim(cwd, wait.waitId!)).toBe(false);
			expect((await restarted.setParentEnabled(cwd, "sess-A", true, () => null)).ok).toBe(true);
			expect(restarted.reportTasks(cwd, "sess-A")).toEqual([]);
			expect(restarted.awaitService.checkReady(cwd, "sess-A")).toHaveLength(1);
			expect(await restarted.awaitService.claim(cwd, wait.waitId!)).toBe(true);
			expect((await restarted.setParentEnabled(cwd, "sess-A", false, () => null)).errorCode).toBe("BUSY");
			await restarted.awaitService.finish(cwd, wait.waitId!, "completed");
			expect(await restarted.awaitService.claim(cwd, wait.waitId!)).toBe(false);
			const again = new CollaborationService({ dataDir: dir, host });
			expect(again.snapshot(cwd).enabledParentIds).toEqual(["sess-A"]);
			expect(again.snapshot(cwd).awaits).toEqual([]);
		} finally {
			t.cleanup();
		}
	});

	it("confines @ operations to selected links, including task IDs and same-named siblings", async () => {
		const t = await setup();
		try {
			const { cwd, service, host } = t;
			const parentSessionId = "sess-A";
			const first = { cwd, parentSessionId, childSessionId: "sess-B" };
			const second = { cwd, parentSessionId, childSessionId: "sess-C" };
			host.__sessions.forEach((s) => (s.title = "Dev"));
			const selected = (await service.attach({ ...first, actor: user })).linkId!;
			const sibling = (await service.attach({ ...second, actor: user })).linkId!;
			const actor = { kind: "agent" as const, parentSessionId, selectedLinks: [selected] };
			const list = await service.list({ cwd, parentSessionId, actor });
			expect(list.members?.map((m) => m.linkId)).toEqual([selected]);
			expect(service.history({ cwd, parentSessionId, linkId: sibling, actor }).ok).toBe(false);
			expect(
				(
					await service.createMember({
						cwd,
						parentSessionId,
						actor,
						name: "other",
						instruction: "bad",
						requestKey: "new",
					})
				).ok,
			).toBe(false);
			expect(
				(await service.dispatch({ ...second, actor, linkId: sibling, instruction: "wrong", requestKey: "sibling" })).ok,
			).toBe(false);
			const taskId = (
				await service.dispatch({ ...second, actor: user, instruction: "private", requestKey: "independent" })
			).taskId!;
			const ref = { cwd, taskId, actor };
			expect((await service.steer({ ...ref, instruction: "change" })).errorCode).toBe("FORBIDDEN");
			expect((await service.stop(ref)).errorCode).toBe("FORBIDDEN");
			expect((await service.status(ref)).errorCode).toBe("FORBIDDEN");
			expect(service.reportTasks(cwd, parentSessionId)).toHaveLength(0);
			await host.__complete("sess-C", "private");
			expect((await service.result(ref)).errorCode).toBe("FORBIDDEN");
			expect(service.reportTasks(cwd, parentSessionId).map((task) => task.taskId)).toEqual([taskId]);
			expect(service.reportTasks(cwd, "sess-D")).toHaveLength(0);
			await service.detach({ cwd, linkId: sibling, actor: user });
			expect(service.reportTasks(cwd, parentSessionId)).toHaveLength(0);
			expect(
				(await service.dispatch({ ...first, actor, linkId: selected, instruction: "ok", requestKey: "selected" })).ok,
			).toBe(true);
			await host.__fail("sess-B");
			expect(service.reportTasks(cwd, parentSessionId)[0]?.status).toBe("failed");
		} finally {
			t.cleanup();
		}
	});

	it("zero timeout returns the current status without waiting for or canceling a task", async () => {
		const t = await setup();
		try {
			const target = { cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user };
			await t.service.attach(target);
			const { taskId } = await t.service.dispatch({ ...target, instruction: "检查", requestKey: "poll" });
			const query = { cwd: t.cwd, taskIds: [taskId!], timeoutMs: 0, actor: user };
			const abort = new AbortController();
			const poll = t.service.wait({ ...query, signal: abort.signal });
			// A nonblocking read has already settled, even if the caller cancels immediately.
			abort.abort();
			expect(await poll).toEqual({ ok: true, timedOut: true, tasks: [{ taskId, status: "running" }] });
			await t.host.__complete("sess-B", "完成");
			expect(await t.service.wait(query)).toEqual({ ok: true, tasks: [{ taskId, status: "succeeded" }] });
		} finally {
			t.cleanup();
		}
	});

	it("scopes history pages and redispatch to the exact current membership", async () => {
		const t = await setup();
		try {
			const parentSessionId = "sess-A";
			const actor = { kind: "agent" as const, parentSessionId };
			const target = { cwd: t.cwd, parentSessionId, childSessionId: "sess-B" };
			const linkId = (await t.service.attach({ ...target, actor: user })).linkId!;
			const query = { cwd: t.cwd, parentSessionId, actor, linkId };
			const send = (n: number) =>
				t.service.dispatch({
					...target,
					actor,
					linkId,
					instruction: "private input",
					title: "round " + n,
					requestKey: "history-" + n,
				});
			const ids: string[] = [];
			for (let i = 0; i < 11; i++) {
				const d = await send(i);
				expect(d.ok).toBe(true);
				ids.push(d.taskId!);
				await t.host.__complete("sess-B", "private result " + i);
			}
			const first = t.service.history(query);
			if (!("tasks" in first)) throw new Error("missing page");
			expect(first.tasks.map((x) => x.taskId)).toEqual(ids.slice(1).reverse());
			expect(first.nextBeforeTaskId).toBe(ids[1]);
			expect(JSON.stringify(first)).not.toContain("private");
			const more = await send(11);
			expect(more.ok).toBe(true);
			expect((await t.service.steer({ cwd: t.cwd, taskId: ids[1], instruction: "late", actor })).errorCode).toBe(
				"INVALID",
			);
			await t.service.stop({ cwd: t.cwd, taskId: ids[1], actor });
			expect((await t.service.status({ cwd: t.cwd, taskId: more.taskId!, actor })).status).toBe("running");
			await t.host.__complete("sess-B", "another result");
			expect(t.service.history({ ...query, beforeTaskId: first.nextBeforeTaskId })).toMatchObject({
				tasks: [{ taskId: ids[0], title: "round 0" }],
			});
			expect(t.service.history({ ...query, beforeTaskId: "missing" })).toMatchObject({ errorCode: "INVALID" });
			expect(t.service.history({ ...query, actor: { kind: "agent", parentSessionId: "sess-C" } })).toMatchObject({
				errorCode: "FORBIDDEN",
			});
			expect((await t.service.result({ cwd: t.cwd, actor, taskId: ids[0] })).text).toBe("private result 0");
			expect((await t.service.detach({ cwd: t.cwd, linkId, actor: user })).ok).toBe(true);
			const fresh = await t.service.attach({ ...target, actor: user });
			expect(fresh.linkId).not.toBe(linkId);
			expect(t.service.history(query)).toMatchObject({ errorCode: "FORBIDDEN" });
			expect(t.service.history({ ...query, linkId: fresh.linkId! })).toMatchObject({ tasks: [] });
			expect((await send(12)).errorCode).toBe("RELATION_CONFLICT");
			expect((await t.service.result({ cwd: t.cwd, actor, taskId: ids[0] })).ok).toBe(false);
		} finally {
			t.cleanup();
		}
	});

	it("validates attach rules (self, multi-parent, nested, children-as-child)", async () => {
		const t = await setup();
		try {
			expect(
				(await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-A", actor: user }))
					.errorCode,
			).toBe("RELATION_CONFLICT");
			const ok = await t.service.attach({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				actor: user,
			});
			expect(ok.ok).toBe(true);
			await t.service.setParentEnabled(t.cwd, "sess-C", true, () => null);
			// B already has a parent.
			expect(
				(await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-C", childSessionId: "sess-B", actor: user }))
					.errorCode,
			).toBe("RELATION_CONFLICT");
			expect((await t.service.setParentEnabled(t.cwd, "sess-B", true, () => null)).errorCode).toBe("FORBIDDEN");
			// B (now a member) cannot become a parent of another member.
			expect(
				(await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-B", childSessionId: "sess-C", actor: user }))
					.errorCode,
			).toBe("DISABLED");
			// A (has members) cannot become a member.
			expect(
				(await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-C", childSessionId: "sess-A", actor: user }))
					.errorCode,
			).toBe("RELATION_CONFLICT");
			// Agent actors cannot attach existing sessions.
			const agentActor = { kind: "agent" as const, parentSessionId: "sess-C" };
			expect(
				(await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-C", childSessionId: "sess-D", actor: agentActor }))
					.errorCode,
			).toBe("FORBIDDEN");
			// Unknown session rejected.
			expect(
				(await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "nope", actor: user }))
					.errorCode,
			).toBe("NOT_FOUND");
			// Revision conflict rejected.
			const conflict = await t.service.attach({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-C",
				expectedRevision: 0,
				actor: user,
			});
			expect(conflict.errorCode).toBe("RELATION_CONFLICT");
		} finally {
			t.cleanup();
		}
	});

	it("dispatches, waits, attributes results to the specific task, and isolates parents", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			await t.service.setParentEnabled(t.cwd, "sess-C", true, () => null);
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-C", childSessionId: "sess-D", actor: user });
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const actorC = { kind: "agent" as const, parentSessionId: "sess-C" };

			// A dispatches task 1 to B (idempotent on same requestKey).
			const d1 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "检查左侧栏",
				requestKey: "req-1",
				actor: actorA,
			});
			expect(d1.ok).toBe(true);
			expect(d1.taskId).toBeTruthy();
			const d1again = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "检查左侧栏",
				requestKey: "req-1",
				actor: actorA,
			});
			expect(d1again.taskId).toBe(d1.taskId);
			// Same key with different params rejected.
			const mismatch = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "另一个任务",
				requestKey: "req-1",
				actor: actorA,
			});
			expect(mismatch.ok).toBe(false);
			// Concurrent dispatch to the busy member rejected.
			const busy = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "再来一个",
				requestKey: "req-2",
				actor: actorA,
			});
			expect(busy.errorCode).toBe("BUSY");

			// C cannot see/read/steer/stop A's task.
			expect((await t.service.result({ cwd: t.cwd, taskId: d1.taskId!, actor: actorC })).errorCode).toBe("FORBIDDEN");
			expect((await t.service.stop({ cwd: t.cwd, taskId: d1.taskId!, actor: actorC })).errorCode).toBe("FORBIDDEN");
			expect((await t.service.wait({ cwd: t.cwd, taskIds: [d1.taskId!], actor: actorC })).errorCode).toBe("FORBIDDEN");
			// C cannot dispatch to B either (not its member).
			expect(
				(
					await t.service.dispatch({
						cwd: t.cwd,
						parentSessionId: "sess-C",
						childSessionId: "sess-B",
						instruction: "越权",
						requestKey: "req-x",
						actor: actorC,
					})
				).errorCode,
			).toBe("FORBIDDEN");

			// Wait resolves once task 1 completes.
			const waitP = t.service.wait({ cwd: t.cwd, taskIds: [d1.taskId!], timeoutMs: 2000, actor: actorA });
			await t.host.__complete("sess-B", "任务 1 的结论");
			const w = await waitP;
			expect(w.ok).toBe(true);
			expect(w.tasks[0].status).toBe("succeeded");

			// Independent chat on B after task 1, then task 2.
			const res1 = await t.service.result({ cwd: t.cwd, taskId: d1.taskId!, actor: actorA });
			expect(res1.ok).toBe(true);
			expect(res1.text).toBe("任务 1 的结论");

			const d2 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "检查持久化",
				requestKey: "req-3",
				actor: actorA,
			});
			expect(d2.ok).toBe(true);
			await t.host.__complete("sess-B", "任务 2 的结论");
			const res1Again = await t.service.result({ cwd: t.cwd, taskId: d1.taskId!, actor: actorA });
			expect(res1Again.text).toBe("任务 1 的结论");
			const res2 = await t.service.result({ cwd: t.cwd, taskId: d2.taskId!, actor: actorA });
			expect(res2.text).toBe("任务 2 的结论");
			const refs = await t.service.prepareResultPrompt(
				t.cwd,
				"sess-A",
				[d2.taskId!, d1.taskId!, d2.taskId!],
				"独立比较",
			);
			expect(refs.ok).toBe(true);
			expect(refs.text).toContain("独立比较");
			expect(refs.text!.indexOf("任务 2 的结论")).toBeLessThan(refs.text!.indexOf("任务 1 的结论"));
			expect(refs.text!.split("任务 2 的结论")).toHaveLength(2);
			expect((await t.service.prepareResultPrompt(t.cwd, "sess-C", [d1.taskId!], "")).errorCode).toBe("FORBIDDEN");
			const missing = await t.service.prepareResultPrompt(t.cwd, "sess-A", [d1.taskId!, "missing"], "");
			expect(missing.ok).toBe(false);
			expect(missing.text).toBeUndefined();

			// Steer while running does not create a new task.
			const d3 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "第三个任务",
				requestKey: "req-4",
				actor: actorA,
			});
			const s = await t.service.steer({ cwd: t.cwd, taskId: d3.taskId!, instruction: "补充", actor: actorA });
			expect(s.ok).toBe(true);
			await t.host.__complete("sess-B", "第三个任务的结论");
			// Wait timeout reports unfinished without stopping.
			const d4 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "第四个任务",
				requestKey: "req-5",
				actor: actorA,
			});
			const timedOut = await t.service.wait({ cwd: t.cwd, taskIds: [d4.taskId!], timeoutMs: 30, actor: actorA });
			expect(timedOut.timedOut).toBe(true);
			expect(timedOut.tasks[0].status).toBe("running");
			expect((await t.service.status({ cwd: t.cwd, taskId: d4.taskId!, actor: actorA })).status).toBe("running");
		} finally {
			t.cleanup();
		}
	});

	it("stop stops only the bound task and late stop does not kill the next task", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const d1 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "长任务",
				requestKey: "stop-1",
				actor: actorA,
			});
			const stop = await t.service.stop({ cwd: t.cwd, taskId: d1.taskId!, actor: actorA });
			expect(stop.ok).toBe(true);
			// Allow the simulated aborted run_end to land.
			await new Promise((r) => setTimeout(r, 20));
			const st1 = await t.service.status({ cwd: t.cwd, taskId: d1.taskId!, actor: actorA });
			expect(st1.status).toBe("stopped");
			// Already-finished task returns existing status unchanged.
			const stopAgain = await t.service.stop({ cwd: t.cwd, taskId: d1.taskId!, actor: actorA });
			expect(stopAgain.status).toBe("stopped");
			// Next task on the same member is unaffected by the late stop.
			const d2 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "新任务",
				requestKey: "stop-2",
				actor: actorA,
			});
			expect(d2.ok).toBe(true);
			expect((await t.service.status({ cwd: t.cwd, taskId: d2.taskId!, actor: actorA })).status).toBe("running");
		} finally {
			t.cleanup();
		}
	});

	it("detach is user-only, blocked while active, and removes access to old tasks", async () => {
		const t = await setup();
		try {
			const link = await t.service.attach({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				actor: user,
			});
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const d = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "任务",
				requestKey: "det-1",
				actor: actorA,
			});
			expect((await t.service.detach({ cwd: t.cwd, linkId: link.linkId!, actor: actorA })).errorCode).toBe("FORBIDDEN");
			expect((await t.service.detach({ cwd: t.cwd, linkId: link.linkId!, actor: user })).errorCode).toBe("BUSY");
			await t.host.__complete("sess-B", "完成");
			const det = await t.service.detach({ cwd: t.cwd, linkId: link.linkId!, actor: user });
			expect(det.ok).toBe(true);
			// Old task id no longer grants content after detach.
			const res = await t.service.result({ cwd: t.cwd, taskId: d.taskId!, actor: actorA });
			expect(res.ok).toBe(false);
			expect(res.errorCode).toBe("NOT_FOUND");
		} finally {
			t.cleanup();
		}
	});

	it("refuses a result if the member is detached while its text is being read", async () => {
		const t = await setup();
		try {
			const parentSessionId = "sess-A";
			const target = { cwd: t.cwd, parentSessionId, childSessionId: "sess-B", actor: user };
			const link = await t.service.attach(target);
			const task = await t.service.dispatch({ ...target, instruction: "check", requestKey: "read-race" });
			await t.host.__complete("sess-B", "private result");
			const read = t.host.readEntryText;
			t.host.readEntryText = async (...args) => {
				const result = await read(...args);
				await t.service.detach({ cwd: t.cwd, linkId: link.linkId!, actor: user });
				return result;
			};
			const reply = await t.service.prepareResultPrompt(t.cwd, parentSessionId, [task.taskId!], "compare");
			expect(reply.ok).toBe(false);
			expect(reply.text).toBeUndefined();
		} finally {
			t.cleanup();
		}
	});

	it("enforces 3 parallel tasks per project", async () => {
		const t = await setup();
		try {
			t.host.__addSession("sess-E");
			t.host.__addSession("sess-F");
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-C", actor: user });
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-D", actor: user });
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-E", actor: user });
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			for (const [child, key] of [
				["sess-B", "l1"],
				["sess-C", "l2"],
				["sess-D", "l3"],
			] as const) {
				const r = await t.service.dispatch({
					cwd: t.cwd,
					parentSessionId: "sess-A",
					childSessionId: child,
					instruction: "x",
					requestKey: key,
					actor: actorA,
				});
				expect(r.ok, JSON.stringify(r)).toBe(true);
			}
			const fourth = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-E",
				instruction: "x",
				requestKey: "l4",
				actor: actorA,
			});
			expect(fourth.errorCode).toBe("LIMIT_REACHED");
		} finally {
			t.cleanup();
		}
	});

	it("refuses all operations while disabled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "collab-disabled-"));
		try {
			const cwd = join(dir, "project");
			const made = makeHost(cwd);
			const service = new CollaborationService({ dataDir: dir, host: made.host, isEnabled: () => false });
			made.setService(service);
			made.host.__addSession("sess-A");
			made.host.__addSession("sess-B");
			const r = await service.attach({ cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			expect(r.errorCode).toBe("DISABLED");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("createMember is idempotent per request key and dedupes concurrent retries", async () => {
		const t = await setup();
		try {
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const input = {
				cwd: t.cwd,
				parentSessionId: "sess-A",
				name: "审查",
				instruction: "检查持久化",
				requestKey: "create-1",
				actor: actorA,
			};
			const [a, b] = await Promise.all([t.service.createMember(input), t.service.createMember(input)]);
			expect(a.ok).toBe(true);
			expect(b.ok).toBe(true);
			expect(a.childSessionId).toBeTruthy();
			expect(b.childSessionId).toBe(a.childSessionId);
			expect(b.taskId).toBe(a.taskId);
			expect(t.host.__createCount).toBe(1);
			// Sequential replay after completion returns the original member/task, no second create.
			const c = await t.service.createMember(input);
			expect(c.ok).toBe(true);
			expect(c.childSessionId).toBe(a.childSessionId);
			expect(c.taskId).toBe(a.taskId);
			expect(t.host.__createCount).toBe(1);
			// Same key with different params rejected.
			const mismatch = await t.service.createMember({ ...input, instruction: "别的任务" });
			expect(mismatch.ok).toBe(false);
			expect((await t.service.createMember({ ...input, model: "provider/id" })).errorCode).toBe("INVALID");
			expect((await t.service.createMember({ ...input, thinkingLevel: "low" })).errorCode).toBe("INVALID");
			expect(t.host.__createCount).toBe(1);
		} finally {
			t.cleanup();
		}
	});

	it("validates model choices before reservation and distinguishes concurrent configuration changes", async () => {
		const t = await setup();
		try {
			const input = {
				cwd: t.cwd,
				parentSessionId: "sess-A",
				name: "实验",
				instruction: "检查这个假设",
				requestKey: "worker-choice",
				actor: { kind: "user" as const },
			};
			for (const config of [{ model: "/bad" }, { model: "bad/" }, { thinkingLevel: "nonsense" }]) {
				expect((await t.service.createMember({ ...input, ...config })).errorCode).toBe("INVALID");
			}
			expect(t.host.__createCount).toBe(0);
			const choice = { ...input, model: "provider/group/id", thinkingLevel: "high" };
			const results = await Promise.all([
				t.service.createMember(choice),
				t.service.createMember({ ...choice, model: "other/id" }),
				t.service.createMember({ ...choice, thinkingLevel: "off" }),
			]);
			expect(results[0].ok).toBe(true);
			expect(results.slice(1).map((r) => r.errorCode)).toEqual(["INVALID", "INVALID"]);
			expect(t.host.__createCount).toBe(1);
		} finally {
			t.cleanup();
		}
	});

	it("concurrent createMember calls with the same key but different params reject the conflict", async () => {
		const t = await setup();
		try {
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const base = {
				cwd: t.cwd,
				parentSessionId: "sess-A",
				name: "成员",
				requestKey: "conflict-1",
				actor: actorA,
			};
			const [a, b] = await Promise.all([
				t.service.createMember({ ...base, instruction: "任务甲" }),
				t.service.createMember({ ...base, instruction: "任务乙" }),
			]);
			const okCount = [a, b].filter((r) => r.ok).length;
			const invalidCount = [a, b].filter((r) => r.errorCode === "INVALID").length;
			expect(okCount).toBe(1);
			expect(invalidCount).toBe(1);
			expect(t.host.__createCount).toBe(1);
		} finally {
			t.cleanup();
		}
	});

	it("stop while a member is still opening never delivers the task", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			let release!: () => void;
			t.host.__gates.set("sess-B", new Promise<void>((r) => (release = r)));
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const dispatchP = t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "不应投递",
				requestKey: "open-stop-1",
				actor: actorA,
			});
			// Wait until the starting task is persisted.
			let taskId = "";
			for (let i = 0; i < 100 && !taskId; i++) {
				const st = t.service.store.load(t.cwd);
				taskId = st.tasks.find((x) => x.status === "starting")?.taskId ?? "";
				if (!taskId) await new Promise((r) => setTimeout(r, 5));
			}
			expect(taskId).toBeTruthy();
			expect(await t.service.steer({ cwd: t.cwd, taskId, instruction: "不能提前补充", actor: actorA })).toMatchObject({
				ok: false,
				errorCode: "BUSY",
				taskId,
				status: "starting",
			});
			const stopped = await t.service.stop({ cwd: t.cwd, taskId, actor: actorA });
			expect(stopped.ok).toBe(true);
			expect(stopped.status).toBe("stopped");
			release();
			const dispatched = await dispatchP;
			expect(dispatched.status).toBe("stopped");
			expect(t.host.__dispatchCount).toBe(0);
			expect(t.host.__convs.get("conv-sess-B")?.busy).toBeFalsy();
			const final = await t.service.status({ cwd: t.cwd, taskId, actor: actorA });
			expect(final.status).toBe("stopped");
		} finally {
			t.cleanup();
		}
	});

	it("a stale run_end from a previous task cannot close the next task", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const d1 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "第一项",
				requestKey: "stale-1",
				actor: actorA,
			});
			const oldRunId = t.host.__convs.get("conv-sess-B")!.currentRunId!;
			await t.host.__complete("sess-B", "第一项结果");
			const d2 = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "第二项",
				requestKey: "stale-2",
				actor: actorA,
			});
			// Inject the old run's end event while task 2 is running.
			await t.service.handleRuntimeEvent({
				kind: "run_end",
				conversationId: "conv-sess-B",
				sessionId: "sess-B",
				outcome: "succeeded",
				resultEntryId: "entry-a-1",
				inputEntryId: "entry-u-1",
				runId: oldRunId,
			});
			const st2 = await t.service.status({ cwd: t.cwd, taskId: d2.taskId!, actor: actorA });
			expect(st2.status).toBe("running");
			await t.host.__complete("sess-B", "第二项结果");
			const res2 = await t.service.result({ cwd: t.cwd, taskId: d2.taskId!, actor: actorA });
			expect(res2.ok).toBe(true);
			expect(res2.text).toBe("第二项结果");
			// The old task still returns its own result.
			const res1 = await t.service.result({ cwd: t.cwd, taskId: d1.taskId!, actor: actorA });
			expect(res1.text).toBe("第一项结果");
		} finally {
			t.cleanup();
		}
	});

	it("broadcasts contiguous revisions (no gaps) across dispatch, stop intent, retry and terminal updates", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const seen: Array<{ base: number; rev: number }> = [];
			const off = t.service.onUpdate((ev) => seen.push({ base: ev.baseRevision, rev: ev.revision }));
			const d = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "检查",
				requestKey: "rev-1",
				actor: actorA,
			});
			const conv = t.host.__convs.get("conv-sess-B")!;
			await t.service.handleRuntimeEvent({
				kind: "run_end",
				conversationId: "conv-sess-B",
				sessionId: "sess-B",
				runId: conv.currentRunId,
				willRetry: true,
			});
			await t.service.handleRuntimeEvent({
				kind: "run_start",
				conversationId: "conv-sess-B",
				sessionId: "sess-B",
				runId: "run-retry-2",
			});
			await t.service.stop({ cwd: t.cwd, taskId: d.taskId!, actor: actorA });
			await new Promise((r) => setTimeout(r, 20));
			// Creation flow also keeps revisions contiguous (reservation + link/task + running).
			const created = await t.service.createMember({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				name: "新成员",
				instruction: "创建任务",
				requestKey: "rev-create-1",
				actor: actorA,
			});
			expect(created.ok).toBe(true);
			off();
			expect(seen.length).toBeGreaterThan(2);
			for (let i = 1; i < seen.length; i++) {
				expect(seen[i].base, JSON.stringify(seen)).toBe(seen[i - 1].rev);
				expect(seen[i].rev).toBe(seen[i - 1].rev + 1);
			}
		} finally {
			t.cleanup();
		}
	});

	it("passes the dispatcher's policy intersection to the runtime host", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			t.host.__policy = { permissionPreset: "read-only", agentPreset: "minimal" };
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A", clientId: "client-x" };
			const d = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "只读检查",
				requestKey: "policy-1",
				actor: actorA,
			});
			expect(d.ok).toBe(true);
			const call = t.host.__openOpts.find((x) => x.sessionId === "sess-B");
			expect(call).toBeTruthy();
			const opts = call!.opts as {
				preferClientId?: string;
				policy?: { permissionPreset?: string; agentPreset?: string };
			};
			expect(opts.preferClientId).toBe("client-x");
			expect(opts.policy?.permissionPreset).toBe("read-only");
			expect(opts.policy?.agentPreset).toBe("minimal");
			// Dispatcher policy cannot be determined → refuse rather than escalate.
			t.host.__policy = null;
			const refused = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-C",
				instruction: "x",
				requestKey: "policy-2",
				actor: actorA,
			});
			expect(refused.errorCode).toBe("FORBIDDEN");
		} finally {
			t.cleanup();
		}
	});

	it("disabled plugin still allows viewing, stopping and detaching but rejects new dispatch", async () => {
		const t = await setup();
		try {
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-B", actor: user });
			const actorA = { kind: "agent" as const, parentSessionId: "sess-A" };
			const d = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-B",
				instruction: "任务",
				requestKey: "dis-1",
				actor: actorA,
			});
			// Flip the gate off at runtime.
			(t.service as unknown as { isEnabled: () => boolean }).isEnabled = () => false;
			expect((await t.service.taskDetail({ cwd: t.cwd, taskId: d.taskId!, actor: actorA })).ok).toBe(true);
			const stopped = await t.service.stop({ cwd: t.cwd, taskId: d.taskId!, actor: actorA });
			expect(stopped.ok).toBe(true);
			await new Promise((r) => setTimeout(r, 20));
			const st = t.service.store.load(t.cwd).links[0];
			const det = await t.service.detach({ cwd: t.cwd, linkId: st.linkId, actor: user });
			expect(det.ok).toBe(true);
			// New dispatch rejected while disabled.
			await t.service.attach({ cwd: t.cwd, parentSessionId: "sess-A", childSessionId: "sess-C", actor: user });
			const rejected = await t.service.dispatch({
				cwd: t.cwd,
				parentSessionId: "sess-A",
				childSessionId: "sess-C",
				instruction: "x",
				requestKey: "dis-2",
				actor: actorA,
			});
			expect(rejected.errorCode).toBe("DISABLED");
		} finally {
			t.cleanup();
		}
	});
});
