// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSessionStatus } from "../../web/src/collab-status.js";
import { CollabStatusIcon } from "../../web/src/components/CollabStatusIcon.js";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LeftPanel } from "../../web/src/components/LeftPanel.js";
import { getContextMenu, resetContextMenu } from "../../web/src/context-menu-state.js";
import { ChatTabBar } from "../../web/src/components/ChatTabBar.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import type { CollabTaskSummary, ToolStatus, UiMessage, UiState } from "../../web/src/types.js";

function task(over: Partial<CollabTaskSummary> = {}): CollabTaskSummary {
	return {
		taskId: "t1",
		linkId: "l1",
		parentSessionId: "p1",
		targetSessionId: "c1",
		title: "task",
		status: "running",
		createdAt: 1000,
		...over,
	};
}

describe("collab unified status resolver", () => {
	it("prioritizes question > waiting > executing > failure and clears finished rounds", () => {
		expect(resolveSessionStatus({ task: task({ status: "starting" }) }).kind).toBe("waiting");
		expect(resolveSessionStatus({ task: task({ status: "running" }) }).kind).toBe("executing");
		expect(resolveSessionStatus({ task: task({ status: "running", pending: "approval" }) })).toEqual({
			kind: "question",
			labelKey: "collabPendingApproval",
		});
		expect(resolveSessionStatus({ task: task({ status: "running", pending: "question" }) }).kind).toBe("question");
		expect(resolveSessionStatus({ task: task({ status: "running", pending: "retry" }) })).toEqual({
			kind: "waiting",
			labelKey: "collabPendingRetry",
		});
		expect(
			resolveSessionStatus({ conv: { isStreaming: true, collabWaiting: true, lastRunKind: "personal", lastRunAt: 1 } }),
		).toEqual({ kind: "waiting", labelKey: "collabStatusWaitingMembers" });
		expect(resolveSessionStatus({ conv: { isStreaming: true } }).kind).toBe("executing");
		expect(resolveSessionStatus({ task: task({ status: "failed", endedAt: 2000 }) }).kind).toBe("failure");
		expect(resolveSessionStatus({ task: task({ status: "interrupted" }) }).labelKey).toBe("collabTaskInterrupted");
		expect(resolveSessionStatus({ task: task({ status: "succeeded" }) }).kind).toBe("none");
		expect(resolveSessionStatus({ task: task({ status: "stopped" }) }).kind).toBe("none");
		// A newer personal run clears a previous failed task's alert.
		expect(
			resolveSessionStatus({
				task: task({ status: "failed", endedAt: 2000 }),
				conv: { lastRunKind: "personal", lastRunAt: 3000 },
			}).kind,
		).toBe("none");
		expect(
			resolveSessionStatus({
				task: task({ status: "failed", endedAt: 2000 }),
				conv: { lastRunKind: "personal", lastRunAt: 3000, isStreaming: true },
			}).kind,
		).toBe("executing");
	});
});

function mountMessageList(overlay?: Parameters<typeof MessageList>[0]["collabTaskOverlay"]) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
	} as unknown as Storage);
	localStorage.setItem("ccui:lang", "zh");
	vi.stubGlobal("fetch", async () => {
		throw new Error("offline");
	});
	const box = document.createElement("div");
	const root = createRoot(box);
	const render = (messages: UiMessage[], nextOverlay = overlay, isStreaming = false) => {
		const state = {
			messages,
			streamingMessage: null,
			isStreaming,
			queue: { steering: [], followUp: [] },
		} as unknown as UiState;
		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(MessageList, {
						state,
						liveOutputs: new Map(),
						toolStatuses: new Map<string, ToolStatus>(),
						collabTaskOverlay: nextOverlay,
					}),
				),
			),
		);
	};
	return { box, render, root };
}

