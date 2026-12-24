import { Fragment, memo, useLayoutEffect, useMemo, useEffect, useState, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import {
	LuArchive,
	LuChevronDown,
	LuChevronRight,
	LuChevronUp,
	LuCircleAlert,
	LuCirclePause,
	LuFolder,
	LuFolderPlus,
	LuPanelLeft,
	LuPin,
	LuPinOff,
	LuPlus,
	LuPuzzle,
	LuSearch,
	LuSettings,
	LuSquarePen,
	LuTrash2,
} from "react-icons/lu";
import type {
	CollabCommand,
	CollabLink,
	CollabTaskSummary,
	ConversationSummary,
	ProjectSummary,
	SessionSummary,
} from "../types";
import { normalizeCollabCwd, type CollabAckMsg } from "../collab-client";
import { resolveSessionStatus } from "../collab-status";
import { CollabStatusIcon } from "./CollabStatusIcon";
import { normalizePathForCompare } from "../dir-browse";
import { useI18n, useT } from "../i18n";
import { formatRelativeTime } from "../relative-time";
import { cleanSessionTitle } from "../session-title";
import { useAppField } from "../app-globals";
import { ProjectPicker } from "./ProjectPicker.js";
// 宿主 UI 扩展点（issue #146）：会话行的右键菜单走「slot 条目」这一条通道。
import { LP_SECTION_ENTRY_IDS, type UiSlotEntry } from "../ui-slots";
import { contextMenuItems, openContextMenu, type ContextMenuRequest } from "../context-menu-state";
import { composeToComposer, focusComposer } from "../composer-bridge";
import { PluginIcon } from "../plugin-icon";
import { ConfirmDialog } from "./ConfirmDialog";
import { beginSwitchTrace } from "../switch-perf";
import { useProjectReorder } from "../hooks/useProjectReorder";

/** Props are deliberately NARROW (no whole-ChatState object): every field is
 *  stable while tokens stream in, so the shallow-compared memo() below skips
 *  this entire panel during streaming instead of re-reconciling the file tree
 *  and conversation lists on every delta. Add a prop here when adding a chat
 *  field usage — TypeScript enforces it at the call site. */
interface LeftPanelProps {
	sessionFile: string | null;
	conversations: ConversationSummary[];
	sessions: SessionSummary[];
	pinnedSessions: SessionSummary[];
	projectSessions: Record<string, SessionSummary[]>;
	projects: ProjectSummary[];
	activeConversationId: string;
	/** 左栏历史会话正在请求切换的目标路径（点击即反馈，不改变已确认会话）。 */
	pendingSessionPath?: string | null;
	panelSend: (
		msg:
			| { type: "new_chat" }
			| { type: "list_sessions" }
			| { type: "list_project_sessions"; path: string }
			| { type: "list_projects" }
			| { type: "switch_session"; path: string; sessionId?: string }
			| { type: "switch_conversation"; id: string }
			| { type: "set_cwd"; path: string }
			| { type: "remove_project"; path: string }
			| { type: "reorder_projects"; paths: string[] }
			| { type: "delete_session"; path: string }
			| { type: "archive_session"; path: string; archived: boolean }
			| { type: "pin_session"; path: string; pinned: boolean }
			| { type: "rename_session"; path: string; name: string }
			| { type: "rename_conversation"; id: string; name: string }
			| { type: "dismiss_conversation"; id: string; withFinishedSubagents?: boolean; force?: boolean }
			| { type: "dismiss_finished_subagents"; parentId?: string }
			| { type: "persist_conversation"; id: string }
			| { type: "take_over_conversation"; owner: string; id: string }
			| { type: "peek_elsewhere_question"; owner: string; id: string }
			| { type: "make_dir"; path: string; setAsCwd?: boolean },
	) => boolean;
	/** True while the panel is actually on screen (desktop: always; mobile:
	 *  only while the drawer is open). Drives lazy loading of the session
	 *  list + recent projects — both scan session files on disk. */
	active: boolean;
	/** Desktop: show the collapse button (mobile drawers close via the topbar). */
	collapsible?: boolean;
	/** Fired when the user clicks the collapse button. */
	onToggleCollapse?: () => void;
	/** Show skills/MCP in the existing conversation area. */
	onOpenPlugins: () => void;
	onOpenHistory: () => void;
	onOpenSettings: () => void;
	onReturnToChat: () => void;
	settingsActive: boolean;
	approvalId?: string;
	visible?: boolean;
	onNewTask: () => void;
	pluginsActive: boolean;
	onOpenGlobalSearch: () => void;

	// ---- 宿主 UI 扩展点（issue #146）：由 App 用 buildUiSlots() 算好后传进来 ----
	/** `contextmenu.session` 槽位的最终条目（host 内置 + 插件贡献）。左栏只负责**打开**
	 *  菜单（openContextMenu），菜单本身由 App 全局渲染；host 条目的实现就在本组件里（见
	 *  dispatchHostSessionEntry），插件条目才交回 App 分发给插件。 */
	uiContextSession?: UiSlotEntry[];
	/** `leftpanel.sessions` 槽位的最终条目（host 内置 + 插件贡献，由 App 算好）。
	 *  不传/空数组 = 不画，会话行 DOM 与旧版一字不差。 */
	uiLeftSessions?: UiSlotEntry[];
	/** `leftpanel.nav` 槽位的最终条目（由 App 算好）：插在「新建任务」下面的插件
	 *  导航（如「记忆」）。不传/空数组 = 一个都不画，左栏 DOM 与旧版一字不差。 */
	uiLeftNav?: UiSlotEntry[];
	/** 当前展开的对话区插件主面板（slot main.panel）的插件 id——用来给对应导航项加 active。 */
	activeMainPanel?: string | null;
	/** 点击一条会话行内嵌条目：交回 App 分发给贡献它的插件（与顶栏 onUiAction 同通道）。 */
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	/** DSH Agent 预设名录（id → 显示名；左栏会话徽标用，缺省显示 id）。 */
	/** 路径补全（用于项目管理面板的目录浏览与补全）。 */
	pathCompletions?: { name: string; path: string; type: "dir" | "file" }[];
	/** Session collaboration: per-project projections + typed command requester. */
	collab?: Record<string, { revision: number; links: CollabLink[]; tasks: CollabTaskSummary[] }>;
	collabRequest?: (command: CollabCommand) => Promise<CollabAckMsg>;
	collabPluginActive?: boolean;
}

/** 打开 `contextmenu.session` 菜单时的被右键对象（kind 决定操作范围：见 showSessionMenu）。
 *  elsewhere = 「另一处」行：id 即对方会话内的 convId，owner 标识持有方（过户目标）。 */
type SessionMenuTarget = {
	id: string;
	kind: "running" | "history" | "section" | "elsewhere";
	label: string;
	owner?: string;
	pinned?: boolean;
	/** Stable SDK session id resolved by the caller from the right-clicked row. */
	sessionId?: string;
};

/** 右键落点是不是「输入类」元素：重命名输入框里的右键要留给浏览器（复制 / 粘贴 /
 *  拼写检查），宿主的会话菜单不该把它抢掉（同「不抢预览弹窗右键」的口径）。 */
function isEditableTarget(el: EventTarget | null): boolean {
	const node = el instanceof HTMLElement ? el : null;
	if (!node) return false;
	const tag = node.tagName;
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
	return node.isContentEditable;
}

const LS_EXPANDED_PROJECTS = "ccui:lp-expanded-projects";
const LS_PINNED_EXPANDED = "ccui:lp-pinned-expanded";
const DEFAULT_VISIBLE_SESSIONS = 5;
const TAB_POSITION = "ccui:lp-position";

function readPosition() {
	try {
		const saved = JSON.parse(sessionStorage.getItem(TAB_POSITION) ?? "null");
		if (saved && Array.isArray(saved.expanded) && Number.isFinite(saved.top) && Number.isFinite(saved.pinned)) {
			return saved as { file: string | null; top: number; pinned: number; expanded: string[]; allPins: boolean };
		}
	} catch {}
	return null;
}

function loadExpandedProjects(currentCwd: string): Set<string> {
	try {
		const raw = localStorage.getItem(LS_EXPANDED_PROJECTS);
		if (raw !== null) {
			const paths = JSON.parse(raw);
			if (Array.isArray(paths)) return new Set(paths.filter((path): path is string => typeof path === "string"));
		}
	} catch {}
	return currentCwd ? new Set([currentCwd]) : new Set();
}

export const LeftPanel = memo(function LeftPanel({
	sessionFile,
	conversations,
	sessions,
	pinnedSessions = [],
	projectSessions,
	projects,
	activeConversationId,
	pendingSessionPath,
	panelSend,
	active,
	collapsible,
	onToggleCollapse,
	onOpenPlugins,
	onOpenHistory,
	onOpenSettings,
	onReturnToChat,
	settingsActive,
	approvalId,
	visible = true,
	onNewTask,
	pluginsActive,
	onOpenGlobalSearch,
	pathCompletions,
	uiContextSession,
	uiLeftSessions,
	uiLeftNav,
	activeMainPanel,
	onUiAction,
	collab,
	collabRequest,
	collabPluginActive = true,
}: LeftPanelProps) {
	const t = useT();
	const { locale } = useI18n();
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 60_000);
		return () => window.clearInterval(timer);
	}, []);
	const currentFile = sessionFile;
	// 连接态与当前工作目录走全局（web/src/app-globals.ts），不再从 App 传
	// —— 这三个值整棵树都要，传参只会越传越漏。
	const ready = useAppField("ready");
	const status = useAppField("status");
	const cwd = useAppField("cwd");
	const workspaceRoots = useAppField("workspaceRoots");
	const currentCwd = cwd;
	const [projectPickerOpen, setProjectPickerOpen] = useState(false);
	const [pendingConfirm, setPendingConfirm] = useState<{
		title: string;
		body: string;
		confirmLabel: string;
		danger?: boolean;
		action: () => void;
	} | null>(null);
	const [renaming, setRenaming] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	/** Session collaboration UI state (tree expansion, dialogs, errors). */
	const [collabExpanded, setCollabExpanded] = useState<Set<string>>(new Set());
	const [collabError, setCollabError] = useState<string | null>(null);
	const [collabDialog, setCollabDialog] = useState<{
		kind: "new" | "attach" | "steer" | "task";
		projectCwd: string;
		parentSessionId?: string;
		linkId?: string;
		taskId?: string;
		title?: string;
		status?: string;
		instructionText?: string;
		resultText?: string;
		resultError?: string;
		taskError?: string;
		error?: string;
	} | null>(null);
	const [collabName, setCollabName] = useState("");
	const [collabInstruction, setCollabInstruction] = useState("");
	const [collabPick, setCollabPick] = useState("");
	/** 归档撤销提示：归档立即生效，5 秒内可撤销（恢复原会话与置顶状态）。 */
	const [archiveUndo, setArchiveUndo] = useState<{ path: string; name: string; pinned: boolean } | null>(null);
	/** 正在归档的会话路径：防止重复点击叠加请求，超时兜底恢复可点。 */
	const [pendingArchive, setPendingArchive] = useState<Set<string>>(() => new Set());
	const pendingArchiveRef = useRef<Set<string>>(new Set());
	const pendingArchiveTimersRef = useRef<Map<string, number>>(new Map());
	const undoTimerRef = useRef<number | null>(null);
	const clearUndoTimer = useCallback(() => {
		if (undoTimerRef.current !== null) {
			window.clearTimeout(undoTimerRef.current);
			undoTimerRef.current = null;
		}
	}, []);
	useEffect(() => clearUndoTimer, [clearUndoTimer]);
	const clearPendingArchive = useCallback((path: string) => {
		pendingArchiveRef.current.delete(path);
		const timer = pendingArchiveTimersRef.current.get(path);
		if (timer !== undefined) {
			window.clearTimeout(timer);
			pendingArchiveTimersRef.current.delete(path);
		}
		setPendingArchive((prev) => {
			if (!prev.has(path)) return prev;
			const next = new Set(prev);
			next.delete(path);
			return next;
		});
	}, []);
	useEffect(
		() => () => {
			for (const timer of pendingArchiveTimersRef.current.values()) window.clearTimeout(timer);
			pendingArchiveTimersRef.current.clear();
			pendingArchiveRef.current.clear();
		},
		[],
	);
	const archiveSessionWithUndo = useCallback(
		(path: string, name: string, pinned: boolean) => {
			if (pendingArchiveRef.current.has(path)) return;
			pendingArchiveRef.current.add(path);
			setPendingArchive((prev) => {
				const next = new Set(prev);
				next.add(path);
				return next;
			});
			const timer = window.setTimeout(() => clearPendingArchive(path), 2000);
			pendingArchiveTimersRef.current.set(path, timer);
			panelSend({ type: "archive_session", path, archived: true });
			setArchiveUndo({ path, name, pinned });
			clearUndoTimer();
			undoTimerRef.current = window.setTimeout(() => {
				undoTimerRef.current = null;
				setArchiveUndo(null);
			}, 5000);
		},
		[panelSend, clearUndoTimer, clearPendingArchive],
	);
	const undoArchive = useCallback(() => {
		if (archiveUndo) {
			panelSend({ type: "archive_session", path: archiveUndo.path, archived: false });
			// 归档时服务端会自动取消置顶，撤销时按归档前的状态补回。
			if (archiveUndo.pinned) panelSend({ type: "pin_session", path: archiveUndo.path, pinned: true });
			clearPendingArchive(archiveUndo.path);
		}
		setArchiveUndo(null);
		clearUndoTimer();
	}, [archiveUndo, panelSend, clearUndoTimer, clearPendingArchive]);
	const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => loadExpandedProjects(currentCwd));
	const [initial] = useState(readPosition);
	const [showAllProjectSessions, setShowAllProjectSessions] = useState(() => new Set(initial?.expanded));
	const [allPins, setAllPins] = useState(initial?.allPins ?? false);
	const projectList = useRef<HTMLDivElement>(null);
	const pinList = useRef<HTMLDivElement>(null);
	const reorderProjects = useCallback((paths: string[]) => panelSend({ type: "reorder_projects", paths }), [panelSend]);
	const { overlay: projectDragOverlay, overlayRef: projectDragOverlayRef } = useProjectReorder({
		listRef: projectList,
		projects,
		onReorder: reorderProjects,
	});
	const selectedRow = useRef<HTMLButtonElement>(null);
	const currentPinned = !!currentFile && pinnedSessions.some((s) => s.path === currentFile);
	const live = useMemo(() => {
		const byFile = new Map<string, ConversationSummary>();
		for (const c of conversations) if (c.sessionFile) byFile.set(c.sessionFile, c);
		return byFile;
	}, [conversations]);
	const liveBySid = useMemo(() => {
		const bySid = new Map<string, ConversationSummary>();
		for (const c of conversations) if (c.sessionId) bySid.set(c.sessionId, c);
		return bySid;
	}, [conversations]);
	const [pinnedExpanded, setPinnedExpanded] = useState(() => {
		try {
			return localStorage.getItem(LS_PINNED_EXPANDED) !== "0";
		} catch {
			return true;
		}
	});
	const located = useRef<string | null>(null);
	const restored = useRef(false);
	const requestedProjectSessionsRef = useRef(new Set<string>());
	const requestedCollabSnapshotsRef = useRef(new Set<string>());
	const requestedSelection = useRef<string | null>(null);
	/** 会话右键菜单（`contextmenu.session` 槽位）：见下面的 showSessionMenu / openSessionMenu /
	 *  dispatchHostSessionEntry。宿主自己的两条（关闭已结束子代理 / 强行关闭对话）也在这个槽位里，
	 *  与插件贡献的条目同排 —— 插件条目由 App 分发给插件，host 条目由本组件分派。 */
	/** scope 内已结束（非 streaming、非当前）的子代理数量——后端按同样口径
	 *  批量移出；为 0 时菜单项禁用。 */
	const finishedSubagentCount = useCallback(
		(list: ConversationSummary[], scopeId?: string): number => {
			if (!scopeId) return list.filter((c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId).length;
			const byId = new Map(list.map((c) => [c.id, c]));
			const inScope = (c: ConversationSummary): boolean => {
				if (c.id === scopeId)
					return (byId.get(scopeId)?.isSubagent ?? false) && !c.isStreaming && c.id !== activeConversationId;
				let cur: ConversationSummary | undefined = c;
				const seen = new Set<string>();
				while (cur?.parentId) {
					if (cur.parentId === scopeId) return true;
					if (seen.has(cur.parentId)) return false;
					seen.add(cur.parentId);
					cur = byId.get(cur.parentId);
					if (!cur) return false;
				}
				return false;
			};
			return list.filter((c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId && inScope(c)).length;
		},
		[activeConversationId],
	);

	/** issue #145 行类型：运行的对话 = 本客户端 + 其他标签页/设备（elsewhere 只读行，标“另一处”）。 */
	/** 菜单要用的 host 分派器（在下面定义）：showSessionMenu 在渲染期就要把它交给菜单，
	 *  而分派器又要反过来用 showSessionMenu 重开菜单 —— 用一个 ref 打破这个循环。 */
	const hostActionRef = useRef<(entry: UiSlotEntry, target: ContextMenuRequest["target"]) => void | boolean>(() => {});

	/** 该槽位当前有没有可显示的东西（host 内置 + 插件贡献，hidden 不算）：一条都没有就别抢
	 *  浏览器菜单——弹个空菜单比不弹更糟，还会顺手废掉「检查元素 / 复制」（口径同 Message.tsx）。 */
	const sessionMenuAvailable = contextMenuItems(uiContextSession ?? []).length > 0;

	const collabState = collab ?? {};
	const collabFor = useCallback((projectCwd: string) => collabState[normalizeCollabCwd(projectCwd)], [collabState]);
	const collabStatusText = useCallback(
		(task: CollabTaskSummary | undefined): string => {
			if (!task) return "";
			if (task.status === "running" || task.status === "starting") {
				if (task.pending === "approval") return t("collabPendingApproval");
				if (task.pending === "question") return t("collabPendingQuestion");
				if (task.pending === "retry") return t("collabPendingRetry");
				return task.status === "starting" ? t("collabTaskStarting") : t("collabTaskRunning");
			}
			switch (task.status) {
				case "succeeded":
					return t("collabTaskSucceeded");
				case "failed":
					return t("collabTaskFailed");
				case "stopped":
					return t("collabTaskStopped");
				case "interrupted":
					return t("collabTaskInterrupted");
				default:
					return "";
			}
		},
		[t],
	);
	const findSessionSummaryById = useCallback(
		(sessionId: string | undefined): SessionSummary | undefined => {
			if (!sessionId) return undefined;
			const all = [...sessions, ...Object.values(projectSessions).flat(), ...pinnedSessions];
			return all.find((x) => x.sessionId === sessionId);
		},
		[sessions, projectSessions, pinnedSessions],
	);
	const projectCwdOfPath = useCallback(
		(path: string): string => {
			for (const [cwdKey, list] of Object.entries(projectSessions)) {
				if (list.some((s) => s.path === path)) return cwdKey;
			}
			const hit = [...sessions, ...pinnedSessions].find((s) => s.path === path);
			return hit?.cwd || currentCwd;
		},
		[projectSessions, sessions, pinnedSessions, currentCwd],
	);
	const sendCollab = useCallback(
		async (command: CollabCommand): Promise<CollabAckMsg | null> => {
			if (!collabRequest) return null;
			const ack = await collabRequest(command);
			if (!ack.ok) {
				setCollabError(ack.error || ack.errorCode || t("collabRequestFailed"));
			}
			return ack;
		},
		[collabRequest, t],
	);
	/** Task-detail dialog subscribes to the opened taskId's summaries and fetches
	 *  the result once it reaches a terminal state (never jumps to a newer task). */
	const requestedTaskResultsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		const dialog = collabDialog;
		if (!dialog || dialog.kind !== "task" || !dialog.taskId) return;
		const st = collabFor(dialog.projectCwd);
		const task = st?.tasks.find((x) => x.taskId === dialog.taskId);
		if (!task) return;
		const statusText = collabStatusText(task);
		const taskErr = task.errorMessage || (task.errorCode ? task.errorCode : undefined);
		setCollabDialog((cur) => {
			if (!cur || cur.kind !== "task" || cur.taskId !== task.taskId) return cur;
			if (cur.status === statusText && cur.taskError === taskErr) return cur;
			return { ...cur, status: statusText, taskError: taskErr };
		});
		if (task.status === "starting" || task.status === "running") return;
		if (task.status === "succeeded") {
			if (requestedTaskResultsRef.current.has(task.taskId)) return;
			requestedTaskResultsRef.current.add(task.taskId);
			void sendCollab({ kind: "result", taskId: task.taskId, projectCwd: dialog.projectCwd }).then((resAck) => {
				if (!resAck) return;
				setCollabDialog((cur) => {
					if (!cur || cur.kind !== "task" || cur.taskId !== task.taskId) return cur;
					if (resAck.ok && typeof resAck.result?.text === "string") {
						return { ...cur, resultText: resAck.result.text, resultError: undefined };
					}
					return {
						...cur,
						resultText: undefined,
						resultError: resAck.error || resAck.errorCode || t("collabRequestFailed"),
					};
				});
			});
			return;
		}
		setCollabDialog((cur) => {
			if (!cur || cur.kind !== "task" || cur.taskId !== task.taskId) return cur;
			if (task.status === "failed" || task.status === "interrupted") {
				return {
					...cur,
					resultText: undefined,
					...(taskErr ? { resultError: taskErr } : {}),
				};
			}
			if (task.status === "stopped") {
				return { ...cur, resultText: undefined, resultError: t("collabTaskStopped") };
			}
			return cur;
		});
	}, [collabDialog?.kind, collabDialog?.taskId, collabDialog?.projectCwd, collabFor, collabStatusText, sendCollab, t]);
	/** Auto-expand:
	 *  - a newly created/attached relation expands its parent ONCE (AI + right-click
	 *    share the same rule; a later manual collapse is never fought by updates);
	 *  - selecting a member expands its parent. */
	const seenCollabLinksRef = useRef<Set<string>>(new Set());
	const selectedSidRef = useRef<string | undefined>(undefined);
	const selectedMemberParentRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		let sid: string | undefined;
		let projCwd = "";
		if (currentFile) {
			const summary = [...sessions, ...Object.values(projectSessions).flat(), ...pinnedSessions].find(
				(s) => s.path === currentFile,
			);
			sid = summary?.sessionId;
			projCwd = projectCwdOfPath(currentFile);
		}
		if (!sid && activeConversationId) {
			const activeConv = conversations.find((c) => c.id === activeConversationId);
			sid = activeConv?.sessionId;
			if (activeConv?.cwd) projCwd = activeConv.cwd;
		}
		const cwdKey = projCwd || currentCwd;
		if (!sid) {
			selectedSidRef.current = undefined;
			selectedMemberParentRef.current = undefined;
			return; // wait until the current session identity is known
		}
		const prevSelectedSid = selectedSidRef.current;
		const selectedChanged = prevSelectedSid !== sid;
		selectedSidRef.current = sid;
		const st = collabFor(cwdKey);
		const links = st?.links ?? [];
		const expand = new Set<string>();
		let memberParentForSelected: string | undefined;
		for (const l of links) {
			const related = l.parentSessionId === sid || l.childSessionId === sid;
			if (!related) continue;
			const isNew = !seenCollabLinksRef.current.has(l.linkId);
			if (isNew) {
				seenCollabLinksRef.current.add(l.linkId);
				// A newly committed relation expands its parent ONCE (AI + right-click).
				if (l.parentSessionId === sid || l.childSessionId === sid) expand.add(l.parentSessionId);
			}
			if (l.childSessionId === sid) memberParentForSelected = l.parentSessionId;
		}
		// Selecting a member expands its parent, but staying on the same member
		// while task/status updates arrive must respect a manual collapse.
		if (memberParentForSelected && (selectedChanged || selectedMemberParentRef.current !== memberParentForSelected)) {
			expand.add(memberParentForSelected);
		}
		selectedMemberParentRef.current = memberParentForSelected;
		if (expand.size > 0) {
			setCollabExpanded((prev) => {
				let changed = false;
				const next = new Set(prev);
				for (const id of expand) {
					if (!next.has(id)) {
						next.add(id);
						changed = true;
					}
				}
				return changed ? next : prev;
			});
		}
	}, [
		currentFile,
		activeConversationId,
		conversations,
		sessions,
		projectSessions,
		pinnedSessions,
		currentCwd,
		collabFor,
		projectCwdOfPath,
	]);

	/** 组装 contextmenu.session 的条目并推向**全局**菜单（ContextMenu 实例在 App 里，
	 *  条目渲染与点击分发都走 context-menu-state.ts 那条通道）。
	 *
	 *  target 约定（决定操作范围）：
	 *    kind="running"  → id 是运行中对话的 id（含子代理）；
	 *    kind="history"  → id 是历史会话的 session 文件路径（不带 conversation id）；
	 *    kind="section"  → id 为空串，表示「整个运行对话区」= 不限 scope。
	 *
	 *  host 那两条：文案带 `{n}` 占位符（ui-slots.ts 的 BuiltinUiItem 约定：buildUiSlots
	 *  只做无参 t()，占位符要由渲染层自己补参）——所以这里按 scope 的计数重写 label；
	 *  计数为 0 时用 `when: ["disabled"]` 置灰（context-menu-state.ts 约定的置灰标记），
	 *  而不把条目抽掉：用户至少看得见「这里本来有个操作」。「强行关闭」只在对话行出现
	 *  （作用范围就是那条对话），历史行 / 区域空白处 hidden —— 与老菜单一致。 */
	const showSessionMenu = useCallback(
		(x: number, y: number, target: SessionMenuTarget) => {
			// scope：只有「运行中对话行」才限定到具体对话；历史行与区域空白处都是全局口径。
			// 「另一处」行：id 即对方会话内的 convId（复制 id / 引用可用它），
			// 但关闭类条目不适用（那是本会话的 dismissal 口径）。
			const scopeId = target.kind === "running" ? target.id : undefined;
			const isElsewhere = target.kind === "elsewhere";
			const takeId = scopeId ?? (isElsewhere ? target.id || undefined : undefined);
			const nFinished = finishedSubagentCount(conversations, scopeId);
			const label =
				nFinished === 0
					? t("noFinishedSubagents")
					: scopeId
						? t("dismissFinishedSubagentsScoped", { n: nFinished })
						: t("dismissFinishedSubagents", { n: nFinished });
			const entries = (uiContextSession ?? []).map((entry) => {
				// 插件贡献的条目原样透传（点击由 App 分发给插件）。
				if (entry.source !== "host") return entry;
				// 重命名：运行中对话行与历史行才有；区域空白处 /「另一处」行隐藏
				// （与悬停 ✎ 铅笔同一套内嵌输入框，见 dispatchHostSessionEntry）。
				if (entry.id === "host:conv-rename")
					return target.kind === "running" || target.kind === "history" ? entry : { ...entry, hidden: true };
				if (entry.id === "host:conv-delete" || entry.id === "host:conv-archive" || entry.id === "host:conv-pin") {
					if (target.kind !== "history") return { ...entry, hidden: true };
					return entry.id === "host:conv-pin"
						? { ...entry, label: target.pinned ? t("unpinSession") : t("pinSession") }
						: entry;
				}
				// 过户：只在「另一处」行出现（无 owner/convId 的旧条目同样隐藏）。
				if (entry.id === "host:conv-takeover")
					return isElsewhere && takeId && target.owner ? entry : { ...entry, hidden: true };
				// 关闭类是本会话口径，「另一处」行不适用。
				if (isElsewhere && (entry.id === "host:conv-dismiss-subagents" || entry.id === "host:conv-force-dismiss"))
					return { ...entry, hidden: true };
				if (entry.id === "host:conv-dismiss-subagents")
					return { ...entry, label, ...(nFinished === 0 ? { when: [...(entry.when ?? []), "disabled"] } : {}) };
				if (entry.id === "host:conv-force-dismiss") return scopeId ? entry : { ...entry, hidden: true };
				// 固化子代理/临时对话为普通对话：只在内存会话（未落盘、isSubagent 或临时）行显示
				if (entry.id === "host:conv-persist") {
					if (!scopeId) return { ...entry, hidden: true };
					const targetConv = conversations.find((c) => c.id === scopeId);
					const canPersist = Boolean(targetConv && (targetConv.isSubagent || !targetConv.sessionFile));
					if (!canPersist) return { ...entry, hidden: true };
					// 临时对话用「保存为正式对话」而非「固化子代理」措辞（用户视角不是子代理）。
					return targetConv?.isEphemeral ? { ...entry, label: t("saveEphemeral") } : entry;
				}
				// 对话引用三件套：复制 id 运行中对话行与「另一处」行都有（后者是对方会话内的
				// convId）；复制路径历史行恒有、运行中仅落盘的有（inMemory 子代理没有文件，
				// 「另一处」行没有文件信息 → 上面的 scopeId 分支已隐藏）；引用三者皆可，
				// 区域空白处直接隐藏。
				if (entry.id === "host:conv-copy-id") return takeId ? entry : { ...entry, hidden: true };
				if (entry.id === "host:conv-copy-path") {
					if (target.kind === "history") return entry;
					if (!scopeId) return { ...entry, hidden: true };
					const hasFile = conversations.some((c) => c.id === scopeId && c.sessionFile);
					return hasFile ? entry : { ...entry, when: [...(entry.when ?? []), "disabled"] };
				}
				if (entry.id === "host:conv-quote")
					return takeId || target.kind === "history" ? entry : { ...entry, hidden: true };
				return entry;
			});
			// Session collaboration host entries. Member inspection/stop/detach stay
			// available while the plugin is disabled; new/attach/steer require it active.
			if (collabRequest && (target.kind === "history" || target.kind === "running")) {
				const projectCwd = target.kind === "history" ? projectCwdOfPath(target.id) : currentCwd;
				const st = collabFor(projectCwd);
				const links = st?.links ?? [];
				const sid = target.sessionId;
				const mk = (id: string, label: string, order: number): UiSlotEntry => ({
					id,
					slot: "contextmenu.session",
					source: "host",
					label,
					kind: "action",
					order,
					align: "start",
					hidden: false,
					userOverrides: [],
					arrangedBy: [],
				});
				if (sid) {
					const memberLink = links.find((l) => l.childSessionId === sid);
					if (memberLink) {
						const latest = (st?.tasks ?? [])
							.filter((x) => x.linkId === memberLink.linkId)
							.sort((a, b) => b.createdAt - a.createdAt)[0];
						if (latest) entries.push(mk("host:collab-task", t("collabViewTask"), 70));
						const taskActive = !!latest && (latest.status === "running" || latest.status === "starting");
						if (taskActive) {
							if (collabPluginActive) entries.push(mk("host:collab-steer", t("collabSteer"), 71));
							entries.push(mk("host:collab-stop", t("collabStop"), 72));
						}
						// Detach only when no task is active (matches server-side BUSY rule).
						if (!taskActive) entries.push(mk("host:collab-detach", t("collabDetach"), 73));
						entries.push(mk("host:collab-back", t("collabBackToParent"), 74));
					} else if (collabPluginActive) {
						entries.push(mk("host:collab-new", t("collabNew"), 70));
						entries.push(mk("host:collab-attach", t("collabAttach"), 71));
					}
				}
			}
			openContextMenu({
				x,
				y,
				slot: "contextmenu.session",
				target,
				entries,
				// host 条目（上面那两条内置项）的分派器：实现就在本组件里，见 dispatchHostSessionEntry。
				onHostAction: (entry, tgt) => hostActionRef.current(entry, tgt),
			});
		},
		[
			uiContextSession,
			conversations,
			finishedSubagentCount,
			t,
			collabPluginActive,
			collabRequest,
			collabFor,
			projectCwdOfPath,
		],
	);

	/** host 内置条目的分派：危险操作统一打开确认弹窗。 */
	const dispatchHostSessionEntry = useCallback(
		(entry: UiSlotEntry, target: ContextMenuRequest["target"]): void | boolean => {
			const scopeId = target.kind === "running" ? target.id : undefined;
			// 复制 id / 引用的实际对象：运行中行是本会话 conv，「另一处」行是对方会话 conv。
			const takeId = scopeId ?? (target.kind === "elsewhere" ? target.id || undefined : undefined);
			if (entry.id.startsWith("host:collab-") && (target.kind === "history" || target.kind === "running")) {
				const projectCwd = target.kind === "history" ? projectCwdOfPath(target.id) : currentCwd;
				const st = collabFor(projectCwd);
				const sid = (target as { sessionId?: string }).sessionId;
				if (entry.id === "host:collab-new" && sid) {
					setCollabName("");
					setCollabInstruction("");
					setCollabDialog({ kind: "new", projectCwd, parentSessionId: sid });
					return;
				}
				if (entry.id === "host:collab-attach" && sid) {
					setCollabPick("");
					setCollabDialog({ kind: "attach", projectCwd, parentSessionId: sid });
					return;
				}
				const link = st?.links.find((l) => l.childSessionId === sid);
				if (entry.id === "host:collab-back" && link) {
					const parent = findSessionSummaryById(link.parentSessionId);
					if (parent) panelSend({ type: "switch_session", path: parent.path });
					return;
				}
				if (entry.id === "host:collab-detach" && link && st) {
					setPendingConfirm({
						title: t("collabConfirmDetachTitle"),
						body: `${target.label || sid || ""} — ${t("collabConfirmDetachBody")}`,
						confirmLabel: t("collabDetach"),
						danger: true,
						action: () => {
							void sendCollab({
								kind: "detach",
								linkId: link.linkId,
								expectedRevision: st.revision,
								projectCwd,
							});
						},
					});
					return;
				}
				if (!link) return;
				const latest = (st?.tasks ?? [])
					.filter((x) => x.linkId === link.linkId)
					.sort((a, b) => b.createdAt - a.createdAt)[0];
				if (entry.id === "host:collab-task" && latest) {
					requestedTaskResultsRef.current.delete(latest.taskId);
					setCollabDialog({
						kind: "task",
						projectCwd,
						taskId: latest.taskId,
						title: latest.title,
						status: collabStatusText(latest),
						...(latest.errorMessage || latest.errorCode ? { taskError: latest.errorMessage || latest.errorCode } : {}),
					});
					void (async () => {
						const ack = await sendCollab({ kind: "task", taskId: latest.taskId, projectCwd });
						const instruction = ack?.result?.instruction;
						const taskErr =
							ack?.result?.task?.errorMessage || (ack?.result?.task?.errorCode ? ack.result.task.errorCode : undefined);
						if (instruction !== undefined || taskErr !== undefined) {
							setCollabDialog((cur) =>
								cur && cur.kind === "task" && cur.taskId === latest.taskId
									? {
											...cur,
											...(instruction !== undefined ? { instructionText: instruction } : {}),
											...(taskErr !== undefined ? { taskError: taskErr } : {}),
										}
									: cur,
							);
						}
					})();
					return;
				}
				if (entry.id === "host:collab-steer" && latest) {
					setCollabInstruction("");
					setCollabDialog({ kind: "steer", projectCwd, taskId: latest.taskId, title: latest.title });
					return;
				}
				if (entry.id === "host:collab-stop" && latest) {
					void sendCollab({ kind: "stop", taskId: latest.taskId, projectCwd });
					return;
				}
				return;
			}
			if (entry.id === "host:conv-takeover") {
				if (target.kind === "elsewhere" && takeId && target.owner) {
					panelSend({ type: "take_over_conversation", owner: target.owner, id: takeId });
				}
				return;
			}
			if (entry.id === "host:conv-dismiss-subagents") {
				// 对话行 = 只关这条对话下的（含嵌套）；区域空白处 = 全部已结束的。
				if (scopeId) panelSend({ type: "dismiss_finished_subagents", parentId: scopeId });
				else panelSend({ type: "dismiss_finished_subagents" });
				return;
			}
			if (entry.id === "host:conv-force-dismiss") {
				if (!scopeId) return;
				setPendingConfirm({
					title: t("forceDismissConfirm"),
					body: target.label || scopeId,
					confirmLabel: t("ok"),
					danger: true,
					action: () => panelSend({ type: "dismiss_conversation", id: scopeId, force: true }),
				});
				return;
			}
			if (entry.id === "host:conv-pin") {
				if (target.kind === "history" && target.id) {
					panelSend({ type: "pin_session", path: target.id, pinned: !target.pinned });
				}
				return;
			}
			if (entry.id === "host:conv-archive") {
				if (target.kind !== "history" || !target.id) return;
				// 归档不弹确认：立即生效 + 5 秒撤销提示（防误触且不打断操作）。
				archiveSessionWithUndo(target.id, target.label || target.id, !!target.pinned);
				return;
			}
			if (entry.id === "host:conv-delete") {
				if (target.kind !== "history" || !target.id) return;
				setPendingConfirm({
					title: t("deleteSessionTitle"),
					body: t("deleteSessionConfirmBody", { name: target.label || target.id }),
					confirmLabel: t("delete"),
					danger: true,
					action: () => panelSend({ type: "delete_session", path: target.id }),
				});
				return;
			}
			if (entry.id === "host:conv-persist") {
				if (scopeId) panelSend({ type: "persist_conversation", id: scopeId });
				return;
			}
			// 对话引用三件套（复制 id / 复制会话文件路径 / 引用到输入框）。
			if (entry.id === "host:conv-copy-id" && takeId) {
				void navigator.clipboard?.writeText(takeId).catch(() => {});
				return;
			}
			if (entry.id === "host:conv-copy-path") {
				const text =
					target.kind === "history"
						? target.id
						: (scopeId && conversations.find((c) => c.id === scopeId)?.sessionFile) || undefined;
				if (text) void navigator.clipboard?.writeText(text).catch(() => {});
				return;
			}
			if (entry.id === "host:conv-quote") {
				if (target.kind === "history" && target.id) {
					composeToComposer({
						attachments: [
							{
								path: "",
								key: `conv||${target.id}`,
								name: target.label || target.id,
								mode: "conversation",
								sessionPath: target.id,
							},
						],
					});
				} else if (takeId) {
					composeToComposer({
						attachments: [
							{
								path: "",
								key: `conv|${takeId}|`,
								name: target.label || takeId,
								mode: "conversation",
								conversationId: takeId,
							},
						],
					});
				}
				return;
			}
			// 重命名：切出该行内嵌的重命名输入框（与悬停 ✎ 同一套 renaming state）。
			// 菜单直接关闭（返回 undefined），输入框的 autoFocus 负责聚焦。
			if (entry.id === "host:conv-rename") {
				setPendingConfirm(null);
				if (scopeId) {
					const conv = conversations.find((c) => c.id === scopeId);
					setRenameDraft(conv?.title ?? target.label ?? "");
					setRenaming(`conv:${scopeId}`);
				} else if (target.kind === "history" && target.id) {
					const sess =
						Object.values(projectSessions)
							.flat()
							.find((s) => s.path === target.id) ??
						sessions.find((s) => s.path === target.id) ??
						pinnedSessions.find((s) => s.path === target.id);
					setRenameDraft(sess ? displayName(sess) : (target.label ?? ""));
					setRenaming(target.id);
				}
				return;
			}
		},
		[
			panelSend,
			showSessionMenu,
			conversations,
			sessions,
			projectSessions,
			pinnedSessions,
			archiveSessionWithUndo,
			collabFor,
			projectCwdOfPath,
			findSessionSummaryById,
			collabStatusText,
			sendCollab,
			t,
			currentCwd,
		],
	);
	// 每次渲染把最新闭包挂给菜单用的那个 ref（同 App 的 chatRefForPlugins / ContextMenu 的
	// activateRef：挂在 render 上的 ref，不是副作用）。
	hostActionRef.current = dispatchHostSessionEntry;

	/** `leftpanel.sessions` 会话行内嵌区：每条会话行尾渲染同一组条目（icon button，
	 *  title=hint||label，点击交回 onUiAction；badge kind 只显示 badge 文本）。
	 *  分区别名条目（LP_SECTION_ENTRY_IDS）只管分区显隐/排序，不进会话行；
	 *  无条目时返回 null —— 会话行 DOM 与旧版一字不差。 */
	const renderLeftSessions = () => {
		const rows = (uiLeftSessions ?? []).filter((e) => !LP_SECTION_ENTRY_IDS.has(e.id));
		if (rows.length === 0) return null;
		return (
			<span className="lp-slot-sessions">
				{rows.map((entry, i) => {
					const key = `${entry.id}#${i}`;
					const label = entry.label || entry.id;
					const tip = entry.hint || label;
					if (entry.kind === "divider") return <span key={key} className="lp-slot-divider" aria-hidden="true" />;
					if (entry.kind === "badge")
						return (
							<span key={key} className="lp-slot-badge" title={tip}>
								{entry.badge ?? label}
							</span>
						);
					// kind="select"：会话行内嵌小下拉（点行即打开会话，所以要 stopPropagation）。
					if (entry.kind === "select" && entry.options?.length)
						return (
							<select
								key={key}
								className="lp-slot-select"
								title={tip}
								aria-label={label}
								value={
									entry.options.some((o) => o.value === entry.value) ? (entry.value as string) : entry.options[0]!.value
								}
								onClick={(e) => e.stopPropagation()}
								onChange={(e) => {
									e.stopPropagation();
									onUiAction?.(entry, e.target.value);
								}}
							>
								{entry.options.map((o) => (
									<option key={o.value} value={o.value}>
										{o.label}
									</option>
								))}
							</select>
						);
					return (
						<button
							key={key}
							type="button"
							className="lp-slot-btn"
							title={tip}
							aria-label={label}
							onClick={(e) => {
								e.stopPropagation();
								onUiAction?.(entry);
							}}
						>
							{entry.icon ? <span aria-hidden>{entry.icon}</span> : <span>{label}</span>}
						</button>
					);
				})}
			</span>
		);
	};

	/** 会话行 / 运行对话区空白处右键 → 开菜单。每次打开都复位强关的 arm
	 *  （老实现是关闭菜单时复位）：重新打开必须重新确认一次。 */
	const openSessionMenu = useCallback(
		(e: React.MouseEvent, target: SessionMenuTarget) => {
			// 重命名输入框里的右键留给浏览器（见 isEditableTarget）。
			if (isEditableTarget(e.target)) return;
			// 槽位没有可显示的条目（未接线 / 内置两条被隐藏 / 插件也没贡献）→ 交回浏览器。
			if (!sessionMenuAvailable) return;
			e.preventDefault();
			// 行上的处理器要拦冒泡：整个运行对话区（含空白处）也有一个右键处理器。
			e.stopPropagation();
			showSessionMenu(e.clientX, e.clientY, target);
		},
		[sessionMenuAvailable, showSessionMenu],
	);

	useEffect(() => {
		try {
			localStorage.setItem(LS_EXPANDED_PROJECTS, JSON.stringify([...expandedProjects]));
		} catch {}
	}, [expandedProjects]);

	// Reveal only on navigation. Later refreshes respect manual collapse and scroll.
	useLayoutEffect(() => {
		if (currentPinned) {
			setPinnedExpanded(true);
			return;
		}
		if (currentCwd) setExpandedProjects((prev) => (prev.has(currentCwd) ? prev : new Set(prev).add(currentCwd)));
	}, [currentCwd, currentFile, currentPinned]);
	useEffect(() => {
		const save = () => {
			try {
				sessionStorage.setItem(
					TAB_POSITION,
					JSON.stringify({
						file: currentFile,
						top: projectList.current?.scrollTop ?? 0,
						pinned: pinList.current?.scrollTop ?? 0,
						expanded: [...showAllProjectSessions],
						allPins,
					}),
				);
			} catch {}
		};
		window.addEventListener("pagehide", save);
		return () => window.removeEventListener("pagehide", save);
	}, [currentFile, showAllProjectSessions, allPins]);
	useLayoutEffect(() => {
		if (!visible || !ready || !projects.length) return;
		const key = currentFile ? (currentPinned ? "pin:" : "project:") + currentFile : null;
		if (!restored.current && initial && initial.file === currentFile) {
			if (projects.some((p) => expandedProjects.has(p.path) && !projectSessions[p.path])) return;
			if (currentFile && !selectedRow.current) return;
			if (projectList.current) projectList.current.scrollTop = initial.top;
			if (pinList.current) pinList.current.scrollTop = initial.pinned;
			restored.current = true;
			located.current = key;
			return;
		}
		if (!key) {
			located.current = null;
			return;
		}
		if (!selectedRow.current || located.current === key) return;
		restored.current = true;
		located.current = key;
		selectedRow.current.scrollIntoView?.({ block: "nearest" });
	});

	useEffect(() => {
		if (!active || !ready || status !== "open") return;
		if (!cwd) return;
		panelSend({ type: "list_sessions" });
		panelSend({ type: "list_projects" });
	}, [active, ready, status, cwd, panelSend]);

	useEffect(() => {
		if (status !== "open") {
			requestedProjectSessionsRef.current.clear();
			requestedCollabSnapshotsRef.current.clear();
		}
	}, [status]);

	// Collaboration: request one light snapshot per expanded project (other projects
	// are not covered by the active-cwd snapshot request in use-chat).
	useEffect(() => {
		if (!active || !ready || status !== "open" || !collabRequest) return;
		for (const path of expandedProjects) {
			const key = normalizeCollabCwd(path);
			if (requestedCollabSnapshotsRef.current.has(key)) continue;
			requestedCollabSnapshotsRef.current.add(key);
			void collabRequest({ kind: "snapshot", projectCwd: path });
		}
	}, [active, ready, status, expandedProjects, collabRequest]);

	useEffect(() => {
		if (!active || !ready || status !== "open") return;
		for (const path of expandedProjects) {
			if (requestedProjectSessionsRef.current.has(path)) continue;
			requestedProjectSessionsRef.current.add(path);
			if (path === currentCwd) requestedSelection.current = currentFile;
			panelSend({ type: "list_project_sessions", path });
		}
	}, [active, ready, status, expandedProjects, panelSend, currentCwd, currentFile]);

	// 同项目搜索命中旧会话时 cwd 不变，原有订阅不会自动刷新。
	// 每次选择只补查一次，归档会话不在结果中也不会重复请求。
	const currentHistory = projectSessions[currentCwd];
	useEffect(() => {
		if (!active || !ready || status !== "open" || requestedSelection.current === currentFile) return;
		requestedSelection.current = currentFile;
		if (!currentFile || currentPinned || !currentHistory || currentHistory.some((s) => s.path === currentFile)) return;
		panelSend({ type: "list_project_sessions", path: currentCwd });
	}, [currentFile, currentCwd, currentPinned, currentHistory, active, ready, status, panelSend]);

	const togglePinned = () => {
		setPinnedExpanded((prev) => {
			try {
				localStorage.setItem(LS_PINNED_EXPANDED, prev ? "0" : "1");
			} catch {}
			return !prev;
		});
	};

	const toggleProject = (path: string) => {
		const collapsing = expandedProjects.has(path);
		setExpandedProjects((prev) => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
		// 收起目录同时重置“查看更多”，下次展开仍从最近 5 个会话开始。
		if (collapsing) {
			setShowAllProjectSessions((prev) => {
				if (!prev.has(path)) return prev;
				const next = new Set(prev);
				next.delete(path);
				return next;
			});
		}
	};

	const openProject = (path: string) => {
		// 目录只负责浏览；点击具体会话才切换项目并打开会话。
		toggleProject(path);
	};

	/** 手动命名（s.name）原样展示；自动标题（首条消息）走本地规则清洗，零额外调用。 */
	const displayName = (s: SessionSummary): string => {
		const title = s.name || cleanSessionTitle(s.firstMessage);
		return title.length > 0 ? title : t("emptyChat");
	};

	const projectName = (path: string): string => path.split(/[\\/]/).pop() || path;

	const delButton = (
		_key: string,
		hint: string,
		confirmHint: string,
		onConfirm: () => void,
		icon?: React.ReactNode,
	) => (
		<button
			type="button"
			className="lp-del"
			title={hint}
			onClick={(e) => {
				e.stopPropagation();
				setPendingConfirm({
					title: hint,
					body: confirmHint,
					confirmLabel: hint,
					danger: true,
					action: onConfirm,
				});
			}}
		>
			{icon ?? <LuTrash2 />}
		</button>
	);

	const statusLabels = {
		running: t("streaming"),
		failed: t("planBoardFailed"),
		unread: t("sessionUnread"),
		waiting: t("waitingQuestionBadge"),
		approval: t("toolApprovalTitle"),
	};
	type LeftRow = SessionSummary & { convId?: string; synthetic?: boolean };
	const renderSessionRow = (s: LeftRow, memberInfo?: { latestTask?: CollabTaskSummary }) => {
		const synthetic = !!s.synthetic;
		const active = synthetic ? activeConversationId === s.convId : currentFile === s.path;
		const pending = !synthetic && pendingSessionPath === s.path;
		const name = displayName(s);
		const pinned = !!s.pinned;
		const c = (s.sessionId ? liveBySid.get(s.sessionId) : undefined) ?? (s.path ? live.get(s.path) : undefined);
		const time = formatRelativeTime(s.modified, now, locale === "zh" ? "zh" : "en");
		const isApproval = !!c && c.id === approvalId;
		const status = resolveSessionStatus({
			task: memberInfo?.latestTask,
			conv: c,
			isApproval,
		});
		type TKey = Parameters<ReturnType<typeof useT>>[0];
		const statusLabel = status.kind !== "none" ? t(status.labelKey as TKey) : "";
		const label = statusLabel || time;
		const legacyStatusClass =
			status.kind === "question"
				? "waiting"
				: status.kind === "executing"
					? "running"
					: status.kind === "failure"
						? "failed"
						: "";
		return (
			<div
				className={`lp-row lp-tree-session-row${memberInfo ? " lp-collab-member-row" : ""}`}
				key={synthetic ? `conv:${s.convId}` : s.path}
				onContextMenu={(e) =>
					openSessionMenu(
						e,
						synthetic
							? {
									id: s.convId ?? "",
									kind: "running",
									label: name,
									...(s.sessionId ? { sessionId: s.sessionId } : {}),
								}
							: {
									id: s.path,
									kind: "history",
									label: name,
									pinned: s.pinned,
									...(s.sessionId ? { sessionId: s.sessionId } : {}),
								},
					)
				}
			>
				<button
					type="button"
					className={`session-item ${active ? "active" : ""}${pending ? " pending" : ""}`}
					ref={active ? selectedRow : undefined}
					aria-current={active ? "page" : undefined}
					aria-busy={pending || undefined}
					title={statusLabel ? `${name}\n${statusLabel}` : name}
					onClick={() => {
						if (renaming) return;
						const openByStableId = (): boolean => {
							if (s.convId) panelSend({ type: "switch_conversation", id: s.convId });
							else if (s.path) {
								beginSwitchTrace({ source: "left-panel", targetPath: s.path });
								panelSend({ type: "switch_session", path: s.path });
							} else if (s.sessionId) {
								panelSend({ type: "switch_session", path: "", sessionId: s.sessionId });
							} else return false;
							return true;
						};
						if (synthetic) {
							if (active) {
								onReturnToChat?.();
								return;
							}
							openByStableId();
							return;
						}
						if (active) {
							if (pendingSessionPath) {
								beginSwitchTrace({ source: "left-panel", targetPath: s.path });
								panelSend({ type: "switch_session", path: s.path });
							} else {
								onReturnToChat?.();
							}
							return;
						}
						if (pending) return;
						openByStableId();
					}}
				>
					<span className="session-info">
						{renaming === s.path ? (
							<input
								autoFocus
								className="session-rename-input"
								value={renameDraft}
								placeholder={t("renameSessionPlaceholder")}
								onClick={(e) => e.stopPropagation()}
								onChange={(e) => setRenameDraft(e.target.value)}
								onKeyDown={(e) => {
									e.stopPropagation();
									if (e.key === "Enter" && !e.nativeEvent.isComposing) {
										const next = renameDraft.trim();
										if (next) panelSend({ type: "rename_session", path: s.path, name: next });
										setRenaming(null);
									} else if (e.key === "Escape") {
										setRenaming(null);
									}
								}}
								onBlur={() => setRenaming(null)}
							/>
						) : (
							<span className="session-title">{name}</span>
						)}
					</span>
					<span className="session-meta" title={pending ? t("loadingSession") : label}>
						{pending ? (
							<span
								className="session-pending-spinner"
								role="status"
								aria-label={t("loadingSession")}
								title={t("loadingSession")}
							/>
						) : status.kind !== "none" ? (
							<CollabStatusIcon status={status} className={`lp-status ${legacyStatusClass} lp-status-icon`} />
						) : c?.sessionActivity === "unread" ? (
							<span role="img" aria-label={t("sessionUnread")} className="lp-status unread" />
						) : (
							<>
								<span className="session-time">{time}</span>
								<span className="lp-time-short">{formatRelativeTime(s.modified, now, "short")}</span>
							</>
						)}
					</span>
				</button>
				{!synthetic && (
					<span className="lp-session-actions">
						<button
							type="button"
							className="lp-session-action lp-pin"
							title={pinned ? t("unpinSession") : t("pinSession")}
							aria-label={pinned ? t("unpinSession") : t("pinSession")}
							aria-pressed={pinned}
							onClick={(e) => {
								e.stopPropagation();
								panelSend({ type: "pin_session", path: s.path, pinned: !pinned });
							}}
						>
							{pinned ? <LuPinOff /> : <LuPin />}
						</button>
						<button
							type="button"
							className="lp-session-action lp-archive"
							title={t("archiveSession")}
							aria-label={t("archiveSession")}
							aria-busy={pendingArchive.has(s.path) || undefined}
							disabled={pendingArchive.has(s.path)}
							onClick={(e) => {
								e.stopPropagation();
								archiveSessionWithUndo(s.path, name, pinned);
							}}
						>
							<LuArchive />
						</button>
					</span>
				)}
				{renderLeftSessions()}
			</div>
		);
	};

	// Render one project-scoped tree. Pools include history, pinned rows, open
	// running instances and task-summary placeholders; each session appears once
	// (keyed by stable sessionId when available), children never consume the
	// five-root preview slots, and pinned parents carry their whole group.
	const renderList = (rows: SessionSummary[], all: boolean, toggle: () => void, projectCwd?: string) => {
		const scopeGroups = new Map<string, { cwd: string; rows: SessionSummary[] }>();
		if (projectCwd !== undefined) {
			const key = normalizeCollabCwd(projectCwd) || projectCwd;
			scopeGroups.set(key, { cwd: projectCwd, rows });
		} else {
			for (const r of rows) {
				const cwd = r.cwd || currentCwd;
				const key = normalizeCollabCwd(cwd) || cwd;
				let g = scopeGroups.get(key);
				if (!g) {
					g = { cwd, rows: [] };
					scopeGroups.set(key, g);
				}
				g.rows.push(r);
			}
			if (scopeGroups.size === 0) scopeGroups.set("", { cwd: currentCwd, rows });
		}
		const listKey = (r: { sessionId?: string; path?: string; convId?: string }): string =>
			r.sessionId
				? `sid:${r.sessionId}`
				: r.path
					? `path:${normalizePathForCompare(r.path)}`
					: `conv:${r.convId ?? ""}`;
		const renderScope = (groupRows: SessionSummary[], groupCwd: string) => {
			const normCwd = normalizeCollabCwd(groupCwd);
			const st = collabFor(groupCwd || currentCwd);
			const links = st?.links ?? [];
			const tasks = st?.tasks ?? [];
			const memberIds = new Set(links.map((l) => l.childSessionId));
			const memberParent = new Map(links.map((l) => [l.childSessionId, l.parentSessionId]));
			const pool: LeftRow[] = [];
			const poolByKey = new Map<string, LeftRow>();
			const addRow = (row: LeftRow): LeftRow => {
				const k = listKey(row);
				const existing = poolByKey.get(k);
				if (existing) {
					if (!existing.path && row.path) existing.path = row.path;
					if (!existing.convId && row.convId) existing.convId = row.convId;
					if (!existing.sessionId && row.sessionId) existing.sessionId = row.sessionId;
					if (!existing.firstMessage && row.firstMessage) existing.firstMessage = row.firstMessage;
					if (!existing.cwd && row.cwd) existing.cwd = row.cwd;
					if (!existing.synthetic && existing.path === "" && row.path) existing.synthetic = false;
					if (existing.pinned === undefined && row.pinned !== undefined) existing.pinned = row.pinned;
					if (!existing.modified && row.modified) existing.modified = row.modified;
					return existing;
				}
				const copy: LeftRow = { ...row };
				pool.push(copy);
				poolByKey.set(k, copy);
				return copy;
			};
			const pinnedScope = projectCwd === undefined;
			const pinnedSids = new Set(pinnedSessions.map((r) => r.sessionId).filter(Boolean) as string[]);
			const pinnedPaths = new Set(pinnedSessions.map((r) => normalizePathForCompare(r.path)));
			// Full row pool (history + pinned + running instances) for both sections:
			// a pinned member still renders once under its (non-pinned) parent root
			// in the project tree; a pinned parent carries its whole group.
			const projectHistoryKey = Object.keys(projectSessions).find((k) => normalizeCollabCwd(k) === normCwd) ?? groupCwd;
			const allHistory =
				projectSessions[projectHistoryKey] ?? (normCwd === normalizeCollabCwd(currentCwd) ? sessions : []);
			for (const r of allHistory) addRow(r);
			for (const r of pinnedSessions) {
				if (normalizeCollabCwd(r.cwd || currentCwd) === normCwd) addRow(r);
			}
			// Scope rows (pinned list or project history) always take precedence in ordering.
			for (const r of groupRows) addRow(r);
			// Open conversations (including newly created members not yet persisted in history).
			for (const conv of conversations) {
				if (!conv.sessionId) continue;
				if (conv.isSubagent || conv.isEphemeral) continue;
				if (normalizeCollabCwd(conv.cwd) !== normCwd) continue;
				const k = `sid:${conv.sessionId}`;
				const existing =
					poolByKey.get(k) ??
					(conv.sessionFile ? poolByKey.get(`path:${normalizePathForCompare(conv.sessionFile)}`) : undefined);
				if (existing) {
					existing.convId = conv.id;
					if (!existing.path && conv.sessionFile) existing.path = conv.sessionFile;
					if (!existing.sessionId) existing.sessionId = conv.sessionId;
					if (existing.path === "" && conv.sessionFile) existing.synthetic = false;
					if (!existing.firstMessage) existing.firstMessage = conv.title;
				} else {
					addRow({
						path: conv.sessionFile ?? "",
						sessionId: conv.sessionId,
						firstMessage: conv.title,
						messageCount: conv.messageCount,
						modified: Date.now(),
						cwd: conv.cwd,
						convId: conv.id,
						synthetic: !conv.sessionFile,
					});
				}
			}
			// Relations whose member has no persisted row / open instance yet: derive
			// a synthetic row from the relation + task summary so it is never lost.
			for (const l of links) {
				const k = `sid:${l.childSessionId}`;
				if (poolByKey.has(k)) continue;
				const latest = tasks.filter((x) => x.linkId === l.linkId).sort((a, b) => b.createdAt - a.createdAt)[0];
				addRow({
					path: "",
					sessionId: l.childSessionId,
					firstMessage: latest?.title ?? l.childSessionId.slice(0, 8),
					messageCount: 0,
					modified: latest?.createdAt ?? l.createdAt,
					cwd: groupCwd,
					synthetic: true,
				});
			}
			const poolKeyForSid = (sid: string): string | undefined =>
				poolByKey.has(`sid:${sid}`) ? `sid:${sid}` : undefined;
			const scopeKeys = new Set(groupRows.map((r) => listKey(r)));
			const isChildUnderPoolParent = (r: LeftRow): boolean => {
				if (!r.sessionId || !memberIds.has(r.sessionId)) return false;
				const parent = memberParent.get(r.sessionId);
				if (!parent) return false;
				return poolKeyForSid(parent) !== undefined;
			};
			const isPinnedRootRow = (r: LeftRow): boolean =>
				!!r.pinned ||
				(!!r.sessionId && pinnedSids.has(r.sessionId)) ||
				(!!r.path && pinnedPaths.has(normalizePathForCompare(r.path)));
			const roots = pool.filter((r) => {
				if (isChildUnderPoolParent(r)) return false;
				if (pinnedScope) return scopeKeys.has(listKey(r));
				// Pinned non-member roots live in the pinned section; members are
				// rendered under their root parent (whether pinned or not).
				return !isPinnedRootRow(r);
			});
			if (pinnedScope) {
				const order = new Map(groupRows.map((r, i) => [listKey(r), i]));
				roots.sort((a, b) => (order.get(listKey(a)) ?? 0) - (order.get(listKey(b)) ?? 0));
			}
			const extra = roots.length - DEFAULT_VISIBLE_SESSIONS;
			const shownRoots = extra <= 0 ? roots : all ? roots : roots.slice(0, DEFAULT_VISIBLE_SESSIONS);
			if (extra > 0 && !all) {
				const isCurrentRoot = (r: LeftRow): boolean =>
					(!!currentFile && r.path === currentFile) ||
					(!!activeConversationId && r.convId === activeConversationId) ||
					(!!currentFile &&
						pool.some(
							(x) =>
								x.path === currentFile && !!x.sessionId && x.sessionId === r.sessionId && !isChildUnderPoolParent(r),
						));
				let targetRoot: LeftRow | undefined;
				if (!shownRoots.some(isCurrentRoot)) {
					const curRow =
						pool.find((r) => currentFile && r.path === currentFile) ??
						(activeConversationId ? pool.find((r) => r.convId === activeConversationId) : undefined);
					let currentRootSid: string | undefined;
					if (curRow?.sessionId) {
						if (memberIds.has(curRow.sessionId)) currentRootSid = memberParent.get(curRow.sessionId);
						else currentRootSid = curRow.sessionId;
					}
					if (currentRootSid) targetRoot = roots.find((s) => s.sessionId === currentRootSid);
					else if (curRow) {
						targetRoot = roots.find(
							(r) =>
								(!!curRow.path && r.path === curRow.path) || (!!curRow.sessionId && r.sessionId === curRow.sessionId),
						);
					}
				}
				if (targetRoot) shownRoots[shownRoots.length - 1] = targetRoot;
			}
			return (
				<>
					{shownRoots.map((root) => {
						const children = root.sessionId ? links.filter((l) => l.parentSessionId === root.sessionId) : [];
						if (children.length === 0) return renderSessionRow(root);
						const expanded = collabExpanded.has(root.sessionId!);
						let runningCount = 0;
						let pendingCount = 0;
						const childTasks = new Map<string, CollabTaskSummary | undefined>();
						for (const l of children) {
							const latest = tasks.filter((x) => x.linkId === l.linkId).sort((a, b) => b.createdAt - a.createdAt)[0];
							childTasks.set(l.linkId, latest);
							if (latest && (latest.status === "running" || latest.status === "starting")) {
								runningCount += 1;
								if (latest.pending === "approval" || latest.pending === "question") pendingCount += 1;
							}
						}
						const countTooltip =
							pendingCount > 0
								? t("collabCountTooltip", { running: runningCount, pending: pendingCount })
								: t("collabCountTooltipRunning", { running: runningCount });
						return (
							<div key={root.sessionId ?? root.path} className="lp-collab-group">
								<div className="lp-collab-root">
									<button
										type="button"
										className="lp-collab-toggle"
										aria-expanded={expanded}
										aria-label={expanded ? t("collapseSection") : t("expandSection")}
										title={!expanded && runningCount > 0 ? countTooltip : undefined}
										onClick={(e) => {
											e.stopPropagation();
											setCollabExpanded((prev) => {
												const next = new Set(prev);
												if (next.has(root.sessionId!)) next.delete(root.sessionId!);
												else next.add(root.sessionId!);
												return next;
											});
										}}
									>
										{expanded ? <LuChevronDown /> : <LuChevronRight />}
										{!expanded && runningCount > 0 && (
											<span className="lp-collab-count" title={countTooltip}>
												{runningCount}
											</span>
										)}
									</button>
									{renderSessionRow(root)}
								</div>
								{expanded &&
									children.map((link) => {
										const child = pool.find((r) => r.sessionId === link.childSessionId);
										if (!child) return null;
										const latest = childTasks.get(link.linkId);
										return (
											<div key={child.sessionId ?? child.path} className="lp-collab-member">
												{renderSessionRow(child, { latestTask: latest })}
											</div>
										);
									})}
							</div>
						);
					})}
					{extra > 0 && (
						<button
							type="button"
							className={all ? "lp-tree-less" : "lp-tree-more"}
							aria-expanded={all}
							onClick={toggle}
						>
							{all ? <LuChevronUp /> : <LuChevronDown />}
							<span>{all ? t("collapseMsg") : t("showMoreSessions", { n: extra })}</span>
						</button>
					)}
				</>
			);
		};
		return (
			<>
				{[...scopeGroups.values()].map((g) => (
					<Fragment key={normalizeCollabCwd(g.cwd) || g.cwd}>{renderScope(g.rows, g.cwd)}</Fragment>
				))}
			</>
		);
	};

	const renderCollabDialog = () => {
		if (!collabDialog) return null;
		const dialog = collabDialog;
		const close = () => setCollabDialog(null);
		const setDialogError = (error: string) => setCollabDialog((cur) => (cur ? { ...cur, error } : cur));
		const run = async () => {
			if (dialog.kind === "new") {
				const name = collabName.trim();
				const instruction = collabInstruction.trim();
				if (!name || !instruction || !dialog.parentSessionId) {
					setDialogError(t("collabRequestFailed"));
					return;
				}
				const ack = await sendCollab({
					kind: "create",
					parentSessionId: dialog.parentSessionId,
					name,
					instruction,
					projectCwd: dialog.projectCwd,
				});
				if (ack?.ok) {
					const pid = dialog.parentSessionId;
					setCollabExpanded((prev) => (prev.has(pid) ? prev : new Set(prev).add(pid)));
					close();
				} else setDialogError(ack?.error || ack?.errorCode || t("collabRequestFailed"));
				return;
			}
			if (dialog.kind === "attach") {
				if (!collabPick || !dialog.parentSessionId) return;
				const st = collabFor(dialog.projectCwd);
				const ack = await sendCollab({
					kind: "attach",
					parentSessionId: dialog.parentSessionId,
					childSessionId: collabPick,
					...(st ? { expectedRevision: st.revision } : {}),
					projectCwd: dialog.projectCwd,
				});
				if (ack?.ok) {
					const pid = dialog.parentSessionId;
					setCollabExpanded((prev) => (prev.has(pid) ? prev : new Set(prev).add(pid)));
					close();
				} else setDialogError(ack?.error || ack?.errorCode || t("collabRequestFailed"));
				return;
			}
			if (dialog.kind === "steer") {
				const instruction = collabInstruction.trim();
				if (!instruction || !dialog.taskId) return;
				const ack = await sendCollab({
					kind: "steer",
					taskId: dialog.taskId,
					instruction,
					projectCwd: dialog.projectCwd,
				});
				if (ack?.ok) close();
				else setDialogError(ack?.error || ack?.errorCode || t("collabRequestFailed"));
				return;
			}
			close();
		};
		let body: React.ReactNode = null;
		if (dialog.kind === "new") {
			body = (
				<>
					<label className="lp-collab-field">
						<span>{t("collabNameLabel")}</span>
						<input
							autoFocus
							value={collabName}
							onChange={(e) => setCollabName(e.target.value)}
							placeholder={t("collabNameLabel")}
						/>
					</label>
					<label className="lp-collab-field">
						<span>{t("collabInstructionLabel")}</span>
						<textarea
							rows={5}
							value={collabInstruction}
							onChange={(e) => setCollabInstruction(e.target.value)}
							placeholder={t("collabInstructionLabel")}
						/>
					</label>
				</>
			);
		} else if (dialog.kind === "attach") {
			const st = collabFor(dialog.projectCwd);
			const memberIds = new Set((st?.links ?? []).map((l) => l.childSessionId));
			const parentIds = new Set((st?.links ?? []).map((l) => l.parentSessionId));
			const seen = new Set<string>();
			const candidates: SessionSummary[] = [];
			for (const list of [sessions, projectSessions[dialog.projectCwd] ?? [], pinnedSessions]) {
				for (const item of list) {
					if (!item.sessionId || seen.has(item.path)) continue;
					seen.add(item.path);
					if (item.sessionId === dialog.parentSessionId) continue;
					if (memberIds.has(item.sessionId)) continue;
					if (parentIds.has(item.sessionId)) continue;
					candidates.push(item);
				}
			}
			body = (
				<>
					{candidates.length === 0 ? (
						<div className="lp-collab-empty">{t("collabNoCandidates")}</div>
					) : (
						<div className="lp-collab-candidates">
							{candidates.map((cand) => (
								<label key={cand.path} className="lp-collab-candidate">
									<input
										type="radio"
										name="collab-attach-target"
										checked={collabPick === cand.sessionId}
										onChange={() => setCollabPick(cand.sessionId!)}
									/>
									<span className="lp-collab-candidate-title">{displayName(cand)}</span>
									<span className="lp-collab-candidate-time">
										{formatRelativeTime(cand.modified, now, locale === "zh" ? "zh" : "en")}
									</span>
								</label>
							))}
						</div>
					)}
				</>
			);
		} else if (dialog.kind === "steer") {
			body = (
				<label className="lp-collab-field">
					<span>{t("collabSteerTitle")}</span>
					<textarea
						autoFocus
						rows={4}
						value={collabInstruction}
						onChange={(e) => setCollabInstruction(e.target.value)}
						placeholder={t("collabSteerTitle")}
					/>
				</label>
			);
		} else if (dialog.kind === "task") {
			body = (
				<div className="lp-collab-task-detail">
					<div className="lp-collab-task-title">{dialog.title}</div>
					<div className="lp-collab-task-status-line">{dialog.status}</div>
					{dialog.taskError && <div className="lp-collab-dialog-error">{dialog.taskError}</div>}
					<div className="lp-collab-task-section">{t("collabTaskInstruction")}</div>
					<pre className="lp-collab-task-text">{dialog.instructionText ?? t("loading")}</pre>
					{dialog.resultText !== undefined ? (
						<>
							<div className="lp-collab-task-section">{t("collabTaskResult")}</div>
							<pre className="lp-collab-task-text">{dialog.resultText}</pre>
						</>
					) : dialog.resultError ? (
						<>
							<div className="lp-collab-task-section">{t("collabTaskResult")}</div>
							<div className="lp-collab-empty">{dialog.resultError}</div>
						</>
					) : null}
				</div>
			);
		}
		return (
			<div
				className="lp-collab-dialog-backdrop"
				role="dialog"
				aria-modal="true"
				onClick={(e) => {
					if (e.target === e.currentTarget) close();
				}}
			>
				<div className="lp-collab-dialog">
					<div className="lp-collab-dialog-title">
						{dialog.kind === "new"
							? t("collabNewTitle")
							: dialog.kind === "attach"
								? t("collabAttachTitle")
								: dialog.kind === "steer"
									? t("collabSteerTitle")
									: t("collabTaskTitle")}
					</div>
					{body}
					{dialog.error && <div className="lp-collab-dialog-error">{dialog.error}</div>}
					<div className="lp-collab-dialog-actions">
						<button type="button" className="lp-collab-btn" onClick={close}>
							{dialog.kind === "task" ? t("close") : t("collabDialogCancel")}
						</button>
						{dialog.kind !== "task" && (
							<button
								type="button"
								className="lp-collab-btn primary"
								disabled={dialog.kind === "attach" && !collabPick}
								onClick={() => void run()}
							>
								{t("collabDialogConfirm")}
							</button>
						)}
					</div>
				</div>
			</div>
		);
	};

	const currentSessionSummary = currentFile
		? [...sessions, ...Object.values(projectSessions).flat(), ...pinnedSessions].find((x) => x.path === currentFile)
		: undefined;
	const currentMemberLink = (() => {
		const sid = currentSessionSummary?.sessionId;
		if (!sid || !currentFile) return undefined;
		const st = collabFor(projectCwdOfPath(currentFile));
		return st?.links.find((l) => l.childSessionId === sid);
	})();
	const currentParentSummary = currentMemberLink
		? findSessionSummaryById(currentMemberLink.parentSessionId)
		: undefined;

	return (
		<aside className="panel panel-left lp-panel">
			<div className="lp-brand-row">
				<span className="lp-brand-name">Cc</span>
				<div className="lp-brand-actions">
					{collapsible && onToggleCollapse && (
						<button
							type="button"
							className="lp-brand-toggle"
							title={t("collapsePanel")}
							aria-label={t("collapsePanel")}
							onClick={onToggleCollapse}
						>
							<LuPanelLeft />
						</button>
					)}
					<button
						type="button"
						className="lp-brand-search"
						title={t("searchGlobalTip")}
						aria-label={t("searchGlobal")}
						onClick={onOpenGlobalSearch}
					>
						<LuSearch />
					</button>
				</div>
			</div>
			<nav className="lp-primary-nav" aria-label={t("newTask")}>
				<button
					type="button"
					className="lp-primary-action"
					onClick={() => {
						onNewTask();
						focusComposer();
					}}
				>
					<LuSquarePen />
					<span>{t("newTask")}</span>
				</button>

				{!!uiLeftNav?.length && (
					<div className="lp-plugin-nav">
						{uiLeftNav.map((entry) => {
							const active = !!activeMainPanel && entry.source === `plugin:${activeMainPanel}`;
							return (
								<button
									key={entry.id}
									type="button"
									className={`lp-primary-action${active ? " active" : ""}`}
									aria-pressed={active}
									title={entry.hint ?? entry.label}
									data-slot-item={entry.id}
									onClick={() => onUiAction?.(entry)}
								>
									<PluginIcon icon={entry.icon} iconSvg={entry.iconSvg} className="lp-primary-svg" />
									<span>{entry.label}</span>
								</button>
							);
						})}
					</div>
				)}
			</nav>
			{currentMemberLink && (
				<div className="lp-collab-banner">
					<span className="lp-collab-banner-text">
						{t("collabParentLabel")}:{" "}
						{currentParentSummary ? displayName(currentParentSummary) : currentMemberLink.parentSessionId.slice(0, 8)}
					</span>
					<button
						type="button"
						className="lp-collab-btn"
						onClick={() => {
							if (currentParentSummary) panelSend({ type: "switch_session", path: currentParentSummary.path });
						}}
					>
						{t("collabBackToParent")}
					</button>
				</div>
			)}
			{collabError && (
				<div className="lp-collab-error" role="alert">
					<span>{collabError}</span>
					<button type="button" onClick={() => setCollabError(null)} aria-label={t("close")}>
						×
					</button>
				</div>
			)}
			{pinnedSessions.length > 0 && (
				<div className="lp-section pinned-sessions-section">
					<button
						type="button"
						className="lp-section-header pinned-sessions-toggle"
						aria-expanded={pinnedExpanded}
						onClick={togglePinned}
					>
						<span className="lp-section-title">{t("pinnedSessions")}</span>
						{pinnedExpanded ? <LuChevronDown /> : <LuChevronRight />}
					</button>
					{pinnedExpanded && (
						<div ref={pinList} className="lp-tree-children pinned-sessions-list">
							{renderList(pinnedSessions, allPins, () => setAllPins((v) => !v))}
						</div>
					)}
				</div>
			)}
			<div className="lp-section project-tree-section panel-projects">
				<div className="lp-section-header">
					<div className="lp-section-title panel-section-title lp-tree-heading">
						<span className="lp-section-title-text">{t("projects")}</span>
					</div>
					<div className="lp-section-actions">
						<button
							type="button"
							className="lp-section-action lp-project-action"
							title={t("manageProjects")}
							aria-label={t("manageProjects")}
							onClick={() => setProjectPickerOpen(true)}
						>
							<LuFolderPlus />
						</button>
					</div>
				</div>
				<div ref={projectList} className="lp-section-body project-tree-scroll" role="tree" aria-label={t("projects")}>
					{projects.length === 0 && <div className="panel-empty">{t("noHistory")}</div>}
					{projects.map((p) => {
						const activeProject = currentCwd === p.path;
						const expanded = expandedProjects.has(p.path);
						const projectHistory = (projectSessions[p.path] ?? (activeProject ? sessions : undefined))?.filter(
							(s) => !s.pinned,
						);
						const showAllSessions = showAllProjectSessions.has(p.path);
						return (
							<div className="lp-tree-project" key={p.path} data-project-path={p.path}>
								<div className="lp-row lp-tree-project-row" onDragStart={(e) => e.preventDefault()}>
									<button
										type="button"
										className={`project-item ${activeProject ? "active" : ""}`}
										title={p.path}
										aria-expanded={expanded}
										onClick={() => openProject(p.path)}
									>
										<LuFolder className="project-icon" />
										<span className="project-info">
											<span className="project-name">{projectName(p.path)}</span>
										</span>
										<span
											className="lp-tree-toggle"
											title={expanded ? t("collapseSection") : t("expandSection")}
											aria-expanded={expanded}
											onClick={(e) => {
												e.stopPropagation();
												toggleProject(p.path);
											}}
										>
											{expanded ? <LuChevronDown /> : <LuChevronRight />}
										</span>
									</button>
									{activeProject && (
										<button
											type="button"
											className="lp-del lp-rename lp-project-new-chat"
											title={t("newChatTip")}
											aria-label={t("newChat")}
											onClick={(e) => {
												e.stopPropagation();
												panelSend({ type: "new_chat" });
												focusComposer();
											}}
										>
											<LuPlus />
										</button>
									)}
									{delButton(`proj:${p.path}`, t("deleteProject"), t("deleteProjectConfirm"), () =>
										panelSend({ type: "remove_project", path: p.path }),
									)}
								</div>
								{expanded && (
									<div className="lp-tree-children" role="group">
										{(() => {
											const normCwd = normalizeCollabCwd(p.path);
											const collabSt = collabFor(p.path);
											const hasRunning = conversations.some(
												(c) => !c.isSubagent && !c.isEphemeral && normalizeCollabCwd(c.cwd) === normCwd,
											);
											const hasCollab = !!collabSt && (collabSt.links.length > 0 || collabSt.tasks.length > 0);
											if (projectHistory === undefined && !hasRunning && !hasCollab) {
												return <div className="panel-empty lp-tree-empty">{t("loading")}</div>;
											}
											if ((projectHistory?.length ?? 0) === 0 && !hasRunning && !hasCollab) {
												return <div className="panel-empty lp-tree-empty">{t("noHistory")}</div>;
											}
											return renderList(
												projectHistory ?? [],
												showAllSessions,
												() =>
													setShowAllProjectSessions((prev) => {
														const next = new Set(prev);
														if (showAllSessions) next.delete(p.path);
														else next.add(p.path);
														return next;
													}),
												p.path,
											);
										})()}
									</div>
								)}
							</div>
						);
					})}
				</div>
			</div>
			<nav className="lp-footer" aria-label={t("settings")}>
				<button
					type="button"
					title={t("settings")}
					aria-label={t("settings")}
					aria-pressed={settingsActive}
					onClick={onOpenSettings}
				>
					<LuSettings />
					<span>{t("settings")}</span>
				</button>
				<button
					type="button"
					title={t("pluginEntry")}
					aria-label={t("pluginEntry")}
					aria-pressed={pluginsActive}
					onClick={onOpenPlugins}
				>
					<LuPuzzle />
				</button>
				<button type="button" title={t("archivedHistory")} aria-label={t("archivedHistory")} onClick={onOpenHistory}>
					<LuArchive />
				</button>
			</nav>
			<ProjectPicker
				open={projectPickerOpen}
				currentCwd={currentCwd}
				pathCompletions={pathCompletions ?? []}
				workspaceRoots={workspaceRoots}
				onClose={() => setProjectPickerOpen(false)}
				onSelectDirectory={(path) => panelSend({ type: "set_cwd", path })}
				onCreateProject={(path) => panelSend({ type: "make_dir", path, setAsCwd: true })}
			/>
			{archiveUndo && (
				<div className="lp-undo-toast" role="status">
					<span className="lp-undo-toast-text">{t("sessionArchivedToast", { name: archiveUndo.name })}</span>
					<button type="button" className="lp-undo-toast-btn" onClick={undoArchive}>
						{t("undoAction")}
					</button>
				</div>
			)}
			{projectDragOverlay &&
				typeof document !== "undefined" &&
				createPortal(
					<div
						ref={projectDragOverlayRef}
						className="lp-project-drag-float"
						style={{ transform: `translate3d(${projectDragOverlay.x}px, ${projectDragOverlay.y}px, 0)` }}
						aria-hidden="true"
					>
						<LuFolder className="project-icon" />
						<span className="project-name">{projectDragOverlay.name}</span>
					</div>,
					document.body,
				)}
			{renderCollabDialog()}
			{pendingConfirm && (
				<ConfirmDialog
					title={pendingConfirm.title}
					confirmLabel={pendingConfirm.confirmLabel}
					danger={pendingConfirm.danger}
					onClose={() => setPendingConfirm(null)}
					onConfirm={pendingConfirm.action}
				>
					{pendingConfirm.body}
				</ConfirmDialog>
			)}
		</aside>
	);
});
