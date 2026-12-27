// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { LeftPanel } from "../../web/src/components/LeftPanel.js";
import { joinProjectPath, isValidProjectName, parentOf, MACHINE_ROOT } from "../../web/src/components/ProjectPicker.js";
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

describe("LeftPanel 标题栏操作与项目管理", () => {
	it("历史会话直接显示并重命名真实名称，不渲染独立分支标识", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [
			{
				path: "branch.jsonl",
				name: "分支会话(分支)",
				firstMessage: "Hello",
				modified: Date.now(),
				messageCount: 1,
			},
		];
		const slots = buildUiSlots([], { locale: "zh", t: (key) => key });
		const { container } = mountLeftPanel({
			sessions,
			projectSessions: { "/test": sessions },
			uiContextSession: slots["contextmenu.session"],
		});
		expect(container.querySelector(".session-title")?.textContent).toBe("分支会话(分支)");
		expect(container.querySelector(".session-fork-badge")).toBeNull();
		// 行内不再常驻重命名按钮：改走右键菜单的「重命名」
		expect(container.querySelector(".lp-tree-session-row .lp-rename")).toBeNull();
		const row = container.querySelector<HTMLElement>(".lp-tree-session-row")!;
		act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 30 })));
		const menu = getContextMenu()!;
		const rename = menu.entries.find((item) => item.id === "host:conv-rename")!;
		act(() => menu.onHostAction?.(rename, menu.target));
		expect(container.querySelector<HTMLInputElement>(".session-rename-input")?.value).toBe("分支会话(分支)");
	});

	it("无路径行按实例名提交，编辑期间行被移除也不阻塞其他会话", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, sent, render } = mountLeftPanel({
			conversations: [{ id: "temp", sessionId: "sid", title: "临时行", cwd: "/test", messageCount: 1 }],
			uiContextSession: buildUiSlots([], { locale: "zh", t: (key) => key })["contextmenu.session"],
		});
		const rename = () => {
			const row = container.querySelector(".lp-tree-session-row:has([title='临时行'])")!;
			act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
			const menu = getContextMenu()!;
			act(() =>
				menu.onHostAction?.(
					menu.entries.find((e) => e.id === "host:conv-rename")!,
					menu.target,
				),
			);
			return container.querySelector<HTMLInputElement>(".session-rename-input")!;
		};
		const input = rename();
		act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		expect(sent.at(-1)).toEqual({ type: "rename_conversation", id: "temp", name: "临时行" });
		rename();
		render({ conversations: [] });
		act(() => container.querySelector<HTMLButtonElement>(".session-item")!.click());
		expect(sent.at(-1)).toEqual({ type: "switch_session", path: "session-1.jsonl" });
	});

	it("projects=[] 时仍渲染“项目”标题栏和项目管理按钮，并保留统一树滚动区", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({ projects: [] });

		// 标题栏存在
		const projectsSection = container.querySelector(".panel-projects");
		expect(projectsSection).toBeTruthy();
		expect(projectsSection?.textContent).toContain("项目");

		// 项目管理按钮存在
		const projectActionBtn = container.querySelector(".lp-project-action");
		expect(projectActionBtn).toBeTruthy();

		expect(container.querySelector(".project-tree-scroll")).toBeTruthy();
		expect(container.querySelector(".lp-sash")).toBeNull();
	});

	it("顶部提供品牌、搜索和新建任务，底部提供设置、插件和归档，项目标题不显示数量", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const onOpenPlugins = vi.fn();
		const onNewTask = vi.fn();
		const onOpenGlobalSearch = vi.fn();
		const onOpenHistory = vi.fn(),
			onOpenSettings = vi.fn();
		const { container, sent } = mountLeftPanel({
			onOpenPlugins,
			onNewTask,
			onOpenGlobalSearch,
			onOpenHistory,
			onOpenSettings,
		});
		const footer = container.querySelectorAll<HTMLButtonElement>(".lp-footer button");
		expect(footer).toHaveLength(3);
		act(() => {
			container.querySelector<HTMLButtonElement>('.lp-footer [aria-label="已归档会话"]')!.click();
			container.querySelector<HTMLButtonElement>('.lp-footer [aria-label="设置"]')!.click();
		});
		expect(onOpenHistory).toHaveBeenCalledOnce();
		expect(onOpenSettings).toHaveBeenCalledOnce();
		const newTask = container.querySelector<HTMLButtonElement>(".lp-primary-nav > button")!;
		expect(newTask.textContent).toContain("新建任务");
		expect(container.querySelector(".lp-tree-heading")?.textContent).toBe("项目");
		expect(container.querySelector(".lp-brand-name")?.textContent).toBe("Cc");
		act(() => container.querySelector<HTMLButtonElement>(".lp-brand-search")!.click());
		expect(onOpenGlobalSearch).toHaveBeenCalledOnce();

		sent.length = 0;
		act(() => newTask.click());
		expect(onNewTask).toHaveBeenCalledOnce();
		expect(sent).toEqual([]);
		act(() => container.querySelector<HTMLButtonElement>('.lp-footer [aria-label="插件"]')!.click());
		expect(onOpenPlugins).toHaveBeenCalledOnce();
	});

	it("品牌行用侧栏图标收起面板，搜索按钮保持独立", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const onToggleCollapse = vi.fn();
		const { container } = mountLeftPanel({ collapsible: true, onToggleCollapse });
		const toggle = container.querySelector<HTMLButtonElement>(".lp-brand-toggle");
		expect(toggle).toBeTruthy();
		expect(toggle?.getAttribute("aria-label")).toBe("收起面板");
		expect(container.querySelector(".panel-collapse-btn")).toBeNull();
		act(() => toggle!.click());
		expect(onToggleCollapse).toHaveBeenCalledOnce();
	});

	it("会话删除在右键菜单中通过弹窗确认，归档立即生效并可撤销", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const slots = buildUiSlots([], { locale: "zh", t: (key) => key });
		const { container, sent } = mountLeftPanel({ uiContextSession: slots["contextmenu.session"] });
		const row = container.querySelector<HTMLElement>(".lp-tree-session-row")!;
		expect(row.querySelector(":scope > .lp-del:not(.lp-rename)")).toBeNull();

		act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 30 })));
		const menu = getContextMenu()!;
		const entry = menu.entries.find((item) => item.id === "host:conv-delete")!;
		expect(entry.hidden).not.toBe(true);
		act(() => menu.onHostAction?.(entry, menu.target));
		expect(sent.some((msg: any) => msg.type === "delete_session")).toBe(false);
		expect(document.querySelector(".confirm-dialog")?.textContent).toContain("此操作不可恢复");
		act(() => document.querySelector<HTMLButtonElement>(".confirm-dialog .btn.danger")!.click());
		expect(sent).toContainEqual({ type: "delete_session", path: "session-1.jsonl" });

		// 归档不再弹确认：立即发送 archive_session 并出现 5 秒撤销提示
		act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 30 })));
		const archiveMenu = getContextMenu()!;
		const archive = archiveMenu.entries.find((item) => item.id === "host:conv-archive")!;
		act(() => archiveMenu.onHostAction?.(archive, archiveMenu.target));
		expect(sent).toContainEqual({ type: "archive_session", path: "session-1.jsonl", archived: true });
		expect(document.querySelector(".confirm-dialog")).toBeNull();
		expect(document.querySelector(".lp-undo-toast")?.textContent).toContain("已归档「Test Session」");
		act(() => document.querySelector<HTMLButtonElement>(".lp-undo-toast-btn")!.click());
		expect(sent).toContainEqual({ type: "archive_session", path: "session-1.jsonl", archived: false });
		expect(document.querySelector(".lp-undo-toast")).toBeNull();
	});

	it("新会话在首条消息落盘前就排在项目会话第一位", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const history = Array.from({ length: 6 }, (_, index) => ({
			path: `/test/old-${index + 1}.jsonl`,
			sessionId: `old-${index + 1}`,
			name: `旧会话 ${index + 1}`,
			firstMessage: "",
			modified: 1000 - index,
			messageCount: 1,
			cwd: "/test",
		}));
		const { container } = mountLeftPanel({
			sessionFile: "/test/new.jsonl",
			activeConversationId: "conv-new",
			sessions: history,
			projectSessions: { "/test": history },
			conversations: [
				{
					id: "conv-new",
					title: "新会话",
					cwd: "/test",
					messageCount: 0,
					isStreaming: false,
					isSubagent: false,
					sessionId: "new-sid",
					sessionFile: "/test/new.jsonl",
				},
			],
		});
		const rows = [...container.querySelectorAll(".project-tree-scroll .lp-tree-session-row")];
		expect(rows).toHaveLength(5);
		expect(rows[0].textContent).toContain("新会话");
		expect(rows[0].querySelector(".session-item")?.getAttribute("aria-current")).toBe("page");
		// 旧会话保持最近活动时间倒序，未因新会话加入而乱序。
		expect(rows.slice(1).map((row) => row.querySelector(".session-title")?.textContent)).toEqual([
			"旧会话 1",
			"旧会话 2",
			"旧会话 3",
			"旧会话 4",
		]);
	});

	it("目录默认显示最近 5 个会话，点击查看更多后显示全部", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const history = Array.from({ length: 7 }, (_, index) => ({
			path: `session-${index + 1}.jsonl`,
			name: `Session ${index + 1}`,
			firstMessage: "",
			modified: 1000 - index,
			messageCount: 1,
		}));
		const { container } = mountLeftPanel({ sessions: history, projectSessions: { "/test": history } });

		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(5);
		const more = container.querySelector<HTMLButtonElement>(".lp-tree-more");
		expect(more?.textContent).toContain("查看更多(2)");
		act(() => more!.click());
		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(7);
		expect(container.querySelector(".lp-tree-more")).toBeNull();

		// 点击目录名称区域收起；重新展开后恢复最近 5 条与“查看更多”。
		const project = container.querySelector<HTMLButtonElement>(".project-item");
		act(() => project!.click());
		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(0);
		act(() => project!.click());
		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(5);
		expect(container.querySelector(".lp-tree-more")?.textContent).toContain("查看更多(2)");
	});

	it.each([false, true])("切换查看更多和收起时保留第七条当前会话（置顶 %s）", (pinned) => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const rows = Array.from({ length: 7 }, (_, i) => ({
			path: String(i),
			name: "测试" + i,
			modified: 100 - i,
			firstMessage: "",
			messageCount: 1,
			pinned,
		}));
		const { container } = mountLeftPanel({
			sessionFile: "6",
			sessions: rows,
			projectSessions: { "/test": rows },
			pinnedSessions: pinned ? rows : [],
		});
		const list = container.querySelector(pinned ? ".pinned-sessions-list" : ".project-tree-scroll")!;
		const active = () => list.querySelector("[aria-current=page] .session-title")?.textContent;
		expect(active()).toBe("测试6");
		expect(list.querySelectorAll(".session-item")).toHaveLength(5);
		act(() => list.querySelector<HTMLButtonElement>(".lp-tree-more")!.click());
		expect(list.querySelectorAll(".session-item")).toHaveLength(7);
		act(() => list.querySelector<HTMLButtonElement>(".lp-tree-less")!.click());
		expect(active()).toBe("测试6");
		expect(list.querySelectorAll(".session-item")).toHaveLength(5);
	});
	it("问卷和审批优先于运行状态，错误和后台完成各有标记", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const rows = Array.from({ length: 5 }, (_, i) => ({
			path: String(i),
			name: "测试" + i,
			modified: 100 - i,
			firstMessage: "",
			messageCount: 1,
		}));
		const conversations = rows.map(({ path }, i) => ({
			id: path,
			sessionFile: path,
			isStreaming: i < 3,
			hasQuestion: i === 0,
			sessionActivity: i === 3 ? "failed" : i === 4 ? "unread" : undefined,
		}));
		const { container } = mountLeftPanel({
			conversations,
			approvalId: "1",
			sessions: rows,
			projectSessions: { "/test": rows },
		});
		expect([...container.querySelectorAll(".lp-status")].map((el) => el.classList.item(1))).toEqual([
			"waiting",
			"waiting",
			"running",
			"failed",
			"unread",
		]);
	});
	it("同项目切换至未列出的会话只补查一次，已有会话不用补查", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { sent, render } = mountLeftPanel();
		sent.length = 0;
		render({ sessionFile: "session-1.jsonl" });
		expect(sent).toEqual([]);
		render({ sessionFile: "old.jsonl" });
		render({ sessionFile: "old.jsonl", projectSessions: { "/test": [] } });
		expect(sent).toEqual([{ type: "list_project_sessions", path: "/test" }]);
	});
	it("同一标签刷新后恢复滚动位置，后台更新不把已读位置拉回当前会话", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const store = new Map<string, string>();
		vi.stubGlobal("sessionStorage", {
			getItem: (k: string) => store.get(k),
			setItem: (k: string, v: string) => store.set(k, v),
		});
		const props = { sessionFile: "session-1.jsonl" };
		const first = mountLeftPanel(props).container.querySelector(".project-tree-scroll")!;
		first.scrollTop = 125;
		window.dispatchEvent(new Event("pagehide"));
		act(() => root!.unmount());
		const second = mountLeftPanel(props).container.querySelector(".project-tree-scroll")!;
		expect(second.scrollTop).toBe(125);
		second.scrollTop = 42;
		act(() => setAppGlobals({ workspaceRoots: ["/other"] }));
		expect(second.scrollTop).toBe(42);
	});
	it("当前项目默认展开；展开其他项目时按需请求该项目历史，不切换 cwd", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, sent } = mountLeftPanel({
			projects: [
				{ path: "/test", lastUsed: 2 },
				{ path: "/other", lastUsed: 1 },
			],
		});

		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(1);
		const otherToggle = container.querySelectorAll<HTMLButtonElement>(".lp-tree-toggle")[1];
		sent.length = 0;
		act(() => otherToggle.click());
		expect(sent).toEqual([{ type: "list_project_sessions", path: "/other" }]);
		expect(sent.some((msg: any) => msg.type === "set_cwd")).toBe(false);
		expect(otherToggle.getAttribute("aria-expanded")).toBe("true");
	});

	it("点击目录只展开或收起；外部 cwd 变化仍会自动展开当前项目", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({
			projects: [
				{ path: "/test", lastUsed: 2 },
				{ path: "/other", lastUsed: 1 },
			],
		});
		const otherProject = container.querySelectorAll<HTMLButtonElement>(".project-item")[1];
		act(() => otherProject.click());
		expect(container.querySelectorAll<HTMLButtonElement>(".lp-tree-toggle")[1].getAttribute("aria-expanded")).toBe(
			"true",
		);
		act(() => otherProject.click());
		expect(container.querySelectorAll<HTMLButtonElement>(".lp-tree-toggle")[1].getAttribute("aria-expanded")).toBe(
			"false",
		);

		act(() => setAppGlobals({ cwd: "/other" }));
		expect(container.querySelectorAll<HTMLButtonElement>(".lp-tree-toggle")[1].getAttribute("aria-expanded")).toBe(
			"true",
		);
	});

	it("标题行容器与折叠按钮不产生嵌套 button（无 button button）", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({ projects: [] });

		// 保证没有嵌套按钮
		const nestedButtons = container.querySelectorAll("button button");
		expect(nestedButtons.length).toBe(0);
	});

	it("点击项目管理按钮打开项目管理面板，点击遮罩或按 Escape 键可关闭", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({ projects: [] });

		const projectActionBtn = container.querySelector<HTMLButtonElement>(".lp-project-action");
		expect(projectActionBtn).toBeTruthy();

		// 点击打开项目管理面板
		act(() => projectActionBtn!.click());
		const dialog = container.querySelector("[role=dialog]");
		expect(dialog).toBeTruthy();

		// 按 Escape 键关闭
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		});
		expect(container.querySelector("[role=dialog]")).toBeNull();

		// 再次打开并点击遮罩关闭
		act(() => projectActionBtn!.click());
		expect(container.querySelector("[role=dialog]")).toBeTruthy();
		const backdrop = container.querySelector(".status-cwd-backdrop, .project-picker-backdrop");
		expect(backdrop).toBeTruthy();
		act(() => (backdrop as HTMLElement).click());
		expect(container.querySelector("[role=dialog]")).toBeNull();
	});

	it("项目管理面板：非法项目名称（空或含分隔符）不能发送创建消息，合法名称发送 make_dir(setAsCwd: true)", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, sent } = mountLeftPanel({ projects: [] });

		const projectActionBtn = container.querySelector<HTMLButtonElement>(".lp-project-action");
		act(() => projectActionBtn!.click());

		// 展开新建项目输入框
		const newBtn = container.querySelector<HTMLButtonElement>(".cwd-newbtn, .project-picker-newbtn");
		expect(newBtn).toBeTruthy();
		act(() => newBtn!.click());

		const input = container.querySelector<HTMLInputElement>(".cwd-newrow input, .project-picker-newrow input");
		expect(input).toBeTruthy();
		const createBtn = container.querySelector<HTMLButtonElement>(
			".cwd-newrow button.primary, .project-picker-newrow button.primary",
		);
		expect(createBtn).toBeTruthy();

		// 空名称点击
		sent.length = 0;
		act(() => createBtn!.click());
		expect(sent.filter((m: any) => m.type === "make_dir")).toHaveLength(0);

		// 包含路径分隔符
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "foo/bar");
			input!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => createBtn!.click());
		expect(sent.filter((m: any) => m.type === "make_dir")).toHaveLength(0);

		// 合法名称
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "my-new-project");
			input!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => createBtn!.click());
		const makeDirMsg = sent.find((m: any) => m.type === "make_dir") as any;
		expect(makeDirMsg).toBeTruthy();
		expect(makeDirMsg.setAsCwd).toBe(true);
		expect(makeDirMsg.path).toContain("my-new-project");
	});

	it("项目管理面板：选择现有目录发送 set_cwd", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, sent } = mountLeftPanel({ projects: [] });

		const projectActionBtn = container.querySelector<HTMLButtonElement>(".lp-project-action");
		act(() => projectActionBtn!.click());

		const chooseBtns = Array.from(
			container.querySelectorAll<HTMLButtonElement>(".cwd-choose-btn, .project-picker-choose-btn"),
		);
		expect(chooseBtns.length).toBeGreaterThan(0);

		sent.length = 0;
		act(() => chooseBtns[0].click());
		const setCwdMsg = sent.find((m: any) => m.type === "set_cwd") as any;
		expect(setCwdMsg).toBeTruthy();
		expect(setCwdMsg.path).toBeTruthy();
	});

	it("joinProjectPath 纯函数正确处理 POSIX 和 Windows 根与路径拼接", () => {
		expect(joinProjectPath("/", "foo")).toBe("/foo");
		expect(joinProjectPath("/a", "b")).toBe("/a/b");
		expect(joinProjectPath("/a/", "b")).toBe("/a/b");
		expect(joinProjectPath("C:", "foo")).toBe("C:/foo");
		expect(joinProjectPath("C:/", "foo")).toBe("C:/foo");
		expect(joinProjectPath("C:\\dir", "sub")).toBe("C:/dir/sub");
	});

	it("isValidProjectName 校验项目名称合法性", () => {
		expect(isValidProjectName("my-project")).toBe(true);
		expect(isValidProjectName("  my-project  ")).toBe(true);
		expect(isValidProjectName("")).toBe(false);
		expect(isValidProjectName("   ")).toBe(false);
		expect(isValidProjectName(".")).toBe(false);
		expect(isValidProjectName("..")).toBe(false);
		expect(isValidProjectName("foo/bar")).toBe(false);
		expect(isValidProjectName("foo\\bar")).toBe(false);
	});

	it("parentOf 返回父路径或在根处返回 null", () => {
		expect(parentOf("/")).toBeNull();
		expect(parentOf(MACHINE_ROOT)).toBeNull();
		expect(parentOf("/a")).toBe("/");
		expect(parentOf("/a/b")).toBe("/a");
		expect(parentOf("/a/b/")).toBe("/a");
		expect(parentOf("C:")).toBe(MACHINE_ROOT);
		expect(parentOf("C:/")).toBe(MACHINE_ROOT);
		expect(parentOf("C:/Users")).toBe("C:/");
		expect(parentOf("C:/Users/test")).toBe("C:/Users");
	});
});