describe("MessageList collaboration dispatch overlay", () => {
	let root: Root | null = null;
	afterEach(() => {
		const r = root;
		if (r) act(() => r.unmount());
		root = null;
		document.body.innerHTML = "";
		vi.unstubAllGlobals();
	});

	it("shows the instruction card instead of empty template until formal input arrives", () => {
		const base = {
			taskId: "t1",
			title: "任务",
			status: "starting" as const,
			createdAt: 1000,
			inputEntryId: "entry-input-1",
		};
		const m = mountMessageList({ ...base, instruction: "完整任务指令" });
		root = m.root;
		m.render([], { ...base, instruction: "完整任务指令" });
		expect(m.box.querySelector(".collab-task-temp")?.textContent).toContain("完整任务指令");
		expect(m.box.querySelector(".empty-state")).toBeNull();
		// A later unrelated user message (different entry id) must NOT hide the card.
		m.render(
			[
				{
					id: "u-other",
					role: "user",
					entryId: "entry-other",
					timestamp: 9999,
					content: [{ type: "text", text: "另一条消息" }],
				},
			],
			{ ...base, instruction: "完整任务指令" },
		);
		expect(m.box.querySelector(".collab-task-temp")).not.toBeNull();
		// The task's own persisted input entry replaces the temporary card.
		m.render(
			[
				{
					id: "u-other",
					role: "user",
					entryId: "entry-other",
					timestamp: 9999,
					content: [{ type: "text", text: "另一条消息" }],
				},
				{
					id: "u1",
					role: "user",
					entryId: "entry-input-1",
					timestamp: 1010,
					content: [{ type: "text", text: "完整任务指令" }],
				},
			],
			{ ...base, instruction: "完整任务指令" },
		);
		expect(m.box.querySelector(".collab-task-temp")).toBeNull();
		// Repeated identical instruction: an older message doesn't hide the new card.
		m.render(
			[
				{
					id: "u0",
					role: "user",
					entryId: "entry-input-1",
					timestamp: 500,
					content: [{ type: "text", text: "完整任务指令" }],
				},
			],
			{
				...base,
				taskId: "t2",
				createdAt: 2000,
				inputEntryId: "entry-input-2",
				instruction: "完整任务指令",
			},
		);
		expect(m.box.querySelector(".collab-task-temp")).not.toBeNull();
	});

	it("shows a failed pre-start task with reason and keeps the instruction visible", () => {
		const overlay = {
			taskId: "tf",
			title: "失败任务",
			status: "failed" as const,
			createdAt: 1000,
			errorCode: "NOT_STARTED",
			errorMessage: "输入被扩展接管",
			instruction: "原始指令正文",
		};
		const m = mountMessageList(overlay);
		root = m.root;
		m.render([], overlay);
		const card = m.box.querySelector(".collab-task-temp");
		expect(card?.textContent).toContain("未执行");
		expect(card?.textContent).toContain("输入被扩展接管");
		expect(card?.textContent).toContain("原始指令正文");
		// Finished task -> no card (a real message renders instead of empty template).
		m.render([{ id: "u", role: "user", timestamp: 2000, content: [{ type: "text", text: "done" }] }], {
			...overlay,
			status: "succeeded",
		});
		expect(m.box.querySelector(".collab-task-temp")).toBeNull();
	});
});

function mountLeft(overrides: Record<string, unknown> = {}) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
	} as unknown as Storage);
	localStorage.setItem("ccui:lang", "zh");
	setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
	const box = document.createElement("div");
	document.body.appendChild(box);
	const root = createRoot(box);
	const sent: unknown[] = [];
	const props = {
		active: true,
		sessionFile: null,
		conversations: [],
		sessions: [],
		projectSessions: { "/test": [] },
		pinnedSessions: [],
		projects: [{ path: "/test", lastUsed: 1 }],
		activeConversationId: "",
		onOpenPlugins: () => {},
		onNewTask: () => {},
		pluginsActive: false,
		onOpenGlobalSearch: () => {},
		panelSend: (m: unknown) => {
			sent.push(m);
			return true;
		},
		...overrides,
	};
	const render = (patch: Record<string, unknown> = {}) =>
		act(() => {
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(LeftPanel as unknown as React.ComponentType<Record<string, unknown>>, { ...props, ...patch }),
				),
			);
		});
	render();
	return { box, render, root, sent };
}

