// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { chatReducer, initialChatState } from "../../web/src/use-chat.js";
import { LeftPanel } from "../../web/src/components/LeftPanel.js";
// 独立复验文件。将本文件置于 app/tests/unit/ 后单独运行。
import { LanguageProvider } from "../../web/src/i18n.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { buildUiSlots } from "../../web/src/ui-slots.js";
import { getContextMenu, resetContextMenu } from "../../web/src/context-menu-state.js";

let root: Root | null = null;

/** 内存 localStorage：某些 jsdom/CI 环境的存储不可写，桩掉以保证语言确定为中文。 */
function stubZhStorage() {
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
	} as unknown as Storage);
	localStorage.setItem("ccui:lang", "zh");
}

function mountLeftPanel(overrides: Record<string, unknown> = {}) {
	stubZhStorage();
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	const sent: unknown[] = [];
	const panelSend = (msg: unknown) => {
		sent.push(msg);
		return true;
	};
	const props = {
		active: true,
		sessionFile: null,
		conversations: [],
		elsewhere: [],
		sessions: [
			{
				path: "session-1.jsonl",
				name: "Test Session",
				firstMessage: "Hello",
				modified: Date.now(),
				messageCount: 1,
			},
		],
		projectSessions: {
			"/test": [
				{
					path: "session-1.jsonl",
					name: "Test Session",
					firstMessage: "Hello",
					modified: Date.now(),
					messageCount: 1,
				},
			],
		},
		projects: [{ path: "/test", lastUsed: Date.now() }],
		activeConversationId: "",
		onOpenPlugins: () => {},
		onNewTask: () => {},
		pluginsActive: false,
		onOpenGlobalSearch: () => {},
		panelSend,
		pathCompletions: [
			{ name: "sub1", path: "/test/sub1", type: "dir" as const },
			{ name: "sub2", path: "/test/sub2", type: "dir" as const },
			{ name: "file.txt", path: "/test/file.txt", type: "file" as const },
		],
		...overrides,
	};
	const render = (patch: Record<string, unknown> = {}) =>
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					createElement(LeftPanel as any, { ...props, ...patch }),
				),
			);
		});
	render();
	return { container, sent, render };
}

