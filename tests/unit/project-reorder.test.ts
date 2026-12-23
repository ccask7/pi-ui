import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ClientStateStore, applyProjectReorder, type ProjectOrderEntry } from "../../server/client-state.js";
import { ClientSession } from "../../server/agent-service.js";
import { reorderProjectPaths, applyProjectOrder, sameProjectOrder } from "../../web/src/project-order.js";

describe("前端项目排序纯函数", () => {
	it("reorderProjectPaths 将拖动项目插入到剩余项目的目标位置（含边界钳制）", () => {
		const paths = ["A", "B", "C", "D"];
		expect(reorderProjectPaths(paths, "C", 0)).toEqual(["C", "A", "B", "D"]);
		expect(reorderProjectPaths(paths, "A", 2)).toEqual(["B", "C", "A", "D"]);
		expect(reorderProjectPaths(paths, "A", 99)).toEqual(["B", "C", "D", "A"]);
		expect(reorderProjectPaths(paths, "D", -3)).toEqual(["D", "A", "B", "C"]);
		expect(paths).toEqual(["A", "B", "C", "D"]);
	});

	it("applyProjectOrder 按路径顺序重排，未知/缺失项目忽略，未列出的项目保持原相对顺序追加", () => {
		const projects = [
			{ path: "A", lastUsed: 1 },
			{ path: "B", lastUsed: 2 },
			{ path: "C", lastUsed: 3 },
		];
		expect(applyProjectOrder(projects, ["C", "X", "A"]).map((p) => p.path)).toEqual(["C", "A", "B"]);
		expect(applyProjectOrder(projects, ["B", "B"]).map((p) => p.path)).toEqual(["B", "A", "C"]);
		expect(applyProjectOrder(projects, []).map((p) => p.path)).toEqual(["A", "B", "C"]);
	});

	it("sameProjectOrder 比较展示列表与服务端回传顺序", () => {
		const projects = [
			{ path: "A", lastUsed: 1 },
			{ path: "B", lastUsed: 2 },
		];
		expect(sameProjectOrder(projects, ["A", "B"])).toBe(true);
		expect(sameProjectOrder(projects, ["B", "A"])).toBe(false);
		expect(sameProjectOrder(projects, ["A"])).toBe(false);
	});
});