describe("LeftPanel 会话行内嵌区", () => {
	const sectionEntry = (id: string, label: string, icon: string) => ({
		id,
		source: "host",
		slot: "leftpanel.sessions",
		label,
		kind: "action",
		icon,
		order: 10,
		align: "start",
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
	});

	it("分区别名条目不进会话行（行内无 activity/clock 原文）；插件行动作正常渲染", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({
			uiLeftSessions: [
				sectionEntry("host:lp-running", "运行的对话", "activity"),
				sectionEntry("host:lp-history", "历史对话", "clock"),
				{
					id: "plug:x:go",
					source: "plugin:x",
					slot: "leftpanel.sessions",
					label: "Go",
					kind: "action",
					order: 100,
					align: "start",
					hidden: false,
					userOverrides: [],
					arrangedBy: [],
				},
			],
		});
		const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".lp-slot-btn"));
		// 只有插件那一条；分区别名两条被过滤（以前会按原文画出 activity/clock）
		expect(buttons).toHaveLength(1);
		expect(buttons[0]?.getAttribute("aria-label")).toBe("Go");
		expect(buttons.every((b) => !/activity|clock/.test(b.textContent ?? ""))).toBe(true);
	});

	it("内嵌区为空时不留 .lp-slot-sessions 占位（会话行 DOM 与旧版一致）", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({
			uiLeftSessions: [
				sectionEntry("host:lp-projects", "最近项目", "folder"),
				sectionEntry("host:lp-running", "运行的对话", "activity"),
				sectionEntry("host:lp-history", "历史对话", "clock"),
			],
		});
		expect(container.querySelector(".lp-slot-sessions")).toBeNull();
		expect(container.querySelector(".lp-slot-btn")).toBeNull();
	});

	it("置顶区为空时隐藏；置顶会话只在全局区显示一次", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const pinned = {
			path: "/sessions/pinned.jsonl",
			name: "跨项目置顶",
			firstMessage: "",
			messageCount: 1,
			modified: 1,
			pinned: true,
		};
		const { container } = mountLeftPanel({
			pinnedSessions: [pinned],
			sessions: [pinned],
			projectSessions: { "/test": [pinned] },
		});
		expect(container.querySelector(".pinned-sessions-section")?.textContent).toContain("置顶会话");
		expect(container.querySelector(".pinned-sessions-section")?.textContent).not.toContain("(1)");
		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(1);
		expect(container.querySelector(".pinned-sessions-list .lp-tree-session-row")).not.toBeNull();
	});

	it("点击置顶会话后，运行中的对话不会把置顶会话重新合入项目列表", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const pinned = {
			path: "/test/a.jsonl",
			sessionId: "s1",
			name: "置顶会话",
			firstMessage: "",
			messageCount: 1,
			modified: 1,
			pinned: true,
		};
		const { container } = mountLeftPanel({
			pinnedSessions: [pinned],
			sessions: [pinned],
			projectSessions: { "/test": [pinned] },
			activeConversationId: "c1",
			conversations: [
				{
					id: "c1",
					sessionId: "s1",
					sessionFile: "/test/a.jsonl",
					title: "置顶会话",
					messageCount: 1,
					cwd: "/test",
				},
			],
		});
		expect(container.querySelector(".pinned-sessions-list .lp-tree-session-row")).not.toBeNull();
		expect(container.querySelector(".project-tree-scroll .lp-tree-session-row")).toBeNull();
		expect(container.querySelectorAll(".lp-tree-session-row")).toHaveLength(1);
	});
});