afterEach(() => {
	vi.unstubAllGlobals();
	resetAppGlobals();
	resetContextMenu();
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

const p = "/test",
	q = "/other";
function item(name: string, cwd = p) {
	return {
		name,
		sessionId: name,
		path: cwd + "/" + name + ".jsonl",
		cwd,
		messageCount: 2,
		modified: name.charCodeAt(0),
		firstMessage: name,
		pinned: false,
	};
}
const A = item("A"),
	B = item("B"),
	C = item("C");
function opened(s: typeof A) {
	return {
		sessionId: s.sessionId,
		sessionFile: s.path,
		id: "c" + s.sessionId,
		title: s.name,
		messageCount: 2,
		isStreaming: false,
		isSubagent: false,
		cwd: s.cwd,
	};
}
const hist = (sessions: any[]) => ({ sessions, projectSessions: { [p]: sessions } });
function mount(opts: any = {}) {
	sessionStorage.clear();
	setAppGlobals({ cwd: p, ready: true, status: "open", workspaceRoots: [] });
	const { container, render, sent } = mountLeftPanel({
		...hist([C, B, A]),
		activeConversationId: "cA",
		sessionFile: A.path,
		conversations: [opened(A), opened(B)],
		projects: [
			{ path: p, lastUsed: 3 },
			{ path: q, lastUsed: 2 },
		],
		uiContextSession: buildUiSlots([], { locale: "zh", t: (k) => k })["contextmenu.session"],
		...opts,
	});
	const names = (sel = "") => Array.from(container.querySelectorAll(sel + " .session-title"), (n) => n.textContent);
	const row = (name: string) =>
		Array.from(container.querySelectorAll<HTMLButtonElement>(".session-item")).find(
			(b) => b.querySelector(".session-title")?.textContent === name,
		)!;
	const nav = () => sent.filter((m: any) => m.type.startsWith("switch_")).map((m: any) => m.path || m.id);
	return { container, render, sent, names, row, nav };
}
it("01 已打开的置顶 A 归档后隐藏，撤销后只恢复一行", () => {
	const pin = { ...A, pinned: true };
	const m = mount();
	act(() => m.row("A").closest(".lp-tree-session-row")!.querySelector<HTMLButtonElement>(".lp-pin")!.click());
	expect(m.sent).toContainEqual({ type: "pin_session", path: A.path, pinned: true });
	m.render({ ...hist([C, B, pin]), pinnedSessions: [pin] });
	act(() => m.container.querySelector<HTMLButtonElement>(".pinned-sessions-list .lp-archive")!.click());
	expect(m.sent).toContainEqual({ type: "archive_session", path: A.path, archived: true });
	m.render({ ...hist([C, B]), pinnedSessions: [] });
	const after = m.names();
	act(() => m.container.querySelector<HTMLButtonElement>(".lp-undo-toast-btn")!.click());
	expect(m.sent.slice(-2)).toEqual([
		{ type: "archive_session", path: A.path, archived: false },
		{ type: "pin_session", path: A.path, pinned: true },
	]);
	m.render({ ...hist([C, B, pin]), pinnedSessions: [pin] });
	expect(m.names(".pinned-sessions-list")).toEqual(["A"]);
	expect(m.names(".project-tree-scroll")).toEqual(["C", "B"]);
	expect(after).toEqual(["C", "B"]);
});
for (const target of ["C", "B"])
	it("02 确认前 A → " + target + " → A", () => {
		const m = mount();
		act(() => m.row(target).click());
		const req = m.sent.find((e: any) => e.type.startsWith("switch_")) as any;
		const state = chatReducer(
			{ ...initialChatState(), activeConversationId: "cA" },
			{
				type: "switch_begin",
				requestId: 1,
				kind: req.type === "switch_session" ? "session" : "conversation",
				target: req.path || req.id,
			},
		);
		m.render({ pendingSessionPath: state.pendingSessionPath, pendingConversationId: state.pendingConversationId });
		const busy = m.row(target).getAttribute("aria-busy");
		act(() => m.row("A").click());
		expect({ nav: m.nav().map((x: string) => (x === "cA" ? A.path : x)), busy }).toEqual({
			nav: [target === "B" ? "cB" : C.path, A.path],
			busy: "true",
		});
	});
it("03 切项目后等待历史期间不显示旧项目会话", () => {
	const m = mount();
	act(() => {
		setAppGlobals({ cwd: q });
	});
	m.render({ sessionFile: null, activeConversationId: "cQ" });
	const sel = '[data-project-path="/other"]';
	expect(m.container.querySelector(sel + " .lp-tree-children")).toBeTruthy();
	const before = m.names(sel);
	m.render({ sessions: [item("X", q)], projectSessions: { [p]: [C, B, A], [q]: [item("X", q)] } });
	expect(m.names(sel)).toEqual(["X"]);
	expect(before).toEqual([]);
});
it("04 展开后遵守全局置顶顺序", () => {
	const pins = [A, item("X", q), B, item("Y", q), C, item("Z", q)].map((s) => ({ ...s, pinned: true }));
	const m = mount({ ...hist(pins.filter((x) => x.cwd === p)), pinnedSessions: pins });
	act(() => m.container.querySelector<HTMLButtonElement>(".pinned-sessions-list .lp-tree-more")?.click());
	expect(m.names(".pinned-sessions-list")).toEqual(pins.map((x) => x.name));
});
it("04a 置顶消息先到，按钮能取消置顶", () => {
	const m = mount();
	m.render({ pinnedSessions: [{ ...A, pinned: true }] });
	expect(m.names().filter((x) => x === "A")).toHaveLength(1);
	const button = m.container.querySelector<HTMLButtonElement>(".pinned-sessions-list .lp-pin")!;
	const label = button.getAttribute("aria-label");
	act(() => button.click());
	expect({ label, action: m.sent.at(-1) }).toEqual({
		label: "取消置顶",
		action: { type: "pin_session", path: A.path, pinned: false },
	});
});
it("04b 历史先到，目标行不消失", () => {
	const m = mount();
	m.render({ ...hist([C, B, { ...A, pinned: true }]) });
	expect(m.names().filter((x) => x === "A")).toHaveLength(1);
});
it("05 无路径行重命名可退出并继续切换", () => {
	const m = mount({ conversations: [opened(A), { ...opened(item("N")), sessionFile: undefined }] });
	act(() => {
		m.row("N")
			.closest(".lp-tree-session-row")!
			.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 30 }));
	});
	const menu = getContextMenu()!;
	const entry = menu.entries.find((e) => e.id === "host:conv-rename")!;
	expect(entry.hidden).not.toBe(true);
	act(() => {
		menu.onHostAction?.(entry, menu.target);
	});
	const input = m.container.querySelector<HTMLInputElement>(".session-rename-input");
	act(() => {
		input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	act(() => m.row("C").click());
	expect({ input: !!input, nav: m.nav() }).toEqual({ input: true, nav: [C.path] });
});
it("06 预分配路径、首发、落盘及命名后保持单行选中", () => {
	const N = { ...item("N"), modified: Date.now() };
	const m = mount({
		conversations: [{ ...opened(N), messageCount: 0 }],
		sessionFile: N.path,
		activeConversationId: "cN",
	});
	expect(m.names()).toEqual(["N", "C", "B", "A"]);
	m.render({ conversations: [{ ...opened(N), messageCount: 1, isStreaming: true }] });
	expect(m.names()).toEqual(["N", "C", "B", "A"]);
	for (const name of ["N", "Named"]) {
		m.render({ ...hist([{ ...N, name }, C, B, A]), conversations: [opened(N)] });
		expect(m.names()).toEqual([name, "C", "B", "A"]);
		expect(m.row(name).getAttribute("aria-current")).toBe("page");
	}
});
it("07 选中父会话时增删成员关系", () => {
	const m = mount();
	for (const links of [[{ linkId: "l", childSessionId: "B", parentSessionId: "A", createdAt: 2 }], []]) {
		m.render({ collab: { [p]: { links, tasks: [], revision: 2 - links.length } } });
		expect(m.names()).toEqual(links.length ? ["C", "A"] : ["C", "B", "A"]);
		expect(m.row("A").getAttribute("aria-current")).toBe("page");
	}
});