describe("applyProjectReorder 服务端重排规则", () => {
	const saved: ProjectOrderEntry[] = [
		{ path: "/a", lastUsed: 100 },
		{ path: "/b", lastUsed: 200 },
		{ path: "/c", lastUsed: 300 },
		{ path: "/hidden-1", lastUsed: 400 },
		{ path: "/hidden-2", lastUsed: 500 },
	];
	const discovered: ProjectOrderEntry[] = [
		{ path: "/d", lastUsed: 50 },
		{ path: "/a", lastUsed: 999 },
	];

	it("重排已知项目，保留未展示项目的相对顺序，不修改任何 lastUsed", () => {
		const out = applyProjectReorder(["/c", "/d", "/a", "/b"], saved, discovered);
		expect(out).toEqual([
			{ path: "/c", lastUsed: 300 },
			{ path: "/d", lastUsed: 50 }, // 自动发现未持久化项目沿用发现的 lastUsed
			{ path: "/a", lastUsed: 100 }, // 已有项目保持原 lastUsed，不被 discovered 的 999 覆盖
			{ path: "/b", lastUsed: 200 },
			{ path: "/hidden-1", lastUsed: 400 },
			{ path: "/hidden-2", lastUsed: 500 },
		]);
	});

	it("拒绝重复项、未知路径、空项、已删除墓碑项目与非数组", () => {
		expect(applyProjectReorder(["/a", "/a"], saved, discovered)).toBeNull();
		expect(applyProjectReorder(["/unknown"], saved, discovered)).toBeNull();
		expect(applyProjectReorder([""], saved, discovered)).toBeNull();
		expect(applyProjectReorder(["   "], saved, discovered)).toBeNull();
		expect(applyProjectReorder(["/ghost"], saved, discovered, new Set(["/ghost"]))).toBeNull();
		expect(applyProjectReorder(["/a"], saved, discovered, new Set(["/a"]))).toBeNull();
		expect(applyProjectReorder("not-array" as unknown as string[], saved, discovered)).toBeNull();
	});

	it("持久化上限 30：重排展示的 20 个 + 未展示的 10 个全部保留且隐藏相对顺序不变", () => {
		const many: ProjectOrderEntry[] = Array.from({ length: 30 }, (_, i) => ({
			path: `/p${String(i).padStart(2, "0")}`,
			lastUsed: 1000 + i,
		}));
		const requested = many
			.slice(0, 20)
			.map((p) => p.path)
			.reverse();
		const out = applyProjectReorder(requested, many, [])!;
		expect(out).toHaveLength(30);
		expect(out.slice(0, 20).map((p) => p.path)).toEqual(requested);
		expect(out.slice(20).map((p) => p.path)).toEqual(many.slice(20).map((p) => p.path));
		const lastUsed = new Map(many.map((p) => [p.path, p.lastUsed]));
		for (const p of out) expect(p.lastUsed).toBe(lastUsed.get(p.path));
	});

	it("ClientStateStore.saveProjectOrder 落盘失败时回滚内存并返回 false", () => {
		const dir = mkdtempSync(join(tmpdir(), "project-order-store-"));
		try {
			const blocked = join(dir, "blocked");
			mkdirSync(blocked);
			const store = new ClientStateStore(blocked);
			const ok = store.saveProjectOrder("c1", [{ path: "/a", lastUsed: 1 }]);
			expect(ok).toBe(false);
			expect(store.get("c1").projects).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function makeSessionCtx(store: Pick<ClientStateStore, "get" | "getRemovedProjects" | "saveProjectOrder">) {
	const emit = vi.fn();
	const ctx = Object.create(ClientSession.prototype) as Record<string, unknown>;
	ctx.clientId = "order-client";
	ctx.stateStore = store;
	ctx.emit = emit;
	ctx.projectsCache = null;
	ctx.projectsEpoch = 0;
	return { ctx, emit };
}

describe("ClientSession.reorderProjects 持久化与缓存/回推", () => {
	it("持久化新顺序、同步更新缓存、回推 projects，且不改 lastCwd/lastUsed/tombstone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "project-order-session-"));
		try {
			const file = join(dir, "client-state.json");
			const store = new ClientStateStore(file);
			store.remember("order-client", "/a");
			store.remember("order-client", "/b");
			store.remember("order-client", "/c");
			store.remember("order-client", "/hidden");
			const before = store.get("order-client");
			expect(before.projects.map((p) => p.path)).toEqual(["/hidden", "/c", "/b", "/a"]);
			const lastUsed = new Map(before.projects.map((p) => [p.path, p.lastUsed]));
			const cwdBefore = before.lastCwd;

			const { ctx, emit } = makeSessionCtx(store);
			// 模拟展示缓存：只展示前 3 个（第 4 个 /a 为未展示项）
			ctx.projectsCache = {
				at: Date.now(),
				projects: before.projects.slice(0, 3).map((p) => ({ path: p.path, lastUsed: p.lastUsed })),
			};
			const reorder = (ctx["reorderProjects"] as (paths: string[]) => Promise<void>).bind(ctx);
			await reorder(["/c", "/hidden", "/b"]);

			const after = store.get("order-client");
			expect(after.projects.map((p) => p.path)).toEqual(["/c", "/hidden", "/b", "/a"]);
			for (const p of after.projects) expect(p.lastUsed).toBe(lastUsed.get(p.path));
			expect(after.lastCwd).toBe(cwdBefore);
			expect(ctx.projectsEpoch as number).toBe(1);
			expect((ctx.projectsCache as { projects: { path: string }[] }).projects.map((p) => p.path)).toEqual([
				"/c",
				"/hidden",
				"/b",
			]);
			expect(emit).toHaveBeenCalledWith({
				type: "projects",
				projects: [
					{ path: "/c", lastUsed: lastUsed.get("/c") },
					{ path: "/hidden", lastUsed: lastUsed.get("/hidden") },
					{ path: "/b", lastUsed: lastUsed.get("/b") },
				],
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("无效顺序（重复/未知）不修改持久化，回推原排列并提示错误", async () => {
		const dir = mkdtempSync(join(tmpdir(), "project-order-invalid-"));
		try {
			const store = new ClientStateStore(join(dir, "client-state.json"));
			store.remember("order-client", "/a");
			store.remember("order-client", "/b");
			const { ctx, emit } = makeSessionCtx(store);
			ctx.projectsCache = {
				at: Date.now(),
				projects: store.get("order-client").projects.map((p) => ({ path: p.path, lastUsed: p.lastUsed })),
			};
			const reorder = (ctx["reorderProjects"] as (paths: string[]) => Promise<void>).bind(ctx);
			await reorder(["/b", "/b"]);
			expect(store.get("order-client").projects.map((p) => p.path)).toEqual(["/b", "/a"]);
			const notice = emit.mock.calls.find((c) => (c[0] as { type: string }).type === "notice")?.[0] as {
				level: string;
				text: string;
			};
			expect(notice.level).toBe("error");
			expect(notice.text).toContain("项目排序");
			const projectsMsg = emit.mock.calls.find((c) => (c[0] as { type: string }).type === "projects")?.[0] as {
				projects: { path: string }[];
			};
			expect(projectsMsg.projects.map((p) => p.path)).toEqual(["/b", "/a"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("落盘失败时回推原排列并提示保存失败（不改变缓存/持久化）", async () => {
		const store = {
			get: () => ({
				projects: [
					{ path: "/a", lastUsed: 1 },
					{ path: "/b", lastUsed: 2 },
				],
			}),
			getRemovedProjects: () => [],
			saveProjectOrder: () => false,
		};
		const { ctx, emit } = makeSessionCtx(store as unknown as ClientStateStore);
		ctx.projectsCache = {
			at: Date.now(),
			projects: [
				{ path: "/a", lastUsed: 1 },
				{ path: "/b", lastUsed: 2 },
			],
		};
		const reorder = (ctx["reorderProjects"] as (paths: string[]) => Promise<void>).bind(ctx);
		await reorder(["/b", "/a"]);
		expect(ctx.projectsEpoch as number).toBe(0);
		expect((ctx.projectsCache as { projects: { path: string }[] }).projects.map((p) => p.path)).toEqual(["/a", "/b"]);
		const notice = emit.mock.calls.find((c) => (c[0] as { type: string }).type === "notice")?.[0] as {
			text: string;
		};
		expect(notice.text).toContain("保存失败");
		const projectsMsg = emit.mock.calls.find((c) => (c[0] as { type: string }).type === "projects")?.[0] as {
			projects: { path: string }[];
		};
		expect(projectsMsg.projects.map((p) => p.path)).toEqual(["/a", "/b"]);
	});
});
