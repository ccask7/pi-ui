// @vitest-environment jsdom
/**
 * 记忆视图 V3 冒烟测试：真的把管理界面挂到 DOM，验证列表+详情、五个入口与新建表单可用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const now = Date.now();
const records = [
	{
		id: "m1",
		schema: 3,
		type: "pitfall",
		scope: "project",
		scopeKey: "d:/proj",
		content: "迁移前必须先停服务，否则锁表",
		excerpt: "锁表报错原文",
		tags: ["db"],
		topics: ["数据库"],
		importance: 4,
		version: 1,
		versions: [],
		createdAt: now - 86_400_000,
		updatedAt: now,
		lastVerifiedAt: now,
		status: "active",
		computedStatus: "active",
		scopeKind: "project",
		reviewDueAt: now + 30 * 86_400_000,
		pinned: false,
		quarantined: false,
		source: { kind: "user", conversationId: "c1" },
		author: "user",
	},
	{
		id: "m2",
		schema: 3,
		type: "fact",
		scope: "project",
		scopeKey: "d:/proj",
		content: "后端端口是 8765",
		excerpt: "",
		tags: [],
		topics: [],
		importance: 3,
		version: 1,
		versions: [],
		createdAt: now,
		updatedAt: now,
		lastVerifiedAt: now,
		status: "needs_review",
		computedStatus: "needs_review",
		scopeKind: "project",
		reviewDueAt: now - 1000,
		pinned: false,
		quarantined: false,
		source: { kind: "user" },
		author: "user",
	},
];

function storePayload() {
	return {
		ok: true,
		now,
		readonly: false,
		conversationId: "c1",
		projectId: "d:/proj",
		mode: "standard",
		conversationMode: "standard",
		runMode: null,
		projectOnly: false,
		temporary: false,
		records,
		handoffs: [],
		provided: [],
		tasks: {},
		blacklistCount: 0,
		excludes: { conversations: 0, messages: 0 },
		trash: [],
		cost: {},
		undo: [],
		backups: [],
		settings: {},
		pendingCount: 1,
	};
}

let cleanup: (() => void) | null = null;

beforeEach(() => {
	globalThis.fetch = vi.fn(async () => ({
		ok: true,
		json: async () => storePayload(),
	})) as unknown as typeof fetch;
	Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
	cleanup?.();
	cleanup = null;
	vi.restoreAllMocks();
});

async function mountView() {
	const entry = (await import("../../plugins/memory/client/entry.mjs")) as {
		default: { mount: (el: HTMLElement, ctx: unknown) => () => void };
	};
	const host = document.createElement("div");
	document.body.appendChild(host);
	cleanup = entry.default.mount(host, {});
	await new Promise((r) => setTimeout(r, 80));
	return host;
}

describe("记忆视图挂载（V3）", () => {
	it("挂载后显示工具栏、五个入口、列表与详情", async () => {
		const host = await mountView();
		expect(host.querySelector('[data-act="new"]')).toBeTruthy();
		expect(host.querySelector('[data-act="refresh"]')).toBeTruthy();
		const tabs = [...host.querySelectorAll("[data-tab]")].map((el) => el.getAttribute("data-tab"));
		expect(tabs).toEqual(["memories", "handoffs", "history", "pending", "more"]);
		const rows = host.querySelectorAll(".mem-row");
		expect(rows.length).toBe(1); // 默认筛选「有效」，待复核条目进入待处理
		expect(host.querySelector(".mem-detail")?.textContent).toContain("迁移前必须先停服务");
		expect(host.querySelector('[data-role="tabs"]')?.textContent).toContain("待处理");
	});

	it("点击条目切换详情、点新建显示保存表单", async () => {
		const host = await mountView();
		const row = host.querySelector(".mem-row") as HTMLElement;
		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await new Promise((r) => setTimeout(r, 10));
		expect(host.querySelector(".mem-detail")?.textContent).toContain("迁移前必须先停服务");
		const newBtn = host.querySelector('[data-act="new"]') as HTMLElement;
		newBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await new Promise((r) => setTimeout(r, 10));
		expect(host.querySelector('[data-op="save-form"]')).toBeTruthy();
		expect(host.textContent).toContain("保存到记忆");
	});

	it("待处理、继续工作、查历史、更多与设置入口都能切换", async () => {
		const host = await mountView();
		for (const [tab, text] of [
			["pending", "待确认与待复核"],
			["handoffs", "任务交接"],
			["history", "复用宿主会话搜索"],
			["more", "成本统计"],
		]) {
			const btn = host.querySelector(`[data-tab="${tab}"]`) as HTMLElement;
			btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			await new Promise((r) => setTimeout(r, 10));
			expect(host.textContent).toContain(text);
		}
	});
});