describe("LeftPanel 会话行快捷操作", () => {
	it("会话行提供置顶与归档按钮，点击不触发会话切换", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, sent } = mountLeftPanel();
		const pin = container.querySelector<HTMLButtonElement>(".lp-tree-session-row .lp-pin")!;
		const archive = container.querySelector<HTMLButtonElement>(".lp-tree-session-row .lp-archive")!;
		expect(pin.getAttribute("aria-label")).toBe("置顶会话");
		expect(archive.getAttribute("aria-label")).toBe("归档");
		// 归档按钮在置顶按钮右侧
		expect(pin.compareDocumentPosition(archive) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		sent.length = 0;
		act(() => pin.click());
		expect(sent).toEqual([{ type: "pin_session", path: "session-1.jsonl", pinned: true }]);

		sent.length = 0;
		act(() => archive.click());
		expect(sent).toEqual([{ type: "archive_session", path: "session-1.jsonl", archived: true }]);
		expect(archive.disabled).toBe(true);
		// 请求在途时再次点击不会重复发送。
		act(() => archive.click());
		expect(sent).toEqual([{ type: "archive_session", path: "session-1.jsonl", archived: true }]);
		expect(sent.some((msg: any) => msg.type === "switch_session")).toBe(false);
		expect(document.querySelector(".confirm-dialog")).toBeNull();
		expect(document.querySelector(".lp-undo-toast")?.textContent).toContain("已归档「Test Session」");
	});

	it("置顶会话悬停时显示取消置顶；归档后撤销恢复原会话与置顶状态", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const pinned = {
			path: "/sessions/pinned.jsonl",
			name: "置顶会话",
			firstMessage: "",
			messageCount: 1,
			modified: 1,
			pinned: true,
		};
		const { container, sent } = mountLeftPanel({
			pinnedSessions: [pinned],
			sessions: [],
			projectSessions: { "/test": [] },
		});
		const row = container.querySelector<HTMLElement>(".pinned-sessions-list .lp-tree-session-row")!;
		const pin = row.querySelector<HTMLButtonElement>(".lp-pin")!;
		expect(pin.getAttribute("aria-label")).toBe("取消置顶");
		sent.length = 0;
		act(() => pin.click());
		expect(sent).toEqual([{ type: "pin_session", path: "/sessions/pinned.jsonl", pinned: false }]);

		sent.length = 0;
		act(() => row.querySelector<HTMLButtonElement>(".lp-archive")!.click());
		expect(sent).toEqual([{ type: "archive_session", path: "/sessions/pinned.jsonl", archived: true }]);
		expect(document.querySelector(".lp-undo-toast")?.textContent).toContain("已归档「置顶会话」");

		sent.length = 0;
		act(() => document.querySelector<HTMLButtonElement>(".lp-undo-toast-btn")!.click());
		expect(sent).toEqual([
			{ type: "archive_session", path: "/sessions/pinned.jsonl", archived: false },
			{ type: "pin_session", path: "/sessions/pinned.jsonl", pinned: true },
		]);
		expect(document.querySelector(".lp-undo-toast")).toBeNull();
	});

	it("自动标题按本地规则清洗，手动命名保持不变", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const raw = "请帮我检查一下这个项目的代码是否存在内存泄漏问题，顺便看看性能";
		const sessions = [
			{ path: "auto.jsonl", name: "", firstMessage: raw, modified: 2, messageCount: 1 },
			{ path: "manual.jsonl", name: "我的自定义标题", firstMessage: "请帮我优化代码", modified: 1, messageCount: 1 },
		];
		const { container } = mountLeftPanel({ sessions, projectSessions: { "/test": sessions } });
		const titles = Array.from(container.querySelectorAll(".session-title")).map((el) => el.textContent);
		expect(titles).toEqual(["检查项目代码", "我的自定义标题"]);
	});

	it("撤销提示 5 秒后自动消失", () => {
		vi.useFakeTimers();
		try {
			setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
			const { container } = mountLeftPanel();
			act(() => container.querySelector<HTMLButtonElement>(".lp-tree-session-row .lp-archive")!.click());
			expect(document.querySelector(".lp-undo-toast")).not.toBeNull();
			act(() => {
				vi.advanceTimersByTime(4999);
			});
			expect(document.querySelector(".lp-undo-toast")).not.toBeNull();
			act(() => {
				vi.advanceTimersByTime(1);
			});
			expect(document.querySelector(".lp-undo-toast")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});