describe("LeftPanel collaboration tree/status", () => {
	let root: Root | null = null;
	afterEach(() => {
		const r = root;
		if (r) act(() => r.unmount());
		root = null;
		resetAppGlobals();
		resetContextMenu();
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("renders AI-created empty-project member tree, auto-expands once, and collapses to a count badge", () => {
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "主会话",
			firstMessage: "",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
		};
		const child = {
			path: "/test/c.jsonl",
			sessionId: "c1",
			name: "成员",
			firstMessage: "",
			messageCount: 1,
			modified: 90,
			cwd: "/test",
		};
		const baseProps = {
			sessionFile: parent.path,
			activeConversationId: "conv-p",
			conversations: [
				{
					id: "conv-p",
					title: "主会话",
					cwd: "/test",
					messageCount: 1,
					isStreaming: true,
					isSubagent: false,
					sessionId: "p1",
					sessionFile: parent.path,
				},
			],
			sessions: [parent, child],
			projectSessions: { "/test": [parent, child] },
		};
		const m = mountLeft({
			...baseProps,
			collab: {},
		});
		root = m.root;
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 10 };
		const taskRunning = task({ taskId: "tr", linkId: "l1", targetSessionId: "c1", status: "running", createdAt: 20 });
		const taskStarting = task({
			taskId: "ts",
			linkId: "l1",
			targetSessionId: "c1",
			status: "starting",
			createdAt: 30,
			pending: "question",
		});
		// Relation lands for the active parent -> auto-expands, child visible with status icon.
		m.render({ ...baseProps, collab: { "/test": { revision: 1, links: [link], tasks: [taskRunning] } } });
		expect(m.box.textContent).toContain("成员");
		expect(m.box.querySelector(".lp-collab-count")).toBeNull();
		expect(m.box.querySelector(".lp-collab-running-count")).toBeNull();
		// Manual collapse -> child hidden, count badge shown; ordinary status update does not re-expand.
		act(() => m.box.querySelector<HTMLButtonElement>(".lp-collab-toggle")!.click());
		expect(m.box.textContent).not.toContain("成员");
		expect(m.box.querySelector(".lp-collab-count")?.textContent).toBe("1");
		m.render({
			...baseProps,
			collab: { "/test": { revision: 2, links: [link], tasks: [taskStarting] } },
		});
		expect(m.box.textContent).not.toContain("成员");
		expect(m.box.querySelector(".lp-collab-toggle")?.getAttribute("title")).toContain("待回答");
		// Expanding shows member status icons (pending question -> yellow question icon).
		act(() => m.box.querySelector<HTMLButtonElement>(".lp-collab-toggle")!.click());
		expect(m.box.textContent).toContain("成员");
		expect(m.box.querySelector(".lp-collab-count")).toBeNull();
		expect(m.box.querySelector(".lp-collab-member .collab-status-icon.question")).not.toBeNull();
	});

	it("renders pinned parent with its member group once and hides it from the project tree", () => {
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "置顶主会话",
			firstMessage: "",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
			pinned: true,
		};
		const child = {
			path: "/test/c.jsonl",
			sessionId: "c1",
			name: "成员",
			firstMessage: "",
			messageCount: 1,
			modified: 90,
			cwd: "/test",
		};
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 10 };
		const taskRunning = task({ taskId: "tr", linkId: "l1", targetSessionId: "c1", status: "running", createdAt: 20 });
		const m = mountLeft({
			sessionFile: parent.path,
			activeConversationId: "conv-p",
			conversations: [
				{
					id: "conv-p",
					title: "置顶主会话",
					cwd: "/test",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "p1",
					sessionFile: parent.path,
				},
			],
			sessions: [parent, child],
			projectSessions: { "/test": [parent, child] },
			pinnedSessions: [parent],
			collab: { "/test": { revision: 1, links: [link], tasks: [taskRunning] } },
		});
		root = m.root;
		expect(m.box.querySelector(".pinned-sessions-list .lp-collab-member")?.textContent).toContain("成员");
		expect(m.box.querySelector(".project-tree-scroll .lp-tree-session-row")).toBeNull();
		expect(m.box.querySelectorAll(".lp-tree-session-row")).toHaveLength(2);
	});

	it("renders the project tree instead of noHistory for an empty-project first-round relation", () => {
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "新主会话",
			firstMessage: "首个任务",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
		};
		const child = {
			path: "/test/c.jsonl",
			sessionId: "c1",
			name: "成员",
			firstMessage: "",
			messageCount: 0,
			modified: 90,
			cwd: "/test",
		};
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 10 };
		const t = task({
			taskId: "t1",
			linkId: "l1",
			targetSessionId: "c1",
			title: "成员",
			status: "starting",
			createdAt: 20,
		});
		const m = mountLeft({
			sessionFile: parent.path,
			activeConversationId: "conv-p",
			conversations: [
				{
					id: "conv-p",
					title: "新主会话",
					cwd: "/test",
					messageCount: 1,
					isStreaming: true,
					isSubagent: false,
					sessionId: "p1",
					sessionFile: parent.path,
				},
			],
			sessions: [],
			projectSessions: { "/test": [] },
			collab: { "/test": { revision: 1, links: [link], tasks: [t] } },
		});
		root = m.root;
		expect(m.box.textContent).not.toContain("还没有历史对话");
		expect(m.box.querySelector(".lp-collab-group")).not.toBeNull();
		expect(m.box.querySelector(".lp-collab-member")?.textContent).toContain("成员");
	});

	it("top tab bar groups member under open parent and shares status icon", () => {
		const box = document.createElement("div");
		document.body.appendChild(box);
		const r = createRoot(box);
		root = r;
		const conversations = [
			{
				id: "cp",
				title: "主会话",
				cwd: "/test",
				messageCount: 1,
				isStreaming: true,
				isSubagent: false,
				sessionId: "p1",
				collabWaiting: true,
			},
			{
				id: "cc",
				title: "成员",
				cwd: "/test",
				messageCount: 1,
				isStreaming: true,
				isSubagent: false,
				sessionId: "c1",
			},
		];
		act(() =>
			r.render(
				createElement(
					LanguageProvider,
					null,
					createElement(ChatTabBar, {
						conversations: conversations as never,
						elsewhere: [],
						collab: {
							"/test": {
								revision: 1,
								links: [{ linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 1 }],
								tasks: [task({ status: "starting", targetSessionId: "c1" })],
							},
						},
						activeConversationId: "cp",
						panelSend: () => true,
					}),
				),
			),
		);
		const tabs = [...box.querySelectorAll(".chat-tab")];
		expect(tabs).toHaveLength(2);
		expect(tabs[0].querySelector(".collab-status-icon.waiting")).not.toBeNull();
		expect(tabs[1].querySelector(".chat-tab-indent")).not.toBeNull();
		expect(tabs[1].querySelector(".collab-status-icon.waiting")).not.toBeNull();
	});

	it("pinned member under a non-pinned parent is visible once and opens via path", () => {
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "主会话",
			firstMessage: "",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
		};
		const member = {
			path: "/test/c.jsonl",
			sessionId: "c1",
			name: "置顶成员",
			firstMessage: "",
			messageCount: 1,
			modified: 90,
			cwd: "/test",
			pinned: true,
		};
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 10 };
		const t = task({ taskId: "t1", linkId: "l1", targetSessionId: "c1", status: "succeeded", createdAt: 20 });
		const m = mountLeft({
			sessionFile: parent.path,
			activeConversationId: "conv-p",
			conversations: [
				{
					id: "conv-p",
					title: "主会话",
					cwd: "/test",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "p1",
					sessionFile: parent.path,
				},
			],
			sessions: [parent, member],
			projectSessions: { "/test": [parent, member] },
			pinnedSessions: [member],
			collab: { "/test": { revision: 1, links: [link], tasks: [t] } },
		});
		root = m.root;
		expect(m.box.querySelectorAll(".lp-collab-member .session-title")).toHaveLength(1);
		expect(m.box.querySelector(".lp-collab-member .session-title")?.textContent).toBe("置顶成员");
		act(() => m.box.querySelector<HTMLButtonElement>(".lp-collab-member .session-item")!.click());
		expect(m.sent).toContainEqual({ type: "switch_session", path: member.path });
	});

	it("clicking a pathless pending member requests open by stable sessionId", () => {
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "主会话",
			firstMessage: "",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
		};
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c-new", createdAt: 10 };
		const t = task({
			taskId: "t-new",
			linkId: "l1",
			targetSessionId: "c-new",
			title: "待打开成员",
			status: "failed",
			createdAt: 20,
		});
		const m = mountLeft({
			sessionFile: parent.path,
			activeConversationId: "conv-p",
			conversations: [
				{
					id: "conv-p",
					title: "主会话",
					cwd: "/test",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "p1",
					sessionFile: parent.path,
				},
			],
			sessions: [parent],
			projectSessions: { "/test": [parent] },
			collab: { "/test": { revision: 1, links: [link], tasks: [t] } },
		});
		root = m.root;
		act(() => m.box.querySelector<HTMLButtonElement>(".lp-collab-member .session-item")!.click());
		expect(m.sent).toContainEqual({ type: "switch_session", path: "", sessionId: "c-new" });
	});

	it("manual collapse of selected member's parent survives task status updates", () => {
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "主会话",
			firstMessage: "",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
		};
		const member = {
			path: "/test/c.jsonl",
			sessionId: "c1",
			name: "成员",
			firstMessage: "",
			messageCount: 1,
			modified: 90,
			cwd: "/test",
		};
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 10 };
		const t1 = task({ taskId: "t1", linkId: "l1", targetSessionId: "c1", status: "starting", createdAt: 20 });
		const base = {
			sessionFile: member.path,
			activeConversationId: "conv-c",
			conversations: [
				{
					id: "conv-c",
					title: "成员",
					cwd: "/test",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "c1",
					sessionFile: member.path,
				},
			],
			sessions: [parent, member],
			projectSessions: { "/test": [parent, member] },
			collab: { "/test": { revision: 1, links: [link], tasks: [t1] } },
		};
		const m = mountLeft(base);
		root = m.root;
		expect(m.box.querySelector(".lp-collab-member")).not.toBeNull();
		act(() => m.box.querySelector<HTMLButtonElement>(".lp-collab-toggle")!.click());
		expect(m.box.querySelector(".lp-collab-member")).toBeNull();
		const t2 = task({ taskId: "t1", linkId: "l1", targetSessionId: "c1", status: "running", createdAt: 20 });
		m.render({ ...base, collab: { "/test": { revision: 2, links: [link], tasks: [t2] } } });
		expect(m.box.querySelector(".lp-collab-member")).toBeNull();
		expect(m.box.querySelector(".lp-collab-toggle")?.getAttribute("aria-expanded")).toBe("false");
	});

	it("task detail dialog updates status and fetches result when the bound task finishes", async () => {
		const calls: Array<{ kind: string; taskId?: string }> = [];
		const parent = {
			path: "/test/p.jsonl",
			sessionId: "p1",
			name: "主会话",
			firstMessage: "",
			messageCount: 1,
			modified: 100,
			cwd: "/test",
		};
		const member = {
			path: "/test/c.jsonl",
			sessionId: "c1",
			name: "成员",
			firstMessage: "",
			messageCount: 1,
			modified: 90,
			cwd: "/test",
		};
		const link = { linkId: "l1", parentSessionId: "p1", childSessionId: "c1", createdAt: 10 };
		const running = task({ taskId: "t-dyn", linkId: "l1", targetSessionId: "c1", status: "running", createdAt: 20 });
		const collabRequest = vi.fn(async (cmd: { kind: string; taskId?: string }) => {
			calls.push(cmd);
			if (cmd.kind === "task") {
				return {
					type: "collab_ack",
					requestId: "r",
					ok: true,
					result: { instruction: "动态指令", task: running },
				};
			}
			if (cmd.kind === "result") {
				return { type: "collab_ack", requestId: "r", ok: true, result: { text: "最终结论" } };
			}
			return { type: "collab_ack", requestId: "r", ok: true };
		});
		const base = {
			sessionFile: parent.path,
			activeConversationId: "conv-p",
			conversations: [
				{
					id: "conv-p",
					title: "主会话",
					cwd: "/test",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "p1",
					sessionFile: parent.path,
				},
			],
			sessions: [parent, member],
			projectSessions: { "/test": [parent, member] },
			collabRequest,
			collabPluginActive: true,
			uiContextSession: [
				{
					id: "host:conv-rename",
					slot: "contextmenu.session",
					source: "host",
					label: "重命名",
					kind: "action",
				},
			],
			collab: { "/test": { revision: 1, links: [link], tasks: [running] } },
		};
		const m = mountLeft(base);
		root = m.root;
		const row = m.box.querySelector<HTMLElement>(".lp-collab-member .lp-tree-session-row");
		act(() => row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })));
		const menu = getContextMenu();
		const taskEntry = menu?.entries.find((e) => e.id === "host:collab-task");
		expect(taskEntry).toBeTruthy();
		await act(async () => {
			menu?.onHostAction?.(taskEntry!, menu.target);
			await Promise.resolve();
		});
		expect(m.box.querySelector(".lp-collab-dialog")?.textContent).toContain("动态指令");
		expect(m.box.querySelector(".lp-collab-dialog")?.textContent).toContain("运行中");
		expect(calls.some((c) => c.kind === "result")).toBe(false);
		const succeeded = task({
			taskId: "t-dyn",
			linkId: "l1",
			targetSessionId: "c1",
			status: "succeeded",
			createdAt: 20,
			endedAt: 40,
		});
		const newer = task({
			taskId: "t-other",
			linkId: "l1",
			targetSessionId: "c1",
			title: "新任务",
			status: "running",
			createdAt: 50,
		});
		await act(async () => {
			m.render({ ...base, collab: { "/test": { revision: 2, links: [link], tasks: [succeeded, newer] } } });
			await Promise.resolve();
			await Promise.resolve();
		});
		const dialogText = m.box.querySelector(".lp-collab-dialog")?.textContent ?? "";
		expect(dialogText).toContain("已完成");
		expect(dialogText).toContain("最终结论");
		expect(dialogText).not.toContain("新任务");
		expect(calls.filter((c) => c.kind === "result")).toHaveLength(1);
	});

	it("shares the same status icon component in the top tab bar", () => {
		const box = document.createElement("div");
		document.body.appendChild(box);
		const r = createRoot(box);
		root = r;
		act(() =>
			r.render(
				createElement(
					LanguageProvider,
					null,
					createElement(CollabStatusIcon, { status: { kind: "executing", labelKey: "collabStatusExecuting" } }),
				),
			),
		);
		expect(box.querySelector(".collab-status-icon.executing")).not.toBeNull();
	});
});
