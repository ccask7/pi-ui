import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type PointerEvent as ReactPointerEvent,
} from "react";
import { TopBar } from "./components/TopBar";
import { mainPanelPluginId, type WorkspacePageId } from "./workspace-page";
import { CollaborationButton, CollaborationPanel } from "./components/CollaborationPanel";
import { useCollabWorkspace } from "./collab-workspace";
import { ChatTabBar } from "./components/ChatTabBar.js";
import { LeftPanel } from "./components/LeftPanel";
import { RightPanel } from "./components/RightPanel";
import { MessageList } from "./components/MessageList";
import { CapabilitiesPanel } from "./components/CapabilitiesPanel";
import { ChatInput } from "./components/ChatInput";
import { GoalBar } from "./components/GoalBar";

import { FooterBar } from "./components/FooterBar";
import { setUsageStats } from "./usage-stats";
import { updateStreamRate } from "./stream-rate";
import { estimateStreamTokens } from "./cache-stats";
import { Dialog } from "./components/Dialog";
import { QuestionDialog } from "./components/QuestionDialog";
// 终端视图懒加载：xterm.js 体积大且只在切到终端时才需要，拆出主包
const TerminalPanel = lazy(() => import("./components/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
import { ScmPanel } from "./components/SCMPanel";
import { PluginView } from "./components/PluginView";
import { PluginViewFallback } from "./components/PluginViewFallback";
import {
	createPluginHostApi,
	emitPluginHostLocale,
	emitPluginHostTheme,
	emitPluginHostView,
	emitPluginHostModel,
	installPluginHostApi,
	triggerPluginUiAction,
} from "./plugin-host";
import { buildUiSlots, withPluginViewItems, type UiDiagnostic, type UiSlotEntry } from "./ui-slots";
import { renderSlotToolbar } from "./slot-toolbar";
import { ContextMenu } from "./components/ContextMenu";
import { BannerContainer } from "./components/BannerContainer";
import { showBanner, dismissBanner, dismissBannersWhere } from "./banner-notice";
import { ensurePluginViewLoaded } from "./plugin-loader";
import { registerAttachmentSink, insertTextAtCursor, removeMentionFromComposer } from "./composer-bridge";
import { appendDraftAttachments } from "./composer-draft";
import { useComposerSessionReset } from "./use-composer-session";
import {
	syncPluginViews,
	subscribeLoadedPluginViews,
	subscribePluginLoadFailed,
	type LoadedPluginView,
} from "./plugin-loader";
import { setFenceSend, syncFenceRenderers, syncMessageWidgets } from "./plugin-fence";
import { findFileHandler, syncFileHandlers, type FileHandlerPlugin } from "./plugin-file-handlers";
import { PiSetupModal } from "./components/PiSetupModal";
import { ModelConfigModal } from "./components/ModelConfigModal";

import { SettingsModal } from "./components/SettingsModal";
import { BgTasksModal } from "./components/BgTasksModal";
import { ArchivedHistoryModal } from "./components/ArchivedHistoryModal";
import { RollbackDialog } from "./components/RollbackDialog";
import { openRollbackDialog } from "./rollback-state";
import { ToolApprovalDialog } from "./components/ToolApprovalDialog";
import { PlanBoard } from "./components/PlanBoard";
// 工具定义说明弹窗（工具卡右键 → 「显示工具详细信息」）：状态在 tool-info-state.ts 的模块级 store 里，
// 这里只挂一份渲染（触发点在消息流里的每张工具卡）。
import { ToolInfoDialog } from "./components/ToolInfoDialog";
import { GlobalSearchModal } from "./components/GlobalSearchModal";
import { PluginModal } from "./components/PluginModal";
import { TemplateProvider } from "./components/PromptTemplates";
import { FilePreview, type PreviewFile } from "./components/FilePreview";
import { PluginFilePreview } from "./components/PluginFilePreview";
import { useChat } from "./use-chat";
import { EMPTY_TOOLS } from "./live-output";
import { appUrl } from "./base-url";
import type { ClientMessage, CollabTaskSummary, CommandDef, PromptAttachment, UiMessage } from "./types";
import { normalizeCollabCwd } from "./collab-client";
import { useT, useI18n } from "./i18n";
import { QUICK_PHRASE_DEFAULTS } from "./quick-phrases";
import { FiAlertCircle, FiAlertTriangle, FiInfo, FiSidebar, FiX } from "react-icons/fi";
import type { Notice } from "./use-chat";
import { fileToProcessedImage, isRasterImage, type ProcessedImage } from "./image-paste";
import { randomUuid } from "./uuid";
import { recordModelUsage } from "./model-usage";
import { loadSoundSettings, playSound, saveSoundSettings, type SoundSettings } from "./sounds";
import { useWideChat } from "./chat-width-settings";
import { registerFilePreviewHost } from "./file-preview-bridge";
import { projectNameFromCwd, useProjectTitle } from "./title-settings";
import { notify } from "./notify";
import { useTheme } from "./theme";
import { useWallpaperEffect } from "./wallpaper";

export interface PendingAttachment {
	path: string;
	name: string;
	/** "page" = 已授权给 AI 的网页（page-picker 扩展）：path 是页面 origin，
	 *  name 是页面标题，不会被当工作区路径处理。
	 *  "conversation" = 引用的另一个对话：path 不用，引用走 conversationId
	 *  （运行中，含子代理）或 sessionPath（历史转录），AI 经 conversation_read 读取。
	 *  "reference"/"lines" = 工作区路径引用（文件内容不进 prompt）。
	 *  "inline" = 旧版「全文注入」的遗留值（服务端按 reference 处理）；粘贴图片 /
	 *  上传文件没有 mode（path 为空，模式对它们无意义）。 */
	mode?: "inline" | "reference" | "lines" | "page" | "conversation";
	/** mode "conversation" + 引用运行中对话的 id（如 "c3"）。 */
	conversationId?: string;
	/** mode "conversation" + 引用历史会话的转录文件 path。 */
	sessionPath?: string;
	/** Folder path link (always reference mode). */
	isDir?: boolean;
	/** 1-based inclusive line range (mode "lines" only). */
	lines?: { start: number; end: number };
	/** Raw pasted/dropped/uploaded image (no workspace path — `path` is ""). */
	imageData?: string;
	mimeType?: string;
	/** Raw uploaded file bytes (no workspace path — `path` is ""). */
	fileData?: string;
	size?: number;
	/** Stable dedupe/removal key for pasted images. */
	key?: string;
}

/** A single notice toast. Auto-dismisses after a level-dependent delay, but
 *  hovering PAUSES the timer (stays visible as long as the pointer is over it),
 *  resuming when the pointer leaves. Clicking the toast body does NOT hide it —
 *  only the × button dismisses (and the auto timer). */
function NoticeToast({ notice, onDismiss }: { notice: Notice; onDismiss: (id: number) => void }) {
	const t = useT();
	const { locale } = useI18n();
	const text = locale !== "zh" && notice.textEn ? notice.textEn : notice.text;
	const [paused, setPaused] = useState(false);
	useEffect(() => {
		if (paused) return;
		const t = setTimeout(() => onDismiss(notice.id), notice.level === "error" ? 12000 : 7000);
		return () => clearTimeout(t);
	}, [paused, notice.id, notice.level, onDismiss]);
	const Icon = notice.level === "error" ? FiAlertCircle : notice.level === "warning" ? FiAlertTriangle : FiInfo;
	return (
		<div
			className={`notice notice-${notice.level}${paused ? " paused" : ""}`}
			role="status"
			onMouseEnter={() => setPaused(true)}
			onMouseLeave={() => setPaused(false)}
		>
			<Icon className="notice-icon" />
			<span className="notice-text">{text}</span>
			<button type="button" className="notice-close" title={t("close")} onClick={() => onDismiss(notice.id)}>
				<FiX />
			</button>
		</div>
	);
}
/** Stable empty messages array — keeps the memoized ChatInput prop comparison
 *  cheap before the first snapshot arrives. */
const EMPTY_MESSAGES: UiMessage[] = [];

// ---- 可拖拽面板宽度（桌面端；≤768px 抽屉模式固定宽度不受影响）----
const PANEL_MIN = 180;
const PANEL_MAX = 520;
const PANEL_DEFAULT = { left: 252, right: 240 };
type PanelSide = "left" | "right";
const panelWidthKey = (side: PanelSide) => `ccui:${side}-panel-width`;
function readPanelWidth(side: PanelSide): number {
	const v = Number(localStorage.getItem(panelWidthKey(side)));
	return Number.isFinite(v) && v >= PANEL_MIN && v <= PANEL_MAX ? v : PANEL_DEFAULT[side];
}
const panelCollapsedKey = (side: PanelSide) => `ccui:${side}-panel-collapsed`;
/** 折叠状态：没存过时右栏（文件列表）缺省收起 —— 多数时候用不到，先给对话区让位；
 *  左栏缺省展开。用户点过折叠按钮后按存下来的值走。 */
function readPanelCollapsed(side: PanelSide): boolean {
	const saved = localStorage.getItem(panelCollapsedKey(side));
	if (saved === null) return side === "right";
	return saved === "1";
}

/** 面板与主区之间的拖拽分隔条：拖动改宽度，双击复位。 */
function ResizeHandle({ side, width, onResize }: { side: PanelSide; width: number; onResize: (w: number) => void }) {
	const t = useT();
	const onPointerDown = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			const startX = e.clientX;
			const startW = width;
			let last = startW;
			const move = (ev: PointerEvent) => {
				// 左侧手柄向右拖变宽，右侧相反
				const delta = side === "left" ? ev.clientX - startX : startX - ev.clientX;
				last = Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(startW + delta)));
				onResize(last);
			};
			const up = () => {
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				document.body.classList.remove("panel-resizing");
				localStorage.setItem(panelWidthKey(side), String(last));
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
			document.body.classList.add("panel-resizing");
		},
		[side, width, onResize],
	);
	return (
		<div
			className={`resize-handle resize-${side}`}
			title={t("dragToResize")}
			onPointerDown={onPointerDown}
			onDoubleClick={() => onResize(PANEL_DEFAULT[side])}
		/>
	);
}

/** 面板折叠后只在对应上角保留一个侧栏图标，点击恢复，不占整列。 */
function PanelRail({ side, onClick }: { side: PanelSide; onClick: () => void }) {
	const t = useT();
	return (
		<button
			type="button"
			className={`panel-rail panel-rail-${side}`}
			title={t("expandPanel")}
			aria-label={t("expandPanel")}
			onClick={onClick}
		>
			<FiSidebar />
		</button>
	);
}

/** 顶栏视图：内置三个 + 每个已装插件一个 `plugin:<id>`。 */
type ViewName = "chat" | "terminal" | "git" | `plugin:${string}`;

/**
 * 插件项目会话的目录授权（issue #146）：插件经 host.openSession 打开一个新目录的会话前，
 * 宿主必须先让用户点头；确认过的目录记在这里（localStorage，按浏览器），下次不再问。
 * 已在「最近项目」里的目录视为用户自己用过的，也不问。
 */
const PLUGIN_PATH_GRANTS_KEY = "ccui:plugin-path-grants";

