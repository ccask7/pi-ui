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

	it("memory:save 按 clientId+conversationId+messageId 精确读取，失败不打开空白窗口", async () => {
		const handlers = new Map<
			string,
			(
				itemId: string,
				value?: string,
				target?: { id: string; kind?: string; label?: string; conversationId?: string },
			) => unknown
		>();
		(window as unknown as { __piWebUiHost?: unknown }).__piWebUiHost = {
			onUiAction: (name: string, handler: typeof handlers extends Map<string, infer H> ? H : never) => {
				handlers.set(name, handler);
				return () => {};
			},
		};
		sessionStorage.setItem("pi-web-client-id", "client-a");
		const calls: Array<{ url: string; headers: Record<string, string> }> = [];
		vi.resetModules();
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const headers = (init?.headers ?? {}) as Record<string, string>;
			calls.push({ url, headers });
			if (!url.includes("/message")) return { ok: true, json: async () => storePayload() };
			const u = new URL(url, "http://localhost");
			const conv = u.searchParams.get("conversationId") ?? "";
			const id = u.searchParams.get("messageId") ?? "";
			const map: Record<
				string,
				{ ok: boolean; conversationId: string; messageId: string; role: string; text: string }
			> = {
				"convA|mA": { ok: true, conversationId: "convA", messageId: "mA", role: "user", text: "A 整条正文" },
				"convA|mB": { ok: true, conversationId: "convA", messageId: "mB", role: "user", text: "B 整条正文" },
				"convB|mA": { ok: true, conversationId: "convB", messageId: "mA", role: "user", text: "B 会话同 ID 消息" },
			};
			return {
				ok: true,
				json: async () =>
					map[`${conv}|${id}`] ?? { ok: false, text: "找不到该消息（可能仍在生成、已切换对话或已删除）。" },
			};
		}) as unknown as typeof fetch;
		document.body.insertAdjacentHTML(
			"beforeend",
			'<div data-msg-id="mA">A 文本</div><div data-msg-id="mB">B 文本</div>',
		);
		const clearUi = () => document.querySelectorAll(".mem-overlay, .mem-toast").forEach((el) => el.remove());
		try {
			await import("../../plugins/memory/client/entry.mjs");
			const save = handlers.get("memory:save")!;
			expect(save).toBeTypeOf("function");
			const nodeA = document.querySelector('[data-msg-id="mA"]')!.firstChild!;
			const contentValue = () =>
				document.querySelector<HTMLTextAreaElement>(
					".mem-overlay textarea[data-f='content'], .mem-overlay [data-f='content']",
				)?.value ?? "";

			vi.spyOn(window, "getSelection").mockReturnValue({
				toString: () => "",
				anchorNode: null,
				focusNode: null,
			} as unknown as Selection);
			await save("save-message", undefined, { id: "mA", kind: "message", label: "A", conversationId: "convA" });
			expect(contentValue()).toBe("A 整条正文");
			expect(calls.at(-1)?.url).toContain("conversationId=convA");
			expect(calls.at(-1)?.url).toContain("messageId=mA");
			expect(calls.at(-1)?.headers["x-pi-client-id"]).toBe("client-a");
			clearUi();

			// 同 messageId 在另一会话有不同正文：必须按 conversationId 精确取。
			await save("save-message", undefined, { id: "mA", kind: "message", label: "A", conversationId: "convB" });
			expect(contentValue()).toBe("B 会话同 ID 消息");
			clearUi();

			vi.spyOn(window, "getSelection").mockReturnValue({
				toString: () => "A 文本",
				anchorNode: nodeA,
				focusNode: nodeA,
			} as unknown as Selection);
			await save("save-message", undefined, { id: "mA", kind: "message", label: "A", conversationId: "convA" });
			expect(contentValue()).toBe("A 文本");
			clearUi();

			// 选中 A 的消息文本却点击 B 的保存动作：不采用 A 的选区，回落到 B 的整条消息。
			await save("save-message", undefined, { id: "mB", kind: "message", label: "B", conversationId: "convA" });
			expect(contentValue()).toBe("B 整条正文");
			clearUi();

			// 缺少 conversationId：不猜测全局活跃会话，不打开空白保存窗口。
			await save("save-message", undefined, { id: "mA", kind: "message", label: "A" });
			expect(document.querySelector(".mem-overlay")).toBeNull();
			expect(document.querySelector(".mem-toast")?.textContent).toContain("缺少消息所属对话");
			clearUi();

			// 正在生成的消息取不到：提示失败，不打开空白保存窗口。
			await save("save-message", undefined, {
				id: "stream-1",
				kind: "message",
				label: "生成中",
				conversationId: "convA",
			});
			expect(document.querySelector(".mem-overlay")).toBeNull();
			expect(document.querySelector(".mem-toast")?.textContent).toContain("仍在生成");
			clearUi();
		} finally {
			clearUi();
			document.querySelectorAll("[data-msg-id]").forEach((el) => el.remove());
			sessionStorage.removeItem("pi-web-client-id");
			delete (window as unknown as { __piWebUiHost?: unknown }).__piWebUiHost;
		}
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