function readPluginPathGrants(): string[] {
	try {
		const raw = localStorage.getItem(PLUGIN_PATH_GRANTS_KEY);
		const arr = raw ? (JSON.parse(raw) as unknown) : [];
		return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function addPluginPathGrant(path: string): void {
	try {
		const next = [...new Set([...readPluginPathGrants(), path])];
		localStorage.setItem(PLUGIN_PATH_GRANTS_KEY, JSON.stringify(next));
	} catch {
		/* 隐私模式等：授权只在本次会话内有效 */
	}
}

export function App() {
	const t = useT();
	const { locale } = useI18n();
	const { chat, send, dismissNotice, pushNotice, terminal, collabRequest } = useChat();
	// 快捷短语 seeding：首次看到空列表 → 按界面语言填一批内置常用短语，之后即为用户
	// 数据（增删改/恢复默认/关闭都在设置里）。「已 seed」标记存服务端全局
	// （settings.quickPhrasesSeeded，非浏览器 localStorage）——clientId 在
	// sessionStorage、每次新会话都是新 id，若按浏览器记 seed，重启后删掉的默认
	// 短语又会被填回默认；存服务端则跨会话/跨浏览器一致。
	const quickSeedRef = useRef(false);
	useEffect(() => {
		if (!chat.ready || !chat.settings) return;
		if (quickSeedRef.current || chat.settings.quickPhrasesSeeded) return;
		quickSeedRef.current = true;
		if (chat.settings.quickPhrases.length === 0) {
			send({
				type: "set_settings",
				quickPhrases: QUICK_PHRASE_DEFAULTS[locale] ?? QUICK_PHRASE_DEFAULTS.en,
				quickPhrasesSeeded: true,
			});
		}
	}, [chat.ready, chat.settings, send, locale]);
	// 浏览器标题：开关开启时显示当前项目（工作目录文件夹名），否则固定应用名。
	const cwd = chat.state?.cwd ?? "";
	// 输入框用量环的独立 store：只让圆环随统计数字更新，不穿过 ChatInput 的 memo。
	const usageStats = chat.state?.stats ?? null;
	useEffect(() => {
		setUsageStats(usageStats);
	}, [usageStats]);
	// 输入框里的生成速度（仅生成中显示）：App 喂样本，订阅只发生在速度标签/底栏。
	const streamingNow = chat.state?.isStreaming ?? false;
	const streamEst = chat.state?.streamingMessage ? estimateStreamTokens(chat.state.streamingMessage.content) : 0;
	useEffect(() => {
		updateStreamRate(streamingNow, streamEst);
	}, [streamingNow, streamEst]);
	const projectTitle = useProjectTitle();
	useEffect(() => {
		const name = projectTitle ? projectNameFromCwd(cwd) : "";
		document.title = name ? `${name} — ccui` : t("docTitle");
	}, [cwd, projectTitle, t]);
	const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
	// 宿主注入的待发附件（浏览器元素拾取扩展的截图 → window.__piWebUiHost.compose）：
	// 只追加不覆盖，判重口径与下面的 attach() 一致（见 composer-draft.ts）。
	useEffect(() => {
		registerAttachmentSink((items) => setAttachments((prev) => appendDraftAttachments(prev, items)));
		return () => registerAttachmentSink(null);
	}, []);
	const [previewFile, setPreviewFile] = useState<PreviewFile | null>(null);
	const [pluginFile, setPluginFile] = useState<{
		file: PreviewFile;
		plugin: FileHandlerPlugin;
		declaration: import("./plugin-file-handlers").FileHandlerDeclaration;
	} | null>(null);
	// 文件预览桥（present_files 卡片 → 预览弹窗）：弹窗的开关状态在本组件，
	// 而调用方在消息流最深处的工具卡片，中间隔好几层。同 composer-bridge 的做法，
	// 只走一个模块级 sink；ref 给 isOpen 用，避免 effect 依赖 previewFile 而反复重注册。
	const previewOpenRef = useRef(false);
	const pluginFileOpenRef = useRef<typeof pluginFile>(null);
	useEffect(() => {
		previewOpenRef.current = previewFile !== null;
		pluginFileOpenRef.current = pluginFile;
	}, [previewFile, pluginFile]);
	const openFile = useCallback((path: string, name: string, line?: number) => {
		const entry = findFileHandler(name);
		if (entry) {
			setPreviewFile(null);
			setPluginFile({ file: { path, name }, plugin: entry.plugin, declaration: entry.declaration });
			return;
		}
		setPluginFile(null);
		setPreviewFile({ path, name, line });
	}, []);
	useEffect(() => {
		registerFilePreviewHost({
			open: (f) => openFile(f.path, f.name, f.line),
			isOpen: () => previewOpenRef.current || pluginFileOpenRef.current !== null,
		});
		return () => registerFilePreviewHost(null);
	}, [openFile]);
	/** Full-window file drag in progress (issue #19) — shows the app-wide
	 *  drop overlay; drop anywhere attaches, the input bar keeps priority via
	 *  its own stopPropagation handlers. */
	const [appDragOver, setAppDragOver] = useState(false);
	// 嵌套落点（输入条 / 消息编辑器）的 onDrop 会 stopPropagation（保优先级），
	// 父级 onDrop 就收不到 → 全屏遮罩会一直挂着。在 window 捕获阶段兜底复位：
	// 捕获先于任何子 handler 执行，只清提示、不碰落点处理。
	useEffect(() => {
		const clear = () => setAppDragOver(false);
		window.addEventListener("drop", clear, true);
		return () => window.removeEventListener("drop", clear, true);
	}, []);
	const [viewChosen, setView] = useState<ViewName>("chat");
	// 会话工作区中的单例页面：设置、插件清单或某个 main.panel 插件（如记忆）。
	const [workspacePage, setWorkspacePage] = useState<WorkspacePageId | null>(null);
	const settingsOpen = workspacePage === "settings";
	const pluginsOpen = workspacePage === "plugins";
	const mainPanelId = mainPanelPluginId(workspacePage);
	/** 新建任务先停留在前端草稿；首条消息由服务端按选中项目原子创建。 */
	const [newTaskOpen, setNewTaskOpen] = useState(false);
	const [newTaskCwd, setNewTaskCwd] = useState(cwd);
	// Active member's current collaboration task detail (instruction text shown
	// as a temporary dispatch card until the formal user message lands).
	const [collabTaskDetail, setCollabTaskDetail] = useState<{
		taskId: string;
		loading?: boolean;
		instruction?: string;
		title?: string;
		error?: string;
	} | null>(null);
	const activeSessionId = chat.state?.sessionId ?? "";
	const activeCollabTask = useMemo<CollabTaskSummary | undefined>(() => {
		if (!activeSessionId || !cwd) return undefined;
		const st = chat.collab[normalizeCollabCwd(cwd)];
		if (!st) return undefined;
		const link = st.links.find((l) => l.childSessionId === activeSessionId);
		if (!link) return undefined;
		return st.tasks.filter((x) => x.linkId === link.linkId).sort((a, b) => b.createdAt - a.createdAt)[0];
	}, [activeSessionId, cwd, chat.collab]);
	const activeCollabTaskId = activeCollabTask?.taskId ?? "";
	useEffect(() => {
		if (!activeCollabTaskId || !cwd) {
			setCollabTaskDetail(null);
			return;
		}
		let cancelled = false;
		setCollabTaskDetail((prev) =>
			prev?.taskId === activeCollabTaskId ? prev : { taskId: activeCollabTaskId, loading: true },
		);
		void collabRequest({ kind: "task", taskId: activeCollabTaskId, projectCwd: cwd }).then((ack) => {
			if (cancelled) return;
			if (!ack.ok) {
				setCollabTaskDetail({
					taskId: activeCollabTaskId,
					error: ack.error || ack.errorCode || "",
				});
				return;
			}
			setCollabTaskDetail({
				taskId: activeCollabTaskId,
				instruction: ack.result?.instruction,
				title: ack.result?.title,
			});
		});
		return () => {
			cancelled = true;
		};
	}, [activeCollabTaskId, cwd, collabRequest, activeSessionId]);
	const collabTaskOverlay = useMemo(() => {
		if (!activeCollabTask) return null;
		const detail = collabTaskDetail?.taskId === activeCollabTask.taskId ? collabTaskDetail : undefined;
		return {
			taskId: activeCollabTask.taskId,
			title: activeCollabTask.title,
			status: activeCollabTask.status,
			...(activeCollabTask.pending ? { pending: activeCollabTask.pending } : {}),
			createdAt: activeCollabTask.createdAt,
			...(activeCollabTask.startedAt !== undefined ? { startedAt: activeCollabTask.startedAt } : {}),
			...(activeCollabTask.endedAt !== undefined ? { endedAt: activeCollabTask.endedAt } : {}),
			...(activeCollabTask.inputEntryId ? { inputEntryId: activeCollabTask.inputEntryId } : {}),
			...(activeCollabTask.errorCode ? { errorCode: activeCollabTask.errorCode } : {}),
			...(activeCollabTask.errorMessage ? { errorMessage: activeCollabTask.errorMessage } : {}),
			instruction: detail?.instruction,
			loading: !detail || detail.loading === true,
			...(detail?.error ? { detailError: detail.error } : {}),
		};
	}, [activeCollabTask, collabTaskDetail]);
	const openNewTask = useCallback(() => {
		setNewTaskCwd(cwd);
		setNewTaskOpen(true);
		setWorkspacePage(null);
		setView("chat");
	}, [cwd]);
	/* PI_WEB_TABS: a tab this instance does not offer cannot be shown, even if
	   something else asks for it — a plugin firing ccui:plugin-run-command,
	   or a panel's "open this in a terminal" button. The server refuses those
	   messages anyway, so the pane would sit there empty. No list means every
	   tab, which is the default. */
	const tabOn = (tab: string) => !chat.tabs || tab === "chat" || chat.tabs.includes(tab);
	const viewTab = viewChosen.startsWith("plugin:") ? "plugins" : viewChosen;
	const view: ViewName = tabOn(viewTab) ? viewChosen : "chat";
	// 已安装且未在设置面板禁用的插件（决定 tab 与视图加载）。
	const enabledPlugins = useMemo(
		() => chat.plugins.filter((p) => !chat.settings?.disabledPlugins?.includes(p.id)),
		[chat.plugins, chat.settings?.disabledPlugins],
	);
	// 插件贡献的顶栏条目（issue #146）：插件只声明，宿主渲染/排序；既有用户布局偏好继续生效。
	// 宿主 UI 扩展点全量计算（issue #146 完整版）：内置条目 + 插件贡献 + 插件 arrange
	// + 用户偏好（最高优先级）→ 每个 slot 的最终条目。渲染层只负责摆位置。
	const uiSlots = useMemo(() => {
		// 合并诊断（P0-1：失败不许静默）：未知 slot / 未知 kind / arrange 目标不存在 /
		// 插件被禁用或激活失败 → 带归因的 diagnostics，这里 console.warn 一条，
		// 这里通过 console.warn 暴露给开发者。
		const diagnostics: UiDiagnostic[] = [];
		const slots = buildUiSlots(withPluginViewItems(chat.plugins), {
			locale,
			// Translate 的 key 是字面量联合类型，ui-slots 收的是 (key: string) => string
			t: (key: string) => t(key as Parameters<typeof t>[0]),
			disabledPlugins: chat.settings?.disabledPlugins ?? [],
			layout: chat.settings?.uiLayout,
			diagnostics,
		});
		for (const d of diagnostics) console.warn(`[ui-slot] ${d.pluginId ? `[${d.pluginId}] ` : ""}${d.message}`);
		return slots;
	}, [chat.plugins, chat.settings?.disabledPlugins, chat.settings?.uiLayout, locale, t]);
	// 顶栏：只画非 hidden 的 topbar.primary（「⋯」溢出菜单已删，顶栏改横向滚动）。
	const uiPrimary = useMemo(() => uiSlots["topbar.primary"].filter((e) => !e.hidden), [uiSlots]);
	// 面板槽位（收尾接线）：非 hidden 条目直传面板，空数组时面板返回 null，DOM 与旧版一致。
	const uiLeftSessions = useMemo(() => uiSlots["leftpanel.sessions"].filter((e) => !e.hidden), [uiSlots]);
	/* 左栏导航 = `leftpanel.nav`（纯导航条目）+ `main.panel`（点了在对话区开面板的条目，
	   例如「记忆」）。两者都由左栏画，区别只在点击后发生什么（见 onUiAction）。 */
	const uiLeftNav = useMemo(
		() => [...uiSlots["leftpanel.nav"], ...uiSlots["main.panel"]].filter((e) => !e.hidden),
		[uiSlots],
	);
	/* 插件被停用/卸载时面板要自动收起：否则对话区会一直藏着、只剩一块空白。 */
	const mainPanel = mainPanelId && enabledPlugins.some((p) => p.id === mainPanelId) ? mainPanelId : null;
	const workspaceTab = settingsOpen
		? { id: "settings", title: t("settingsTitle"), kind: "settings" as const }
		: pluginsOpen
			? { id: "plugins", title: t("pluginEntry"), kind: "plugin" as const }
			: mainPanel
				? (() => {
						const info = enabledPlugins.find((p) => p.id === mainPanel);
						return {
							id: `main:${mainPanel}`,
							title: info?.name ?? mainPanel,
							kind: "plugin" as const,
							icon: info?.icon,
							iconSvg: info?.iconSvg,
						};
					})()
				: null;
	const uiTerminalToolbar = useMemo(() => uiSlots["terminal.toolbar"].filter((e) => !e.hidden), [uiSlots]);
	const uiScmToolbar = useMemo(() => uiSlots["scm.toolbar"].filter((e) => !e.hidden), [uiSlots]);
	const uiGoalbarActions = useMemo(() => uiSlots["goalbar.actions"].filter((e) => !e.hidden), [uiSlots]);
	// P0 幽灵槽位接线：纯插件新增位，无条目时各渲染层返回 null，DOM 与旧版一致。
	const uiChatHeader = useMemo(() => uiSlots["chat.header"].filter((e) => !e.hidden), [uiSlots]);
	const uiChatEmpty = useMemo(() => uiSlots["chat.empty"].filter((e) => !e.hidden), [uiSlots]);
	const uiFilePreviewToolbar = useMemo(() => uiSlots["file.preview.toolbar"].filter((e) => !e.hidden), [uiSlots]);
	const uiNoticeActions = useMemo(() => uiSlots["notice.actions"].filter((e) => !e.hidden), [uiSlots]);
	/** 点一个插件顶栏条目：缺省 action（或 "view"）由宿主切成插件视图；其余交给插件
	 *  （按需加载它的客户端 bundle；没人接管就提示一句，不让按钮看起来"点了没用"）。
	 *  kind="select" 的渲染层把选中的 value 经第二个参数传进来，转给插件 handler。 */
	const onUiAction = useCallback(
		(
			item: UiSlotEntry,
			value?: string,
			target?: { id: string; kind?: string; label?: string; conversationId?: string },
		) => {
			if (item.id === "host:msg-fork") {
				if (target?.id) {
					send({ type: "fork_session", messageId: target.id, position: "before" });
				}
				return;
			}
			if (item.id === "host:msg-rollback") {
				if (target?.id) {
					openRollbackDialog({ messageId: target.id });
				}
				return;
			}
			const action = (item.action ?? "").trim();
			// slot main.panel：只换对话区（左右栏不动）。再点一次同一个按钮 = 收起。
			if (item.slot === "main.panel" && item.source.startsWith("plugin:")) {
				const pid = item.source.slice(7);
				setWorkspacePage((cur) => (cur === `main:${pid}` ? null : `main:${pid}`));
				// 面板画在对话区：停在终端/Git/插件视图时点它必须切回对话，否则看不见任何反馈。
				setView("chat");
				return;
			}
			// kind="view"（或缺省 action）：宿主自己切视图。
			if (item.kind === "view" || ((!action || action === "view") && item.source !== "host")) {
				const next = (item.view ??
					`plugin:${item.source.startsWith("plugin:") ? item.source.slice(7) : ""}`) as ViewName;
				if (next === "chat") setWorkspacePage(null);
				setView(next);
				return;
			}
			if (!action) return;
			const pluginId = item.source.startsWith("plugin:") ? item.source.slice(7) : "";
			void triggerPluginUiAction(pluginId, action, item.id, {
				...(value !== undefined ? { value } : {}),
				...(target !== undefined ? { target } : {}),
				loadBundle: async (pid) => {
					const info = chatRefForPlugins.current.plugins.find((x) => x.id === pid);
					if (!info) return false;
					return ensurePluginViewLoaded(info, chatRefForPlugins.current.pluginsEpoch);
				},
			}).then((handled) => {
				if (!handled) pushNotice("info", t("pluginUiNoHandler"));
			});
		},
		[t, pushNotice],
	);
	// 已加载的插件视图（bundle 动态 import 完成后出现）。
	const [pluginViews, setPluginViews] = useState<LoadedPluginView[]>([]);
	useEffect(() => subscribeLoadedPluginViews(setPluginViews), []);
	// issue #225：加载失败的插件视图 id —— 当前视图是没加载出来的插件时给明确占位，不再静默空白。
	const [failedPluginViews, setFailedPluginViews] = useState<string[]>([]);
	useEffect(() => subscribePluginLoadFailed(setFailedPluginViews), []);
	/** 插件弹窗（modal.dialog 槽位）：打开中的条目全局 id，同一时刻只开一个。
	 *  条目被隐藏/卸载后 openModalEntry 即 undefined，弹窗自动消失。 */
	const [openModalId, setOpenModalId] = useState<string | null>(null);
	/** 当前打开的弹窗条目：id 对不上 / 被隐藏后即 undefined，弹窗自动消失。 */
	const openModalEntry = openModalId
		? uiSlots["modal.dialog"].find((e) => e.id === openModalId && !e.hidden)
		: undefined;
	/** 弹窗条目归属的插件 id（view 显式指定优先，否则取贡献方）。 */
	const openModalPluginId = useMemo(() => {
		if (!openModalEntry || openModalEntry.kind !== "view") return "";
		const view = openModalEntry.view ?? "";
		if (view.startsWith("plugin:")) return view.slice("plugin:".length);
		if (openModalEntry.source.startsWith("plugin:")) return openModalEntry.source.slice("plugin:".length);
		return "";
	}, [openModalEntry]);
	// 弹窗里的 kind="view"：复用顶栏动作的按需加载（bundle 没进来先拉，好了重渲染即挂上）。
	useEffect(() => {
		if (!openModalEntry || !openModalPluginId) return;
		if (pluginViews.some((v) => v.info.id === openModalPluginId)) return;
		const info = chatRefForPlugins.current.plugins.find((x) => x.id === openModalPluginId);
		if (!info) return;
		void ensurePluginViewLoaded(info, chatRefForPlugins.current.pluginsEpoch);
	}, [openModalEntry, openModalPluginId, pluginViews, chat.pluginsEpoch]);
	// 目录清单/禁用集合/epoch 变化 → 同步注册表：新增的拉取、消失的清理
	// （React 卸载对应 PluginView 时调用插件的 cleanup）、服务端 reload 后重拉。
	// fenced-code 渲染插件：注入底层 send + 同步「语言→插件」注册表（renderer
	// 插件是命中了才懒加载，见 plugin-fence.ts / PluginFenceBlock.tsx）。
	useEffect(() => {
		setFenceSend(send);
		syncFenceRenderers(enabledPlugins, chat.pluginsEpoch);
		syncMessageWidgets(enabledPlugins, chat.pluginsEpoch);
		syncFileHandlers(enabledPlugins, chat.pluginsEpoch);
		void syncPluginViews(enabledPlugins, chat.pluginsEpoch);
	}, [enabledPlugins, chat.pluginsEpoch, send]);
	// 插件宿主动作桥（window.__piWebUiHost）：插件 client bundle 拿不到 React 实例，
	// 需要「切视图 / 新建对话 + 自动发一段话」这类动作时走它（见 plugin-host.ts）。
	// deps 读的是 ref（挂载时装一次，不能把每次渲染的闭包困在里面）。
	const chatRefForPlugins = useRef(chat);
	chatRefForPlugins.current = chat;
	const setViewRefForPlugins = useRef(setView);
	setViewRefForPlugins.current = setView;
	// modal.dialog 的 openModal 校验要读最新合并结果（bridge deps 只装一次，走 ref）。
	const uiSlotsRef = useRef(uiSlots);
	uiSlotsRef.current = uiSlots;
	useEffect(() => {
		installPluginHostApi(
			createPluginHostApi({
				send,
				isReady: () => Boolean(chatRefForPlugins.current.state),
				setView: (v) => {
					if (v === "chat") setWorkspacePage(null);
					setViewRefForPlugins.current(v as ViewName);
				},
				getCwd: () => chatRefForPlugins.current.state?.cwd ?? "",
				getWorkspaceRoots: () => chatRefForPlugins.current.state?.workspaceRoots ?? [],
				// host.sessions.list：只报「本会话现在能打开的东西」——运行中的对话 + 当前项目的历史会话。
				// 历史会话的 cwd 就是当前 cwd（服务端的 session 列表是按 cwd 扫的，见 sessions 快照）。
				listSessions: () => {
					const c = chatRefForPlugins.current;
					const cwd = c.state?.cwd ?? "";
					return [
						...c.conversations.map((x) => ({
							id: x.id,
							title: x.title,
							cwd: x.cwd || cwd,
							kind: "running" as const,
							isStreaming: x.isStreaming,
						})),
						...(c.projectSessions[normalizeCollabCwd(cwd)] ?? []).map((s) => ({
							id: s.path,
							title: s.name || s.firstMessage || s.path,
							cwd,
							kind: "history" as const,
						})),
					];
				},
				getConversationId: () => chatRefForPlugins.current.state?.conversationId ?? null,
				isConversationBlank: () => (chatRefForPlugins.current.state?.messages.length ?? 0) === 0,
				// issue #188：浏览器插件的模型目录 + 当前模型（startChat/openSession 的 model 选项用）。
				listModels: () =>
					chatRefForPlugins.current.models.map((m) => ({
						id: m.id,
						provider: m.provider,
						name: m.name,
						vision: m.vision,
						reasoning: m.reasoning,
					})),
				getCurrentModelId: () => {
					const m = chatRefForPlugins.current.state?.model;
					return m ? `${m.provider}/${m.id}` : null;
				},
				// #146：目录授权（最近项目 = 用户已知；其余弹一次确认）+ 顶栏动作按需加载
				listProjects: () => chatRefForPlugins.current.projects.map((p) => p.path),
				grantedPaths: readPluginPathGrants,
				grantPath: addPluginPathGrant,
				confirm: (opts) => new Promise<boolean>((resolve) => setPluginPathConfirm({ path: opts.path, resolve })),
				// 宿主 API v10 弹窗（modal.dialog 槽位）：条目必须存在且未被隐藏，否则拒绝。
				openModal: (id) => {
					const target = String(id ?? "").trim();
					if (!target) return false;
					const entry = uiSlotsRef.current["modal.dialog"].find((e) => e.id === target);
					if (!entry || entry.hidden) return false;
					setOpenModalId(target);
					return true;
				},
				closeModal: () => setOpenModalId(null),
				// 宿主 API v8 对话框（本地插件对话框态撑起；已有未决直接回绝，不排队）。
				dialogConfirm: (opts) =>
					new Promise<boolean>((resolve) => {
						if (pluginDialogRef.current) {
							resolve(false);
							return;
						}
						const d = { kind: "confirm" as const, title: opts.title, resolve: resolve as (v: any) => void };
						pluginDialogRef.current = d;
						setPluginDialog(d);
					}),
				select: (opts) =>
					new Promise<{ ok: boolean; selected?: string[]; error?: string }>((resolve) => {
						if (pluginDialogRef.current) {
							resolve({ ok: false, error: "busy" });
							return;
						}
						const d = {
							kind: "select" as const,
							title: opts.title,
							options: opts.options,
							...(opts.multi ? { multi: true as const } : {}),
							resolve: resolve as (v: any) => void,
						};
						pluginDialogRef.current = d;
						setPluginDialogSel([]);
						setPluginDialog(d);
					}),
				input: (opts) =>
					new Promise<{ ok: boolean; value?: string; error?: string }>((resolve) => {
						if (pluginDialogRef.current) {
							resolve({ ok: false, error: "busy" });
							return;
						}
						const d = {
							kind: "input" as const,
							title: opts.title,
							...(typeof opts.placeholder === "string" ? { placeholder: opts.placeholder } : {}),
							...(typeof opts.initial === "string" ? { initial: opts.initial } : {}),
							resolve: resolve as (v: any) => void,
						};
						pluginDialogRef.current = d;
						setPluginDialogInput(opts.initial ?? "");
						setPluginDialog(d);
					}),
				// 宿主 API v8 动作通知（notice 区里多一行按钮；抛错一律 resolve null，不阻塞）。
				notifyAction: (opts) =>
					new Promise<string | null>((resolve) => {
						try {
							const prev = pluginNotifyRef.current;
							pluginNotifyRef.current = null;
							setPluginNotify(null);
							try {
								prev?.resolve(null);
							} catch {
								/* 忽略 */
							}
							const row = { text: opts.text, actions: opts.actions, resolve };
							pluginNotifyRef.current = row;
							setPluginNotify(row);
						} catch {
							resolve(null);
						}
					}),
				loadPluginBundle: (pluginId) => {
					const info = chatRefForPlugins.current.plugins.find((x) => x.id === pluginId);
					if (!info) return Promise.resolve(false);
					return ensurePluginViewLoaded(info, chatRefForPlugins.current.pluginsEpoch);
				},
			}),
		);
		return () => installPluginHostApi(null);
	}, [send]);
	// 左右面板可拖拽宽度（桌面端）：localStorage 持久化，双击手柄复位。
	const [leftWidth, setLeftWidth] = useState(() => readPanelWidth("left"));
	const [rightWidth, setRightWidth] = useState(() => readPanelWidth("right"));
	const resizeLeft = useCallback((w: number) => setLeftWidth(w), []);
	const resizeRight = useCallback((w: number) => setRightWidth(w), []);
	// 左右面板折叠状态（桌面端）：localStorage 持久化，点击面板内收起按钮折叠，
	// 靠边缘的展开条恢复；移动端抽屉不受影响（始终由顶栏按钮开关）。
	const [leftCollapsed, setLeftCollapsed] = useState(() => readPanelCollapsed("left"));
	const [rightCollapsed, setRightCollapsed] = useState(() => readPanelCollapsed("right"));
	const toggleLeft = useCallback(() => {
		setLeftCollapsed((v) => {
			localStorage.setItem(panelCollapsedKey("left"), v ? "0" : "1");
			return !v;
		});
	}, []);
	const toggleRight = useCallback(() => {
		setRightCollapsed((v) => {
			localStorage.setItem(panelCollapsedKey("right"), v ? "0" : "1");
			return !v;
		});
	}, []);
	// Setup modal: one-time prompt when the pi agent config is missing.
	const [setupDismissed, setSetupDismissed] = useState(false);
	// Custom model config panel (model dropdown → 管理模型).
	const [manageModelsOpen, setManageModelsOpen] = useState(false);
	// Settings is hosted by workspacePage and rendered as a workspace tab.
	const [settingsInitialSection, setSettingsInitialSection] = useState<"tools" | undefined>();
	// 插件请求目录授权时的确认（host.openSession，issue #146）——非模态 inline 面板。
	const [pluginPathConfirm, setPluginPathConfirm] = useState<{ path: string; resolve: (ok: boolean) => void } | null>(
		null,
	);
	// 插件宿主对话框（host.dialogs.*，API v8）：同一时刻只允许一个，
	// 已有未决时新请求直接回绝（confirm 回 false，select/input 回 {ok:false,error:"busy"}）。
	const [pluginDialog, setPluginDialog] = useState<{
		kind: "select" | "confirm" | "input";
		title: string;
		options?: { label: string; description?: string }[];
		multi?: boolean;
		placeholder?: string;
		initial?: string;
		resolve: (v: any) => void;
	} | null>(null);
	const pluginDialogRef = useRef<typeof pluginDialog>(null);
	const [pluginDialogSel, setPluginDialogSel] = useState<number[]>([]);
	const [pluginDialogInput, setPluginDialogInput] = useState("");
	// 插件动作通知（host.notifyAction，API v8）：notice 区追加一行动作按钮，
	// 点谁 resolve 谁的 id，8s 超时 resolve null；新通知挤掉旧未决（旧的 resolve null）。
	const [pluginNotify, setPluginNotify] = useState<{
		text: string;
		actions: { id: string; label: string }[];
		resolve: (v: string | null) => void;
	} | null>(null);
	const pluginNotifyRef = useRef<typeof pluginNotify>(null);
	// 服务端驱动的目录授权请求（host.fs.requestAccess / host.project）已在本地答过的 id：
	// 答完就地隐藏，服务端那边由它自己的 pending 表收尾（不需要额外回包）。
	const [answeredPathRequests, setAnsweredPathRequests] = useState<Set<string>>(() => new Set());
	const answerPathRequest = (id: string, ok: boolean) => {
		send({ type: "plugin_path_response", id, ok });
		setAnsweredPathRequests((prev) => new Set(prev).add(id));
	};
	const pendingPathRequest = chat.pathRequests.find((r) => !answeredPathRequests.has(r.id)) ?? null;
	// 服务端驱动的能力授权请求（host.requestPermission）：同目录授权的问答口径，
	// 多一个“记住”档（remember=true 落盘，否则只记内存本次有效）。
	const [answeredPermRequests, setAnsweredPermRequests] = useState<Set<string>>(() => new Set());
	const answerPermRequest = (id: string, ok: boolean, remember = false) => {
		send({ type: "plugin_permission_response", id, ok, ...(remember ? { remember: true } : {}) });
		setAnsweredPermRequests((prev) => new Set(prev).add(id));
	};
	const pendingPermRequest = chat.permRequests.find((r) => !answeredPermRequests.has(r.id)) ?? null;
	// Wide chat column (client-local, default off).
	const wide = useWideChat();
	// Background-task panel (AI-started servers — stop individually or all).
	const [bgTasksOpen, setBgTasksOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [historyLoading, setHistoryLoading] = useState(false);
	const archivedSessionsRef = useRef(chat.archivedSessions);
	const openHistory = useCallback(() => {
		setHistoryLoading(true);
		setHistoryOpen(true);
		send({ type: "list_archived_sessions" });
	}, [send]);
	const closeHistory = useCallback(() => {
		setHistoryLoading(false);
		setHistoryOpen(false);
	}, []);
	useEffect(() => {
		if (historyOpen && historyLoading && chat.archivedSessions !== archivedSessionsRef.current) {
			setHistoryLoading(false);
		}
		archivedSessionsRef.current = chat.archivedSessions;
	}, [chat.archivedSessions, historyOpen, historyLoading]);
	useEffect(() => {
		if (!historyOpen || !historyLoading) return;
		const timer = window.setTimeout(() => setHistoryLoading(false), 3000);
		return () => window.clearTimeout(timer);
	}, [historyOpen, historyLoading]);
	const openSettings = useCallback(() => {
		setSettingsInitialSection(undefined);
		setView("chat");
		setWorkspacePage("settings");
	}, []);
	const openPlugins = useCallback(() => setWorkspacePage("plugins"), []);
	const openSearch = useCallback(() => setGlobalSearchOpen(true), []);
	const returnToChat = useCallback(() => {
		setWorkspacePage(null);
		setNewTaskOpen(false);
	}, []);
	// Global search panel (sessions / projects / workspace files).
	const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
	/** 全局搜索「会话」结果点击后的跳转目标：切到该会话并定位到命中消息。
	 *  由 MessageList 消费（消息载入即跳转+高亮），跳完后置空。 */
	const [searchJump, setSearchJump] = useState<{
		path: string;
		role: string;
		timestamp: number;
	} | null>(null);
	// 兜底：跳转请求应在下次快照载入时即被 MessageList 消费；超过 15s 未消费
	//（用户中途切走会话等）则清空，避免陈旧目标挂起、日后误触发。
	useEffect(() => {
		if (!searchJump) return;
		const t = setTimeout(() => setSearchJump(null), 15_000);
		return () => clearTimeout(t);
	}, [searchJump]);

	// 插件视图桥：插件无 chat 上下文，通过窗口事件请求在可见终端执行命令
	// （与 SCM 面板同款：已有同名 tab 原地重跑，否则新建并自动切到终端视图）。
	useEffect(() => {
		const onPluginRunCommand = (e: Event) => {
			const detail = (e as CustomEvent<{ title?: string; command?: string }>).detail;
			const title = detail?.title || t("pluginCommandFallback");
			const command = detail?.command;
			if (!command || !chat.ready) return;
			const def: CommandDef = { name: title, command, cwd: "${pwd}" };
			const existing = chat.terminals.find((tm) => tm.title === title);
			if (existing) {
				terminal.restart(existing.id);
				send({
					type: "run_command",
					terminalId: existing.id,
					conversationId: existing.conversationId,
					command: def,
					cols: 80,
					rows: 24,
				});
			} else {
				const id = randomUuid();
				terminal.create({
					id,
					conversationId: chat.activeConversationId || chat.state?.conversationId || "",
					title,
					cwd: chat.state?.cwd ?? "",
					cols: 80,
					rows: 24,
					running: true,
					exitCode: null,
					command: def,
				});
			}
			setWorkspacePage(null);
			setView("terminal");
		};
		window.addEventListener("ccui:plugin-run-command", onPluginRunCommand);
		// 派单卡片的「查看子代理」按钮：切到对应的子代理对话（与左栏点击同效果）。
		const onSwitchConversation = (e: Event) => {
			const id = (e as CustomEvent<string>).detail;
			if (typeof id === "string" && id) {
				setWorkspacePage(null);
				send({ type: "switch_conversation", id });
			}
		};
		window.addEventListener("ccui:switch-conversation", onSwitchConversation);
		return () => {
			window.removeEventListener("ccui:plugin-run-command", onPluginRunCommand);
			window.removeEventListener("ccui:switch-conversation", onSwitchConversation);
		};
	}, [chat, terminal, send]);

	// Ctrl+K / Cmd+K opens global search (also reachable via the topbar button).
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "k") return;
			e.preventDefault();
			setGlobalSearchOpen((v) => !v);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	// -- sound notifications --------------------------------------------------
	const [sound, setSound] = useState<SoundSettings>(loadSoundSettings);
	// -- theme (whole stylesheet swap) ---------------------------------------
	const { themes, theme, switchTheme, reloadThemes } = useTheme();
	// -- chat wallpaper (message-list background image, issue #100) -------------
	useWallpaperEffect();
	// 插件宿主桥 v8：主题/语言/视图变化通知插件（各是独立 effect，按值触发；
	// 无订阅者时零开销，单个监听抛错不影响其余——见 plugin-host.ts 的 emit*）。
	useEffect(() => {
		try {
			if (typeof emitPluginHostTheme === "function") emitPluginHostTheme(theme ?? "");
		} catch {
			/* 插件监听抛错不影响宿主 */
		}
	}, [theme]);
	useEffect(() => {
		try {
			if (typeof emitPluginHostLocale === "function") emitPluginHostLocale(locale);
		} catch {
			/* 插件监听抛错不影响宿主 */
		}
	}, [locale]);
	useEffect(() => {
		try {
			if (typeof emitPluginHostView === "function") emitPluginHostView(view);
		} catch {
			/* 插件监听抛错不影响宿主 */
		}
	}, [view]);
	useEffect(() => {
		try {
			const m = chat.state?.model;
			const mid = m ? `${m.provider}/${m.id}` : null;
			if (typeof emitPluginHostModel === "function") emitPluginHostModel(mid);
		} catch {
			/* 插件监听抛错不影响宿主 */
		}
	}, [chat.state?.model?.provider, chat.state?.model?.id]);
	// 插件对话框 Esc 取消（按 kind 回取消值，绝不悬挂未决 promise）。
	useEffect(() => {
		if (!pluginDialog) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			const cur = pluginDialogRef.current;
			pluginDialogRef.current = null;
			setPluginDialog(null);
			try {
				if (!cur) return;
				if (cur.kind === "confirm") cur.resolve(false);
				else cur.resolve({ ok: false });
			} catch {
				/* 忽略 */
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [pluginDialog]);
	// 动作通知 8s 超时：无人点就 resolve null 并撤下（绝不阻塞插件）。
	useEffect(() => {
		if (!pluginNotify) return;
		const timer = setTimeout(() => {
			const cur = pluginNotifyRef.current;
			pluginNotifyRef.current = null;
			setPluginNotify(null);
			try {
				cur?.resolve(null);
			} catch {
				/* 忽略 */
			}
		}, 8000);
		return () => clearTimeout(timer);
	}, [pluginNotify]);
	const prevStreaming = useRef<boolean | null>(null);
	const prevDialogId = useRef<number | null>(null);
	const prevQuestionId = useRef<string | null>(null);
	const prevRemoteQuestionId = useRef<string | null>(null);
	const prevQuestionConvs = useRef<Set<string>>(new Set());
	const lastErrorNotice = useRef(0);
	// Remembers a terminal-view click made before the WebSocket is ready.
	const terminalOpenRequested = useRef(false);
	// Previous terminal list — drives the uninstall-finished watcher below.
	const prevTerminalsRef = useRef(chat.terminals);

	useEffect(() => {
		saveSoundSettings(sound);
	}, [sound]);

	// Maintenance watcher: when a `pi remove …` / `ccui install|uninstall …`
	// command tab transitions running → exited, re-discover extensions/skills
	// (extensions_reload) or re-scan the UI-plugin dir (plugins_reload).
	useEffect(() => {
		const prev = prevTerminalsRef.current;
		prevTerminalsRef.current = chat.terminals;
		for (const tm of chat.terminals) {
			const cmd = tm.command?.command ?? "";
			const before = prev.find((p) => p.id === tm.id);
			if (!before?.running || tm.running) continue;
			if (cmd.startsWith("pi remove ")) {
				send({ type: "extensions_reload" });
			} else if (cmd.startsWith("ccui install ") || cmd.startsWith("ccui uninstall ")) {
				send({ type: "plugins_reload" });
			}
		}
	}, [chat.terminals, send]);

	// Run start / end cues (streaming edge transitions).
	useEffect(() => {
		const streaming = chat.state?.isStreaming ?? false;
		const prev = prevStreaming.current;
		prevStreaming.current = streaming;
		if (prev === null) return; // first observation — don't cue
		if (!prev && streaming) playSound("start", sound);
		else if (prev && !streaming) {
			playSound("done", sound);
			// OS/PWA notification for when the user stepped away (not focused).
			void notify(t("notifyDoneTitle"), t("notifyDoneBody"));
		}
	}, [chat.state?.isStreaming, sound]);

	// Questionnaire cue — each new dialog id + each new DSH question id.
	// dialog = 扩展 select/confirm/input；question = ask_user_question 问卷。
	// 之前只监听了 dialog，问卷出来没有提示音（issue：当前问卷出来没有问卷的提示音）。
	useEffect(() => {
		const id = chat.dialog?.id ?? null;
		if (id !== null && id !== prevDialogId.current) {
			playSound("question", sound);
			void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"));
		}
		prevDialogId.current = id;
	}, [chat.dialog, sound]);

	useEffect(() => {
		const qid = chat.question?.id ?? null;
		const rid = chat.remoteQuestion ? `${chat.remoteQuestion.owner}:${chat.remoteQuestion.id}` : null;
		if (qid !== null && qid !== prevQuestionId.current) {
			playSound("question", sound);
			void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"));
		}
		if (rid !== null && rid !== prevRemoteQuestionId.current) {
			// 跨页问卷到了本页：同样响铃 + 通知（这正是手机端要的提醒）。
			playSound("question", sound);
			void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"));
		}
		prevQuestionId.current = qid;
		prevRemoteQuestionId.current = rid;

		// 后台会话的问卷：弹窗不跨会话打扰，但提示音与系统通知照旧（避免只剩静默角标）。
		const qConvs = new Set(chat.conversations.filter((c) => c.hasQuestion).map((c) => c.id));
		const newBgQuestion = [...qConvs].some((id) => !prevQuestionConvs.current.has(id));
		if (newBgQuestion && qid === null) {
			playSound("question", sound);
			void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"));
		}
		prevQuestionConvs.current = qConvs;
	}, [chat.question, chat.remoteQuestion, chat.conversations, sound]);

	// Error cue — new error notices only.
	useEffect(() => {
		const err = [...chat.notices].reverse().find((n) => n.level === "error");
		if (err && err.id !== lastErrorNotice.current) {
			lastErrorNotice.current = err.id;
			playSound("error", sound);
			void notify(t("notifyErrorTitle"), t("notifyErrorBody"));
		}
	}, [chat.notices, sound]);
	// live-preview 工具的自动开页：工具结果末尾的确定性链接行即标记（渲染出来本身
	// 也是可点兜底）。消息 id 去重（重连重放不二次开）；多标签页只让当前聚焦的开，
	// 没焦点/弹窗被拦时推一条带地址的 notice（聊天里的链接照样可点）。
	const openedPreviewIds = useRef<Set<string>>(new Set());
	useEffect(() => {
		const msgs = chat.state?.messages ?? [];
		for (const m of msgs) {
			if (m.toolName !== "live_preview" || openedPreviewIds.current.has(m.id)) continue;
			openedPreviewIds.current.add(m.id);
			let url = "";
			for (const b of m.content ?? []) {
				if ((b as { type?: string }).type !== "text") continue;
				const hit = /🔗 已自动在浏览器打开\]\((\/[^)\s]+)\)/.exec((b as { text?: string }).text ?? "");
				if (hit?.[1]) {
					url = hit[1];
					break;
				}
			}
			if (!url) continue;
			let opened: Window | null = null;
			try {
				if (document.hasFocus()) opened = window.open(appUrl(url), "_blank", "noopener");
			} catch {
				opened = null;
			}
			if (!opened) pushNotice("info", url);
		}
	}, [chat.state?.messages, pushNotice]);

	const attach = (
		path: string,
		name: string,
		mode: "inline" | "reference" | "lines" | "page",
		isDir = false,
		lines?: { start: number; end: number },
		silent = false,
	) => {
		// Dedupe on path + mode + line range so the same file can be attached
		// multiple ways (e.g. full content AND a line range) without doubling.
		const key = `${path}|${mode}|${lines ? `${lines.start}-${lines.end}` : ""}`;
		setAttachments((prev) =>
			prev.some((a) => `${a.path}|${a.mode}|${a.lines ? `${a.lines.start}-${a.lines.end}` : ""}` === key)
				? prev
				: [...prev, { path, name, mode, isDir, ...(lines ? { lines } : {}) }],
		);
		// 联动在输入框光标处插入 @提及（文件/目录/页签等所有带名引用统一行为）。
		// silent（@ 选单 acceptAt）：正文已由 ChatInput 亲自插好，这里不再插；
		// 重复点同一文件：ChatInput 的 insert sink 会判正文已有该 @提及而跳过。
		if (!silent && name) {
			insertTextAtCursor(`@${name} `);
		}
	};
	const removeAttachment = (pathOrKey: string) => {
		let removedName = "";
		setAttachments((prev) =>
			prev.filter((a) => {
				const isHit = a.key
					? a.key === pathOrKey
					: a.mode === "conversation"
						? `conv|${a.conversationId ?? ""}|${a.sessionPath ?? ""}` === pathOrKey
						: a.path === pathOrKey;
				if (isHit && !removedName) removedName = a.name;
				return !isHit;
			}),
		);
		if (removedName) {
			removeMentionFromComposer(`@${removedName}`);
		}
	};

	// 面板内的动作（切会话 / 换 cwd / 文件操作…）统一走这里：切到 chat 视图 + 原样转发。
	// 稳定包装是为了不让 RightPanel 的轮询 effect 反复重建（send 本身是稳定的）。
	const panelSend = useCallback(
		(msg: ClientMessage) => {
			if (
				msg.type === "new_chat" ||
				msg.type === "set_cwd" ||
				msg.type === "switch_conversation" ||
				msg.type === "switch_session"
			) {
				setWorkspacePage(null);
				setNewTaskOpen(false);
				setView((prev) => (prev !== "chat" ? "chat" : prev));
			}
			return send(msg);
		},
		[send],
	);

	// 后台会话问卷的右上角常驻横幅通知：展示 对话名字 + 问卷名字，点击切换到对应会话，对应横幅消失，其他对话横幅不变。
	const dismissedQuestionIdsRef = useRef<Set<string>>(new Set());
	const activeConvId = chat.activeConversationId || chat.state?.conversationId || "";
	const coop = useCollabWorkspace(chat, collabRequest, pushNotice, newTaskOpen || !!workspacePage);
	const [collabReplyJump, setCollabReplyJump] = useState<{ id: string; nonce: number }>();
	const navigateMember = (sessionId: string) => {
		// A member may finish and release its runtime between render and click.
		// Both routes reuse a live session and can reopen it after release.
		const path = coop.history.find((s) => s.sessionId === sessionId)?.path;
		panelSend({ type: "switch_session", path: path || "", sessionId });
	};

	useEffect(() => {
		const convsWithQuestion = chat.conversations.filter((c) => c.hasQuestion);
		const currentQuestionConvIds = new Set(convsWithQuestion.map((c) => c.id));
		const currentQuestionIds = new Set(convsWithQuestion.map((c) => c.questionId).filter(Boolean) as string[]);

		// 清理已解决问卷的 dismissed 标记（同会话未来新问卷可再次弹出）
		for (const qid of dismissedQuestionIdsRef.current) {
			if (!currentQuestionIds.has(qid)) {
				dismissedQuestionIdsRef.current.delete(qid);
			}
		}

		// 后台会话的问卷弹常驻横幅
		for (const c of convsWithQuestion) {
			const bannerId = `question-${c.id}`;
			// 当前激活的会话不显示后台横幅（它由中央模态对话框处理）
			if (c.id === activeConvId) {
				dismissBanner(bannerId);
				continue;
			}
			// 已被用户主动关闭的该次问卷不再重复弹出
			if (c.questionId && dismissedQuestionIdsRef.current.has(c.questionId)) {
				continue;
			}
			showBanner({
				id: bannerId,
				type: "question",
				title: c.title || t("chat"),
				message: c.questionTitle || t("waitingQuestionBadge"),
				persistent: true,
				dismissible: true,
				data: { conversationId: c.id, questionId: c.questionId },
				onClose: () => {
					if (c.questionId) dismissedQuestionIdsRef.current.add(c.questionId);
				},
				onClick: () => {
					panelSend({ type: "switch_conversation", id: c.id });
					dismissBanner(bannerId);
					if (c.questionId) dismissedQuestionIdsRef.current.add(c.questionId);
				},
			});
		}

		// 会话已无问卷或已被移除时，自动收起对应横幅
		dismissBannersWhere((b) => {
			const convId = b.data?.conversationId as string | undefined;
			if (!convId) return false;
			return !currentQuestionConvIds.has(convId) || convId === activeConvId;
		});
	}, [chat.conversations, activeConvId, panelSend, t]);

	// -- pasted / dropped / uploaded images (no workspace path) ---------------
	const pasteImageId = useRef(0);
	const lastVisionWarn = useRef(0);
	const attachImage = (img: ProcessedImage) => {
		// Warn when the current model can't see images — the image would still
		// be attached but silently ignored by the provider. Throttled so adding
		// several images at once produces one notice, not a stack.
		const now = Date.now();
		if (chat.state?.model && !chat.state.model.vision) {
			if (now - lastVisionWarn.current > 10000) {
				lastVisionWarn.current = now;
				pushNotice("warning", t("imageNotSupported"));
			}
		}
		const key = `paste-${++pasteImageId.current}`;
		setAttachments((prev) => [
			...prev,
			{
				path: "",
				key,
				name: img.name,
				imageData: img.data,
				mimeType: img.mimeType,
			},
		]);
	};
	const addImageFiles = async (files: File[]) => {
		for (const f of files) {
			const img = await fileToProcessedImage(f);
			if (!img) {
				pushNotice("error", t("imageLoadFailed", { name: f.name }));
				continue;
			}
			attachImage(img);
		}
	};

	// -- dropped / uploaded files (any type, no workspace path) ---------------
	/** Keep in sync with MAX_UPLOAD_BYTES in agent-service.ts. */
	const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
	const uploadId = useRef(0);
	const attachLocalFile = async (f: File) => {
		if (f.size > MAX_UPLOAD_BYTES) {
			pushNotice("warning", t("fileTooLarge", { name: f.name, size: MAX_UPLOAD_BYTES / 1024 / 1024 }));
			return;
		}
		let base64: string;
		try {
			const dataUrl = await new Promise<string>((res, rej) => {
				const r = new FileReader();
				r.onload = () => res(r.result as string);
				r.onerror = () => rej(r.error ?? new Error("read failed"));
				r.readAsDataURL(f);
			});
			base64 = dataUrl.replace(/^data:[^;]*;base64,/, "");
		} catch {
			pushNotice("error", t("fileLoadFailed", { name: f.name }));
			return;
		}
		const key = `upload-${++uploadId.current}`;
		setAttachments((prev) => [
			...prev,
			{
				path: "",
				key,
				name: f.name,
				fileData: base64,
				size: f.size,
				mimeType: f.type || undefined,
			},
		]);
	};
	const addLocalFiles = async (files: File[]) => {
		for (const f of files) {
			// Raster images go through the resize/encode pipeline (vision content);
			// everything else — including SVG — is uploaded raw and attached by path.
			if (isRasterImage(f.type)) {
				await addImageFiles([f]);
			} else {
				await attachLocalFile(f);
			}
		}
	};

	const onKillBash = useCallback(() => send({ type: "abort_bash" }), [send]);

	// Edit-and-re-ask: the server forks a new session at that message and re-asks
	// the edited text there (stable callback — Message is memoized). Attachments
	// carry the question's original images (fork drops their aside cards) plus
	// any newly pasted/dropped ones — same pipeline as a normal prompt.
	const onEditMessage = useCallback(
		(
			messageId: string,
			text: string,
			attachments?: PromptAttachment[],
			target?: { conversationId?: string; sessionId?: string; sessionFile?: string },
		) => {
			return send({
				type: "edit_message",
				messageId,
				text,
				attachments,
				...(target?.conversationId ? { conversationId: target.conversationId } : {}),
				...(target?.sessionId ? { sessionId: target.sessionId } : {}),
				...(target?.sessionFile ? { sessionFile: target.sessionFile } : {}),
			});
		},
		[send],
	);

	// Remove one queued prompt (the ✕ on a pending bubble). `index` = bubble position.
	const onRemoveQueued = useCallback(
		(kind: "steer" | "followUp", text: string, index: number) => {
			send({ type: "queue_remove", kind, text, index });
		},
		[send],
	);

	// 撤回一条排队/插队消息：先从队列移除（同 ✕ 的协议），再把文字放回输入框。
	// ChatInput 内部持有 text state，这里用数组递过去（seq 递增；数组保证连续点两条不丢第一条）。
	const [recallDrafts, setRecallDrafts] = useState<{ text: string; seq: number }[]>([]);
	const recallSeqRef = useRef(0);
	const onRecallQueued = useCallback(
		(kind: "steer" | "followUp", text: string, index: number) => {
			send({ type: "queue_remove", kind, text, index });
			recallSeqRef.current += 1;
			const item = { text, seq: recallSeqRef.current };
			setRecallDrafts((prev) => [...prev.slice(-9), item]);
		},
		[send],
	);

	// Stable callbacks for memoized panels (LeftPanel/RightPanel/ChatInput/
	// GoalBar skip re-render while tokens stream in — inline closures here
	// would break their shallow prop comparison every render).
	const openManageModels = useCallback(() => setManageModelsOpen(true), []);
	const clearAttachments = useCallback(() => setAttachments([]), []);
	// 待发附件跟会话走：会话身份一变（新建对话 / 切对话 / 过户 / 切项目）就清空，
	// 与正文草稿同口径 —— 正文是按 sessionId 存的（切会话即清空再恢复该会话的草稿），
	// 附件只在内存里；不清就会「正文已被新对话清掉、chips 还挂着旧对话的文件」，
	// 且那排 chips 会随下一条消息一起发出去。
	// 判定：composer-draft.ts 的 advanceComposerSession；接线：use-composer-session.ts
	//（两者都有单测，空 sessionId 的瞬时态不清）。
	useComposerSessionReset(chat.state?.sessionId ?? "", clearAttachments);
	const removeAttachmentCb = useCallback(removeAttachment, []);
	const addImageFilesCb = useCallback(addImageFiles, [addImageFiles]);
	const addLocalFilesCb = useCallback(addLocalFiles, [addLocalFiles]);
	const searchFilesCb = useCallback(
		(reqId: number, query: string) => send({ type: "search_files", reqId, query }),
		[send],
	);
	// `@` 提及命中带的路径附件（mode 缺省 reference；去重由 attach 内处理）。
	const addPathAttachmentCb = useCallback(
		(a: {
			path: string;
			name: string;
			mode?: "inline" | "reference" | "lines" | "page";
			isDir?: boolean;
			lines?: { start: number; end: number };
			silent?: boolean;
		}) => attach(a.path, a.name, a.mode ?? "reference", a.isDir ?? false, a.lines, a.silent ?? false),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- attach 只用 setAttachments（稳定），跟随其余 Cb 同口径
		[],
	);

	// Narrow snapshot of the model/thinking fields for the memoized ChatInput →
	// ModelThinking chain; identity is stable while tokens stream in.
	const model = chat.state?.model;
	const thinkingLevel = chat.state?.thinkingLevel;
	const availableThinkingLevels = chat.state?.availableThinkingLevels;
	const modelState = useMemo(
		() =>
			model
				? {
						model,
						thinkingLevel: thinkingLevel ?? "off",
						availableThinkingLevels: availableThinkingLevels ?? [],
					}
				: null,
		// Deps are the STABLE inner refs (server reuses them across snapshots),
		// so the object identity survives token deltas and ChatInput's memo holds.
		[model, thinkingLevel, availableThinkingLevels],
	);

	const createShell = useCallback(() => {
		if (!chat.ready || chat.terminals.length !== 0) return false;
		terminal.create({
			id: randomUuid(),
			conversationId: chat.activeConversationId || chat.state?.conversationId || "",
			title: t("terminalTitle", { n: 1 }),
			cwd: chat.state?.cwd ?? "",
			cols: 80,
			rows: 24,
			running: true,
			exitCode: null,
		});
		return true;
	}, [chat.ready, chat.state?.cwd, chat.terminals.length, t, terminal]);

	// If the user clicked Terminal while the initial connection was still
	// loading, complete that request as soon as the session becomes ready.
	useEffect(() => {
		if (!terminalOpenRequested.current) return;
		if (view !== "terminal" || chat.terminals.length !== 0) {
			terminalOpenRequested.current = false;
			return;
		}
		if (createShell()) terminalOpenRequested.current = false;
	}, [chat.terminals.length, createShell, view]);

	return (
		// Whole window is a drop target (issue #19): dragover highlights + any
		// drop attaches. The plain preventDefault used to merely stop the browser
		// navigating away; children with their own handlers (input bar / edit
		// composer) call stopPropagation and keep priority.
		<div
			className="app"
			data-pi-anchor="app"
			onDragOver={(e) => {
				if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
				e.preventDefault();
				setAppDragOver(true);
			}}
			onDragLeave={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node)) setAppDragOver(false);
			}}
			onDrop={(e) => {
				setAppDragOver(false);
				if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
				e.preventDefault();
				const files = Array.from(e.dataTransfer?.files ?? []);
				if (files.length === 0) {
					pushNotice("warning", t("foldersNotSupported"));
					return;
				}
				// Same split as ChatInput.handleFiles: raster images go through
				// the vision pipeline, everything else uploads as a raw file.
				const images = files.filter((f) => isRasterImage(f.type));
				const others = files.filter((f) => !isRasterImage(f.type));
				if (images.length > 0) void addImageFiles(images);
				if (others.length > 0) void addLocalFiles(others);
			}}
		>
			{appDragOver && (
				<div className="app-drop-overlay" aria-hidden>
					<span>📎 {t("dropHereToAttach")}</span>
				</div>
			)}
			<TopBar
				chat={chat}
				view={view}
				plugins={enabledPlugins}
				uiPrimary={uiPrimary}
				uiContextTopbar={uiSlots["contextmenu.topbar"]}
				onUiAction={onUiAction}
				onViewChange={(v: ViewName) => {
					// 顶栏切视图同时退出设置标签；原对话运行状态不受影响。
					setWorkspacePage(null);
					// The terminal panel stays mounted while hidden. Create the first
					// shell on the user's terminal-view click, not on initial mount.
					terminalOpenRequested.current = v === "terminal" && chat.terminals.length === 0;
					if (terminalOpenRequested.current && createShell()) {
						terminalOpenRequested.current = false;
					}
					setView(v);
				}}
				onOpenSettings={openSettings}
				onOpenBgTasks={() => setBgTasksOpen(true)}
				onOpenHistory={openHistory}
			/>
			{chat.protocolMismatch && <div className="protocol-banner">⚠ {t("protocolMismatch")}</div>}
			<div className="notices">
				{chat.notices.map((n) => (
					<NoticeToast key={n.id} notice={n} onDismiss={dismissNotice} />
				))}
				{/* 插件动作通知（host.notifyAction）：复用 notice 渲染位置，点谁 resolve 谁的 id */}
				{pluginNotify && (
					<div className="notice notice-info" role="status">
						<span className="notice-text">{pluginNotify.text}</span>
						{pluginNotify.actions.map((a) => (
							<button
								key={a.id}
								type="button"
								className="btn"
								onClick={() => {
									const cur = pluginNotifyRef.current;
									pluginNotifyRef.current = null;
									setPluginNotify(null);
									try {
										cur?.resolve(a.id);
									} catch {
										/* 忽略 */
									}
								}}
							>
								{a.label}
							</button>
						))}
						<button
							type="button"
							className="notice-close"
							title={t("close")}
							onClick={() => {
								const cur = pluginNotifyRef.current;
								pluginNotifyRef.current = null;
								setPluginNotify(null);
								try {
									cur?.resolve(null);
								} catch {
									/* 忽略 */
								}
							}}
						>
							<FiX />
						</button>
					</div>
				)}
				{/* 插件通知条目（notice.actions 槽位）：常驻快捷按钮，无条目时不渲染。select 落成小下拉。 */}
				{uiNoticeActions.length > 0 && (
					<div className="notice-actions" role="toolbar">
						{uiNoticeActions.map((entry) =>
							entry.kind === "select" && entry.options?.length ? (
								<select
									key={entry.id}
									className="btn btn-slot notice-select"
									title={entry.hint ?? entry.label}
									aria-label={entry.label}
									value={
										entry.options.some((o) => o.value === entry.value)
											? (entry.value as string)
											: entry.options[0]!.value
									}
									onChange={(e) => onUiAction(entry, e.target.value)}
								>
									{entry.options.map((o) => (
										<option key={o.value} value={o.value}>
											{o.label}
										</option>
									))}
								</select>
							) : (
								<button
									key={entry.id}
									type="button"
									className="btn btn-slot"
									title={entry.hint ?? entry.label}
									onClick={() => onUiAction(entry)}
								>
									{entry.icon ? `${entry.icon} ` : ""}
									{entry.badge ?? entry.label}
								</button>
							),
						)}
					</div>
				)}
			</div>
			<TemplateProvider currentModelId={model ? `${model.provider}/${model.id}` : null}>
				<div
					className="layout"
					style={{ "--left-w": `${leftWidth}px`, "--right-w": `${rightWidth}px` } as CSSProperties}
				>
					<div className={`view-pane ${view === "chat" ? "" : "hidden"}`}>
						{leftCollapsed && <PanelRail side="left" onClick={toggleLeft} />}
						<div className={`panel-drawer drawer-left${leftCollapsed ? " hidden" : ""}`}>
							<LeftPanel
								collapsible
								onToggleCollapse={toggleLeft}
								panelSend={panelSend}
								active
								sessionFile={chat.state?.sessionFile ?? null}
								conversations={chat.conversations}
								pinnedSessions={chat.pinnedSessions}
								projectSessions={chat.projectSessions}
								projects={chat.projects}
								pathCompletions={chat.pathCompletions}
								activeConversationId={chat.activeConversationId}
								pendingSessionPath={chat.pendingSessionPath}
								pendingConversationId={chat.pendingConversationId}
								pluginsActive={pluginsOpen}
								onOpenPlugins={openPlugins}
								onOpenSettings={openSettings}
								onOpenHistory={openHistory}
								onReturnToChat={returnToChat}
								settingsActive={settingsOpen}
								approvalId={chat.approval?.conversationId}
								visible={!leftCollapsed && view === "chat"}
								onNewTask={openNewTask}
								onOpenGlobalSearch={openSearch}
								/* 宿主 UI 扩展点（contextmenu.session）：条目由 buildUiSlots 算好，左栏只管开菜单 +
								   分派它自己的两条内置项（host:conv-dismiss-subagents / host:conv-force-dismiss）。 */
								uiContextSession={uiSlots["contextmenu.session"]}
								uiLeftSessions={uiLeftSessions}
								uiLeftNav={uiLeftNav}
								activeMainPanel={mainPanel}
								onUiAction={onUiAction}
								collab={chat.collab}
								collabRequest={collabRequest}
								collabPluginActive={chat.plugins.some((p) => p.id === "session-collab" && p.active === true)}
							/>
						</div>
						<ResizeHandle side="left" width={leftWidth} onResize={resizeLeft} />
						<main className={wide ? "main wide-chat" : "main"}>
							{/* 标签栏：运行的对话（原左栏分区）——只占对话区顶部，不横跨左右面板。 */}
							<div className="coop-tab-row">
								<ChatTabBar
									conversations={chat.conversations}
									elsewhere={chat.elsewhere}
									collab={chat.collab}
									approvalId={chat.approval?.conversationId}
									activeConversationId={chat.activeConversationId}
									pendingSessionPath={chat.pendingSessionPath}
									pendingConversationId={chat.pendingConversationId}
									page={workspaceTab}
									onClosePage={() => setWorkspacePage(null)}
									panelSend={panelSend}
								/>
								<CollaborationButton
									workspace={coop}
									back={() => {
										if (coop.parentLink) navigateMember(coop.parentLink.parentSessionId);
									}}
								/>
							</div>
							<div className={`conversation-content${pluginsOpen || mainPanel || settingsOpen ? " hidden" : ""}`}>
								{/* 对话头部条（chat.header 槽位）：纯插件新增位，无条目时不渲染。 */}
								{uiChatHeader.length > 0 && (
									<div className="chat-header" role="toolbar">
										{renderSlotToolbar(uiChatHeader, onUiAction)}
									</div>
								)}
								{chat.state ? (
									<>
										{chat.state.isEphemeral && (
											<div className="ephemeral-banner">
												<span>🎭 {t("ephemeralBannerText")}</span>
												<button
													type="button"
													className="ephemeral-save"
													onClick={() => send({ type: "persist_conversation", id: activeConvId })}
												>
													💾 {t("saveEphemeral")}
												</button>
											</div>
										)}
										{newTaskOpen ? (
											<div className="new-task-empty" aria-label={t("newTask")} />
										) : (
											<MessageList
												collabRequest={collabRequest}
												collabReplyJump={collabReplyJump}
												uiMessageActions={uiSlots["message.actions"]}
												uiContextMessage={uiSlots["contextmenu.message"]}
												/* 工具调用卡片的工具名右键菜单（contextmenu.toolcall）：条目已合并好，
										   工具卡只管开菜单 + 分派它自己的 host:tool-info。 */
												uiContextToolCall={uiSlots["contextmenu.toolcall"]}
												uiChatEmpty={uiChatEmpty}
												onUiAction={onUiAction}
												key={chat.state.conversationId ?? "boot"}
												state={chat.state}
												collabTaskOverlay={collabTaskOverlay}
												{...(chat.tools.get(chat.state.conversationId) ?? EMPTY_TOOLS)}
												onEdit={onEditMessage}
												onKillBash={onKillBash}
												onRetry={() => {
													// 重试沿用当前模型续跑上一轮请求，同样算一次模型使用（下拉按次数排序）。
													if (send({ type: "retry_last" })) {
														const m = chat.state?.model;
														if (m) recordModelUsage(`${m.provider}/${m.id}`);
													}
												}}
												onRemoveQueued={onRemoveQueued}
												onRecallQueued={onRecallQueued}
												thinkingWrap={chat.settings?.thinkingWrap ?? false}
												toolsWrap={chat.settings?.toolsWrap ?? false}
												toolImages={chat.settings?.toolImagesEnabled ?? true}
												jumpTarget={searchJump}
												onJumpDone={() => setSearchJump(null)}
											/>
										)}
									</>
								) : (
									<div className="boot-wait">{chat.ready ? t("loadingSession") : t("connectingServer")}</div>
								)}

								{chat.settings?.goalModeEnabled !== false && (
									<GoalBar
										goal={chat.goal}
										models={chat.models}
										modelsLoading={chat.modelsLoading}
										activeConversationId={chat.activeConversationId}
										uiGoalbarActions={uiGoalbarActions}
										onUiAction={onUiAction}
									/>
								)}
								{/* 扩展问卷：非模态内联面板，插在输入框上方，对话内容保持可见 */}
								{/* 通用右键菜单（contextmenu.* 槽位）：各处的 onContextMenu 打开它。 */}
								<ContextMenu onAction={(entry, target, value) => onUiAction(entry, value, target)} />
								{chat.dialog && <Dialog dialog={chat.dialog} />}
								{/* 本地插件对话框（host.dialogs.*）：复用 .dialog-inline 样式，按钮 resolve 后清态 */}
								{pluginDialog && (
									<div className="dialog-inline" data-dialog-kind={pluginDialog.kind}>
										<div className="dialog-head">
											<span className="dialog-badge">{t("pluginRequest")}</span>
											{pluginDialog.title && <span className="dialog-title">{pluginDialog.title}</span>}
											<button
												type="button"
												className="dialog-dismiss"
												title={t("cancel")}
												onClick={() => {
													const cur = pluginDialogRef.current;
													pluginDialogRef.current = null;
													setPluginDialog(null);
													try {
														if (cur?.kind === "confirm") cur.resolve(false);
														else cur?.resolve({ ok: false });
													} catch {
														/* 忽略 */
													}
												}}
											>
												✕
											</button>
										</div>
										{pluginDialog.kind === "select" && (
											<div className="dialog-options">
												{(pluginDialog.options ?? []).map((opt, i) => {
													const sel = pluginDialog.multi ? pluginDialogSel.includes(i) : false;
													return (
														<button
															type="button"
															key={i}
															className={`dialog-option ${sel ? "sel" : ""}`}
															title={opt.description}
															onClick={() => {
																if (pluginDialog.multi) {
																	setPluginDialogSel((prev) =>
																		prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i],
																	);
																	return;
																}
																const cur = pluginDialogRef.current;
																pluginDialogRef.current = null;
																setPluginDialog(null);
																try {
																	cur?.resolve({ ok: true, selected: [opt.label] });
																} catch {
																	/* 忽略 */
																}
															}}
														>
															{opt.label}
															{opt.description && <span className="dialog-hint">{opt.description}</span>}
														</button>
													);
												})}
												{(pluginDialog.options ?? []).length === 0 && (
													<div className="dialog-hint">{t("noOptions")}</div>
												)}
												{pluginDialog.multi && (
													<div className="dialog-actions">
														<button
															type="button"
															className="btn primary"
															onClick={() => {
																const cur = pluginDialogRef.current;
																const labels = (cur?.options ?? [])
																	.filter((_, idx) => pluginDialogSel.includes(idx))
																	.map((o) => o.label);
																pluginDialogRef.current = null;
																setPluginDialog(null);
																try {
																	cur?.resolve({ ok: true, selected: labels });
																} catch {
																	/* 忽略 */
																}
															}}
														>
															{t("ok")}
														</button>
													</div>
												)}
											</div>
										)}
										{pluginDialog.kind === "confirm" && (
											<div className="dialog-body">
												<div className="dialog-actions">
													<button
														type="button"
														className="btn"
														onClick={() => {
															const cur = pluginDialogRef.current;
															pluginDialogRef.current = null;
															setPluginDialog(null);
															try {
																cur?.resolve(false);
															} catch {
																/* 忽略 */
															}
														}}
													>
														{t("cancel")}
													</button>
													<button
														type="button"
														className="btn primary"
														onClick={() => {
															const cur = pluginDialogRef.current;
															pluginDialogRef.current = null;
															setPluginDialog(null);
															try {
																cur?.resolve(true);
															} catch {
																/* 忽略 */
															}
														}}
													>
														{t("ok")}
													</button>
												</div>
											</div>
										)}
										{pluginDialog.kind === "input" && (
											<div className="dialog-body">
												<input
													className="dialog-input"
													value={pluginDialogInput}
													placeholder={pluginDialog.placeholder || t("inputPlaceholder")}
													autoFocus
													onChange={(e) => setPluginDialogInput(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter" && !e.nativeEvent.isComposing) {
															const cur = pluginDialogRef.current;
															pluginDialogRef.current = null;
															setPluginDialog(null);
															try {
																cur?.resolve({ ok: true, value: pluginDialogInput });
															} catch {
																/* 忽略 */
															}
														}
													}}
												/>
												<div className="dialog-actions">
													<button
														type="button"
														className="btn"
														onClick={() => {
															const cur = pluginDialogRef.current;
															pluginDialogRef.current = null;
															setPluginDialog(null);
															try {
																cur?.resolve({ ok: false });
															} catch {
																/* 忽略 */
															}
														}}
													>
														{t("cancel")}
													</button>
													<button
														type="button"
														className="btn primary"
														onClick={() => {
															const cur = pluginDialogRef.current;
															pluginDialogRef.current = null;
															setPluginDialog(null);
															try {
																cur?.resolve({ ok: true, value: pluginDialogInput });
															} catch {
																/* 忽略 */
															}
														}}
													>
														{t("ok")}
													</button>
												</div>
											</div>
										)}
									</div>
								)}
								{pendingPermRequest && (
									<div className="dialog-inline" data-dialog-kind="confirm">
										<div className="dialog-head">
											<span className="dialog-badge">{t("pluginRequest")}</span>
											<span className="dialog-title">{t("pluginPermTitle")}</span>
											<button
												type="button"
												className="dialog-dismiss"
												title={t("cancel")}
												onClick={() => answerPermRequest(pendingPermRequest.id, false)}
											>
												✕
											</button>
										</div>
										<div className="dialog-body">
											{pendingPermRequest.family === "net"
												? t("pluginPermBodyNet")
														.replace("{plugin}", pendingPermRequest.pluginId)
														.replace("{hosts}", (pendingPermRequest.hosts ?? []).join(", "))
												: t("pluginPermBodyLlm")
														.replace("{plugin}", pendingPermRequest.pluginId)
														.replace(
															"{models}",
															(pendingPermRequest.models ?? []).length > 0
																? ` ${(pendingPermRequest.models ?? []).join(", ")}`
																: "",
														)}
											{pendingPermRequest.reason && <div className="dialog-hint">{pendingPermRequest.reason}</div>}
											<div className="dialog-actions">
												<button
													type="button"
													className="btn"
													onClick={() => answerPermRequest(pendingPermRequest.id, false)}
												>
													{t("pluginGrantDeny")}
												</button>
												<button
													type="button"
													className="btn"
													onClick={() => answerPermRequest(pendingPermRequest.id, true)}
												>
													{t("pluginPermOnce")}
												</button>
												<button
													type="button"
													className="btn primary"
													onClick={() => answerPermRequest(pendingPermRequest.id, true, true)}
												>
													{t("pluginPermAlways")}
												</button>
											</div>
										</div>
									</div>
								)}
								{pendingPathRequest && (
									<div className="dialog-inline" data-dialog-kind="confirm">
										<div className="dialog-head">
											<span className="dialog-badge">{t("pluginRequest")}</span>
											<span className="dialog-title">{t("pluginGrantRequestTitle")}</span>
											<button
												type="button"
												className="dialog-dismiss"
												title={t("cancel")}
												onClick={() => answerPathRequest(pendingPathRequest.id, false)}
											>
												✕
											</button>
										</div>
										<div className="dialog-body">
											{t("pluginGrantRequestBody")
												.replace("{plugin}", pendingPathRequest.pluginId)
												.replace("{path}", pendingPathRequest.path)}
											{pendingPathRequest.reason && <div className="dialog-hint">{pendingPathRequest.reason}</div>}
											<div className="dialog-actions">
												<button
													type="button"
													className="btn"
													onClick={() => answerPathRequest(pendingPathRequest.id, false)}
												>
													{t("pluginGrantDeny")}
												</button>
												<button
													type="button"
													className="btn primary"
													onClick={() => answerPathRequest(pendingPathRequest.id, true)}
												>
													{t("pluginGrantAllow")}
												</button>
											</div>
										</div>
									</div>
								)}
								{pluginPathConfirm && (
									<div className="dialog-inline" data-dialog-kind="confirm">
										<div className="dialog-head">
											<span className="dialog-badge">{t("pluginRequest")}</span>
											<span className="dialog-title">{t("pluginSessionGrantTitle")}</span>
											<button
												type="button"
												className="dialog-dismiss"
												title={t("cancel")}
												onClick={() => {
													pluginPathConfirm.resolve(false);
													setPluginPathConfirm(null);
												}}
											>
												✕
											</button>
										</div>
										<div className="dialog-body">
											{t("pluginSessionGrantBody").replace("{path}", pluginPathConfirm.path)}
											<div className="dialog-actions">
												<button
													type="button"
													className="btn"
													onClick={() => {
														pluginPathConfirm.resolve(false);
														setPluginPathConfirm(null);
													}}
												>
													{t("cancel")}
												</button>
												<button
													type="button"
													className="btn primary"
													onClick={() => {
														pluginPathConfirm.resolve(true);
														setPluginPathConfirm(null);
													}}
												>
													{t("ok")}
												</button>
											</div>
										</div>
									</div>
								)}
								{chat.question && (
									<QuestionDialog
										question={chat.question}
										conversationTitle={
											chat.question.conversationTitle ||
											chat.conversations.find((c) => c.id === (chat.question?.conversationId || activeConvId))?.title
										}
									/>
								)}
								{/* 跨页作答：别处会话的问卷在本页弹框（id 对方会话作用域，提交带 owner）。 */}
								{chat.remoteQuestion && (
									<QuestionDialog
										question={chat.remoteQuestion}
										owner={chat.remoteQuestion.owner}
										conversationTitle={
											chat.remoteQuestion.conversationTitle ||
											chat.conversations.find((c) => c.id === chat.remoteQuestion?.convId)?.title
										}
									/>
								)}
								{/* 任务执行看板 (Plan Mode) */}
								<PlanBoard plan={chat.state?.plan} />
								<ChatInput
									collaboration={coop.composer}
									composerLeading={uiSlots["composer.leading"]}
									composerActions={uiSlots["composer.actions"]}
									onUiAction={onUiAction}
									streaming={newTaskOpen ? false : (chat.state?.isStreaming ?? false)}
									messages={newTaskOpen ? EMPTY_MESSAGES : (chat.state?.messages ?? EMPTY_MESSAGES)}
									newTaskDraft={newTaskOpen}
									projectCwd={newTaskOpen ? newTaskCwd : cwd}
									projects={chat.projects}
									onProjectChange={setNewTaskCwd}
									slashCommands={chat.slashCommands}
									modelState={modelState}
									models={chat.models}
									modelsLoading={chat.modelsLoading}
									providerKeys={chat.providerKeys}
									defaultModel={chat.defaultModel}
									attachments={attachments}
									onRemoveAttachment={removeAttachmentCb}
									onAddImageFiles={addImageFilesCb}
									onAddLocalFiles={addLocalFilesCb}
									onAddPathAttachment={addPathAttachmentCb}
									fileSearch={chat.fileSearch}
									onSearchFiles={searchFilesCb}
									onNotice={pushNotice}
									onManageModels={openManageModels}
									onSent={() => {
										clearAttachments();
										setNewTaskOpen(false);
									}}
									quickPhrases={chat.settings?.quickPhrases ?? []}
									quickPhrasesEnabled={chat.settings?.quickPhrasesEnabled ?? true}
									recallDrafts={recallDrafts}
									permCurrent={chat.state?.permission ?? null}
									permOptions={chat.permissionPresets?.options ?? undefined}
									permDefault={chat.permissionPresets?.defaultPreset}
									currentPreset={chat.state?.agentPreset ?? null}
									agentPresets={chat.agentPresets?.presets ?? undefined}
									presetDefault={chat.agentPresets?.defaultPreset}
									presetBlank={(chat.state?.messages?.length ?? 0) === 0}
									switchPending={!!(chat.pendingSessionPath || chat.pendingConversationId)}
									conversationId={chat.activeConversationId || chat.state?.conversationId || ""}
									sessionDraft={chat.state?.draft ?? null}
									sessionId={newTaskOpen ? "" : (chat.state?.sessionId ?? "")}
								/>
							</div>
							{mainPanel && view === "chat" && (
								<div className="main-panel">
									{(() => {
										const entry = pluginViews.find((v) => v.info.id === mainPanel);
										return entry ? (
											<PluginView entry={entry} />
										) : (
											<PluginViewFallback
												pluginId={mainPanel}
												info={chat.plugins.find((p) => p.id === mainPanel)}
												epoch={chat.pluginsEpoch}
												failed={failedPluginViews.includes(mainPanel)}
											/>
										);
									})()}
								</div>
							)}
							{pluginsOpen && (
								<CapabilitiesPanel
									settings={chat.settings}
									agentPresets={chat.agentPresets}
									mcpServers={chat.mcpServers}
									mcpConfigPath={chat.mcpConfigPath}
									plugins={chat.plugins}
									pluginGrants={chat.pluginGrants}
									pluginPermissions={chat.pluginPermissions}
									onOpenPluginView={(id) => {
										setWorkspacePage(null);
										setView(`plugin:${id}`);
									}}
									onOpenTools={() => {
										setSettingsInitialSection("tools");
										setWorkspacePage(null);
										setWorkspacePage("settings");
									}}
									send={send}
								/>
							)}
							{settingsOpen && (
								<SettingsModal
									inline
									chat={chat}
									terminal={terminal}
									initialSection={settingsInitialSection}
									sound={sound}
									onSoundChange={setSound}
									themes={themes}
									theme={theme}
									onThemeChange={switchTheme}
									reloadThemes={reloadThemes}
									onOpenPluginView={(id) => {
										setWorkspacePage(null);
										setView(`plugin:${id}`);
									}}
									onSwitchToTerminal={() => {
										setWorkspacePage(null);
										setView("terminal");
									}}
									onClose={() => setWorkspacePage(null)}
								/>
							)}
						</main>
						{coop.open && (
							<CollaborationPanel
								key={coop.scope}
								workspace={coop}
								cwd={cwd}
								parent={activeSessionId}
								models={chat.models}
								parentLevels={chat.state?.availableThinkingLevels}
								request={collabRequest}
								navigate={navigateMember}
								jumpReply={(id) => {
									if (chat.state?.messages.some((m) => m.id === id && m.role === "assistant"))
										setCollabReplyJump({ id, nonce: Date.now() });
									else pushNotice("warning", t("collabReplyUnavailable"));
								}}
								disabled={!chat.ready || !!(chat.pendingSessionPath || chat.pendingConversationId)}
							/>
						)}
						{!coop.open && !rightCollapsed && <ResizeHandle side="right" width={rightWidth} onResize={resizeRight} />}
						<div className={`panel-drawer drawer-right${rightCollapsed || coop.open ? " hidden" : ""}`}>
							<RightPanel
								collapsible
								onToggleCollapse={toggleRight}
								panelSend={panelSend}
								files={chat.files}
								fileChanged={chat.fileChanged}
								widgets={chat.widgets}
								onAttach={(path, name, mode, isDir) => attach(path, name, mode, isDir)}
								onPreview={(path, name) => openFile(path, name)}
								onNotice={(level, text) => pushNotice(level, text)}
								/* 宿主 UI 扩展点（issue #146）：右栏 tab 条（插件 tab）、文件右键菜单条目
								   （contextmenu.file：host 内置条目由右栏自己分派）与插件配置。 */
								uiRightPanelTabs={uiSlots["rightpanel.tabs"]}
								uiContextFile={uiSlots["contextmenu.file"]}
								plugins={enabledPlugins}
								pluginsEpoch={chat.pluginsEpoch}
								send={send}
							/>
						</div>
						{!coop.open && rightCollapsed && <PanelRail side="right" onClick={toggleRight} />}
					</div>
					<div className={`view-pane ${view === "terminal" ? "" : "hidden"}`}>
						<Suspense fallback={null}>
							<TerminalPanel
								chat={chat}
								terminal={terminal}
								uiTerminalToolbar={uiTerminalToolbar}
								onUiAction={onUiAction}
							/>
						</Suspense>
					</div>
					<div className={`view-pane ${view === "git" ? "" : "hidden"}`}>
						<ScmPanel
							chat={chat}
							terminal={terminal}
							active={view === "git"}
							onSwitchToTerminal={() => setView("terminal")}
							uiScmToolbar={uiScmToolbar}
							onUiAction={onUiAction}
						/>
					</div>
					{pluginViews.map((entry) => {
						const name = `plugin:${entry.info.id}` as ViewName;
						return (
							<div key={entry.info.id} className={`view-pane ${view === name ? "" : "hidden"}`}>
								<PluginView entry={entry} />
							</div>
						);
					})}
					{/* issue #225：当前视图是没加载出来的插件 → 明确占位（加载中/失败+重试），不再整片空白。 */}
					{view.startsWith("plugin:") && !pluginViews.some((v) => `plugin:${v.info.id}` === view) && (
						<PluginViewFallback
							pluginId={view.slice("plugin:".length)}
							info={chat.plugins.find((p) => `plugin:${p.id}` === view)}
							epoch={chat.pluginsEpoch}
							failed={failedPluginViews.includes(view.slice("plugin:".length))}
						/>
					)}
				</div>
			</TemplateProvider>
			<FooterBar chat={chat} bottombarItems={uiSlots["bottombar"]} onUiAction={onUiAction} />
			{previewFile && (
				<FilePreview
					file={previewFile}
					content={chat.fileContent}
					onAddLines={(path, name, start, end) => attach(path, name, "lines", false, { start, end })}
					onAttach={(path, name, mode) => attach(path, name, mode)}
					onClose={() => setPreviewFile(null)}
					uiFilePreviewToolbar={uiFilePreviewToolbar}
					onUiAction={onUiAction}
				/>
			)}
			{pluginFile && (
				<PluginFilePreview
					file={pluginFile.file}
					plugin={pluginFile.plugin}
					declaration={pluginFile.declaration}
					epoch={chat.pluginsEpoch}
					send={send}
					onClose={() => setPluginFile(null)}
					onFallback={() => {
						setPluginFile(null);
						setPreviewFile(pluginFile.file);
					}}
				/>
			)}
			{chat.ready && chat.state && chat.state.piConfigured === false && !setupDismissed && !manageModelsOpen && (
				<PiSetupModal
					piConfigured={chat.state.piConfigured}
					piAgentInstalled={chat.state.piAgentInstalled}
					providers={chat.providers}
					providerOAuthFlows={chat.providerOAuthFlows}
					providerOAuthResults={chat.providerOAuthResults}
					installResult={chat.installResult}
					onClose={() => setSetupDismissed(true)}
				/>
			)}
			{manageModelsOpen && (
				<ModelConfigModal
					providers={chat.modelsConfig}
					providerStatus={chat.providers}
					providerKeys={chat.providerKeys}
					providerOAuthFlows={chat.providerOAuthFlows}
					providerOAuthResults={chat.providerOAuthResults}
					fetchModelsResult={chat.fetchModelsResult}
					testModelConnectionResult={chat.testModelConnectionResult}
					refreshBuiltinResult={chat.refreshBuiltinResult}
					appendBuiltinResult={chat.appendBuiltinResult}
					cloneProviderResult={chat.cloneProviderResult}
					defaultModel={chat.defaultModel}
					onClose={() => setManageModelsOpen(false)}
				/>
			)}
			{bgTasksOpen && <BgTasksModal servers={chat.bgServers} onClose={() => setBgTasksOpen(false)} />}
			{historyOpen && (
				<ArchivedHistoryModal
					sessions={chat.archivedSessions}
					loading={historyLoading}
					onClose={closeHistory}
					onOpen={(path) => {
						panelSend({ type: "switch_session", path });
						closeHistory();
					}}
					onRestore={(path) => send({ type: "archive_session", path, archived: false })}
					onDelete={(path) => send({ type: "delete_session", path })}
					onDeleteMany={(paths) => send({ type: "delete_sessions", paths })}
				/>
			)}
			{/* 工具定义说明弹窗（工具卡右键菜单 host:tool-info）：自己订阅 store，无 props。 */}
			<ToolInfoDialog />
			{/* 会话回滚确认弹窗（Dual-State Rollback） */}
			<RollbackDialog />
			{/* 人机协同拦截与「改写执行」审批弹窗 */}
			<ToolApprovalDialog approval={chat.approval} />
			{/* 插件弹窗（modal.dialog 槽位）：action 点即分发 + 关弹窗，view 挂插件视图。 */}
			{openModalEntry && (
				<PluginModal
					entry={openModalEntry}
					pluginView={openModalPluginId ? pluginViews.find((v) => v.info.id === openModalPluginId) : undefined}
					onUiAction={(item, value) => {
						onUiAction(item, value);
						setOpenModalId(null);
					}}
					onClose={() => setOpenModalId(null)}
				/>
			)}
			<GlobalSearchModal
				open={globalSearchOpen}
				projects={chat.projects}
				fileSearch={chat.fileSearch}
				sessionSearch={chat.sessionSearch}
				onClose={() => setGlobalSearchOpen(false)}
				onSwitchSession={(path, anchors) => {
					void panelSend({ type: "switch_session", path });
					// 跳到命中消息位置（锚点取自服务端返回；无锚点则只切换会话）
					const a = anchors && anchors[0];
					setSearchJump(a ? { path, role: a.role, timestamp: a.timestamp } : null);
				}}
				onSwitchProject={(path) => {
					void panelSend({ type: "set_cwd", path });
				}}
				onPreviewFile={(path, name) => {
					openFile(path, name);
				}}
			/>
			<BannerContainer />
		</div>
	);
}
