import { useCallback, useEffect, useReducer, useRef } from "react";
import { randomUuid } from "./uuid";
import { withToken } from "./auth-token";
import { appUrl } from "./base-url";
import type {
	ClientMessage,
	BgServer,
	CollabCommand,
	CollabLink,
	CollabProjectSnapshot,
	CollabAwait,
	CollabTaskSummary,
	CommandDef,
	ConversationSummary,
	ElsewhereRunning,
	FileContent,
	FileListing,
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	ProjectSummary,
	ProviderKeyInfo,
	ProviderOAuthFlowState,
	ProviderStatus,
	ServerMessage,
	SessionSearchResult,
	SessionSummary,
	SlashCommandInfo,
	TerminalInfo,
	PermissionOption,
	UiAgentPreset,
	UiHostMetrics,
	UiMcpServerInfo,
	UiModelConfigEntry,
	UiPendingQuestion,
	UiPluginInfo,
	UiProviderConfig,
	UiQuestion,
	UiSettingsState,
	UiState,
	UiToolApproval,
} from "./types";

import { pruneToolState, recordToolEvent, type ConversationTools, type ToolEvent } from "./live-output";
import { applyMessageDelta, type MessageDeltaMsg } from "./message-delta";
import { resolvePendingQuestion, type QuestionSource } from "./pending-question";
import { setAppGlobals, setAppSend } from "./app-globals";
// 工具定义说明弹窗（工具卡右键 → 「显示工具详细信息」）：应答直接回模块级 store，
// 不进 ChatState（弹窗挂在 App 上，消息列表里几十张卡片不必为此各拿一份数据）。
import { receiveToolInfo } from "./tool-info-state";
import { emitPluginData } from "./plugin-loader";
import { ingestPluginLogsData } from "./plugin-logs";
import { PROTOCOL_VERSION } from "./protocol-version";
import {
	initialProviderOAuthState,
	reduceProviderOAuthState,
	type ProviderOAuthResultState,
	type ProviderOAuthServerMessage,
} from "./provider-oauth-state";
import type { SchedulerTaskView } from "./types";
import { instrumentSwitchMessage, markSwitchSnapshotReceived } from "./switch-perf";
import { applyProjectOrder, sameProjectOrder } from "./project-order";
import { clearCollabPending, handleCollabAck, normalizeCollabCwd, requestCollab } from "./collab-client";
import { imageStore } from "./image-store";

export type ConnStatus = "connecting" | "open" | "closed";

/** localStorage key for the UI language (mirrors i18n.tsx STORAGE_KEY). */
const UI_LANG_KEY = "ccui:lang";

/** Browser UI locale for the hello/set_locale server report (issue #91).
 *  Read straight from localStorage so the socket layer never depends on
 *  React context. Missing → "" (server treats it as English default). */
function readUiLocale(): string {
	try {
		return (localStorage.getItem(UI_LANG_KEY) ?? "").trim();
	} catch {
		return "";
	}
}

/** Event fired by i18n.tsx setLocale when the user switches UI language. */
export const UI_LOCALE_EVENT = "ccui:locale";

export interface Notice {
	id: number;
	level: "info" | "warning" | "error";
	text: string;
	textEn?: string;
}

/** A terminal tab. The output stream itself lives in the xterm instance
 * (via the terminal bridge) — this is just the tab metadata. */
export interface TerminalMeta extends TerminalInfo {
	conversationId: string;
}

export interface ChatState {
	status: ConnStatus;
	/** True once the server confirmed the agent session is ready (hello processed). */
	ready: boolean;
	state: UiState | null;
	/** Latest host server CPU and memory usage from heartbeat. */
	hostMetrics: UiHostMetrics | null;
	/** The same call ID may occur in multiple concurrent conversations. */
	tools: ConversationTools;
	notices: Notice[];
	serverVersion?: string;
	/** ccui's own version, from `ready`. `serverVersion` is the pi SDK's. */
	appVersion?: string;
	/** PI_WEB_TABS on the server: the tabs this instance offers. Undefined
	 *  means all of them, which is the default. */
	tabs?: string[];
	/** 当前与展开项目共用一份历史，按规范化项目绝对路径保存。 */
	projectSessions: Record<string, SessionSummary[]>;
	/** 顶栏历史弹窗中的全部已归档会话。 */
	archivedSessions: SessionSummary[];
	pinnedSessions: SessionSummary[];
	/** Open conversations (each runs its own session in parallel). */
	conversations: ConversationSummary[];
	/** issue #145：在其他客户端（标签页/设备）上正在跑的对话（只读感知，不可点）。 */
	elsewhere: ElsewhereRunning[];
	/** Id of the conversation the current snapshot belongs to (server-confirmed). */
	activeConversationId: string;
	/** Target history session path while a switch request is pending (click feedback only). */
	pendingSessionPath: string | null;
	/** Target running conversation id while a switch request is pending. */
	pendingConversationId: string | null;
	/** Monotonic id of the latest switch request sent by this tab. */
	switchRequestId: number;
	/** Recent workspaces this client opened (left panel project picker). */
	projects: ProjectSummary[];
	/** Workspace file listing for the right panel. */
	files: FileListing | null;
	/** Latest file content fetched for the preview panel (path-matched in the modal). */
	fileContent: FileContent | null;

	/** Last dir-changed push from the server fs.watch (path = listed directory). */
	fileChanged: { path: string } | null;
	/** Models with valid auth, for the model dropdown. */
	models: ModelInfo[];
	/** True while a model list request is in flight. */
	modelsLoading: boolean;
	/** Custom providers from agentDir/models.json (model config panel). */
	modelsConfig: UiProviderConfig[];
	/** Built-in providers with auth status (key-only config). */
	providers: ProviderStatus[];
	/** Stored API keys per built-in provider (masked), for multi-key grouping. */
	providerKeys: Record<string, ProviderKeyInfo[]>;
	/** 全局默认模型（"provider/id"，null = 未设置）：模型下拉的 ★ 标记 +
	 *  "设为全局默认"按钮状态。pi 引擎经 default_model 消息推送。 */
	defaultModel: string | null;
	/** OAuth login flows that may survive a browser reconnect. */
	providerOAuthFlows: ProviderOAuthFlowState[];
	/** Last OAuth action result per provider. */
	providerOAuthResults: Record<string, ProviderOAuthResultState>;
	/** Result of the last install_pi_agent run (null while not started/running). */
	installResult: { ok: boolean; detail: string } | null;
	/** Path completions for the cwd input. */
	pathCompletions: { name: string; path: string; type: "dir" | "file" }[];
	/** Extension widgets (TUI overlays bridged to the web UI). */
	widgets: { key: string; lines: string[] }[];
	/** Extension footer statuses (setStatus bridge). */
	statuses: { key: string; text: string | undefined }[];
	/** Active extension dialog (select/confirm/input) awaiting a response. */
	dialog: {
		id: number;
		kind: "select" | "confirm" | "input";
		title: string;
		args: unknown[];
	} | null;
	/** 待用户审批的高危工具调用（Human-in-the-Loop: Edit & Run）。 */
	approval: UiToolApproval | null;
	/** 待用户回答的模型提问（ask_user_question）——两个引擎共用。服务端是事实源：
	 *  即时通道（question_pending）+ 快照（UiState.pendingQuestion，见 syncPendingQuestion）。 */
	question: UiPendingQuestion | null;
	/** 跨页作答预告（peek_elsewhere_question 的回包）：别处会话问卷的原文。
	 *  与本地 question 独立共存（id 各会话作用域，不进 answered 集合）；
	 *  提交带 owner 由持有方 resolve，本页只负责展示/关闭。 */
	remoteQuestion: {
		owner: string;
		convId: string;
		id: string;
		questions: UiQuestion[];
		conversationTitle?: string;
	} | null;
	/** User command list from .pi/commands.json (terminal left panel). */
	commands: CommandDef[];
	commandsPath: string;
	/** Slash-command catalog for the chat input (builtin + extension +
	 *  template + skill). */
	slashCommands: SlashCommandInfo[];
	/** Open terminal tabs (metadata only; streams go through the bridge). */
	terminals: TerminalMeta[];
	/** Terminal the SCM/settings panel asked to focus (auto-switch on write ops). */
	terminalActiveId: string | null;
	/** Goal / review status (set via the goal bar). */
	goal: GoalStatus;
	/** Settings-panel state (system prompt, skill/extension toggles, presets). */
	settings: UiSettingsState | null;
	/** 工具设置页按需 LSP 依赖检查的最近一次响应（reqId + cwd 由调用方匹配，忽略过期响应）。 */
	lspAvailability?: { reqId: number; cwd: string; status: "available" | "missing" | "error" } | null;
	/** AI-started background servers (managed from the 后台任务 panel). The
	 *  list lives on the client session, so it survives conversation ends. */
	bgServers: BgServer[];
	/** Built-in scheduled tasks (issue #184, global list, all projects). */
	schedulerTasks: SchedulerTaskView[];
	/** Session collaboration projections keyed by project cwd (lightweight only). */
	collab: Record<
		string,
		{
			revision: number;
			links: CollabLink[];
			tasks: CollabTaskSummary[];
			awaits?: CollabAwait[];
			enabledParentIds?: string[];
		}
	>;
	/** Last fetch_models probe result (custom-provider model list), matched by
	 *  reqId in the model config modal. */
	fetchModelsResult: {
		reqId: number;
		ok: boolean;
		models?: UiModelConfigEntry[];
		error?: string;
	} | null;
	/** Last test_model_connection result, matched by reqId in the model config modal. */
	testModelConnectionResult: {
		reqId: number;
		ok: boolean;
		latencyMs?: number;
		error?: string;
	} | null;
	/** Last refresh_provider_models result (saved-provider list refresh). */
	refreshProviderResult: {
		reqId: number;
		ok: boolean;
		added?: number;
		total?: number;
		error?: string;
	} | null;
	/** Last refresh_builtin_models result (forced official-catalog refresh),
	 *  matched by reqId in the model config modal. */
	refreshBuiltinResult: {
		reqId: number;
		ok: boolean;
		error?: string;
	} | null;
	/** Last append_builtin_model result (one model appended to a built-in
	 *  provider's overlay entry), matched by reqId in the modal. */
	appendBuiltinResult: {
		reqId: number;
		ok: boolean;
		error?: string;
	} | null;
	/** Last clone_provider result (built-in → custom draft for the model
	 *  config modal to open pre-filled). */
	cloneProviderResult: {
		reqId: number;
		ok: boolean;
		config?: UiProviderConfig;
		configs?: UiProviderConfig[];
		error?: string;
	} | null;
	/** Last source-control query result (scm_status / scm_filediff /
	 *  scm_commit), matched by reqId in the SCM panel. */
	scmData: ServerMessage | null;
	/** Last global-search file query result, matched by reqId in the
	 *  global search panel (stale results with older reqIds are ignored). */
	fileSearch: {
		reqId: number;
		ok: boolean;
		results: FileSearchResult[];
		truncated?: boolean;
	} | null;
	/** Last global-search conversation-content query result (server-side
	 *  transcript match, AI output included) — same reqId discipline. */
	sessionSearch: {
		reqId: number;
		ok: boolean;
		results: SessionSearchResult[];
	} | null;
	/** Installed optional plugins (<dataDir>/plugins). Empty = none installed. */
	plugins: UiPluginInfo[];
	/** Server-side plugin reload counter (import-cache buster, see plugins msg). */
	pluginsEpoch: number;
	/** Read-only MCP catalog for the capabilities panel. */
	mcpServers: UiMcpServerInfo[];
	mcpConfigPath: string;
	/** 插件目录授权表（issue #146）：设置面板列出 + 可撤销。 */
	pluginGrants: { pluginId: string; paths: string[] }[];
	/** 插件能力授权表（动态授权）：设置面板列出 + 可撤销；session 授权只在本次运行有效。 */
	pluginPermissions: {
		pluginId: string;
		family: "net" | "llm";
		hosts?: string[];
		models?: string[];
		reason?: string;
		grantedAt: number;
		session?: boolean;
	}[];
	/** 等待用户答复的「插件请求访问目录」（队列；服务端 120s 未答复视为拒绝）。 */
	pathRequests: { id: string; pluginId: string; path: string; reason?: string }[];
	/** 等待用户答复的「插件请求能力授权」（队列；语义与 pathRequests 同）。 */
	permRequests: {
		id: string;
		pluginId: string;
		family: "net" | "llm";
		hosts?: string[];
		models?: string[];
		reason?: string;
	}[];
	/** Agent 预设名录（设置面板/预设条用；null = 未就绪）。 */
	agentPresets: { presets: UiAgentPreset[]; defaultPreset: string } | null;
	/** 权限预设选项表 + 新会话默认（null = 未就绪/legacy，UI 隐藏）。 */
	permissionPresets: { options: PermissionOption[]; defaultPreset: string } | null;
	/** Increments when the server reports the watched git dir changed
	 *  outside the panel — SCMPanel refreshes on change while visible. */
	scmDirty: number;
	/** Server wire-protocol version differs from ours — the page was loaded
	 *  before/after an app update; show a persistent refresh banner. */
	protocolMismatch: boolean;
}

type Action =
	| { type: "status"; status: ConnStatus }
	| { type: "protocol_mismatch" }
	| ToolEvent
	| { type: "message_delta"; msg: MessageDeltaMsg }
	| { type: "notice"; notice: Notice }
	| { type: "dismiss_notice"; id: number }
	| { type: "switch_begin"; requestId: number; kind: "session" | "conversation"; target: string }
	| { type: "projects_reorder"; paths: string[] }
	| Extract<
			ServerMessage,
			{
				type:
					| "ready"
					| "snapshot"
					| "snapshot_delta"
					| "sessions"
					| "project_sessions"
					| "archived_sessions"
					| "pinned_sessions"
					| "conversations"
					| "projects";
			}
	  >
	| { type: "files"; files: FileListing }
	| { type: "file_changed"; path: string }
	| { type: "file_content"; content: FileContent }
	| { type: "models"; models: ModelInfo[]; loading: boolean }
	| { type: "models_config"; providers: UiProviderConfig[] }
	| { type: "providers_status"; providers: ProviderStatus[] }
	| { type: "provider_keys"; keys: Record<string, ProviderKeyInfo[]> }
	| { type: "default_model"; modelId: string | null }
	| { type: "provider_oauth"; message: ProviderOAuthServerMessage }
	| {
			type: "fetch_models_result";
			result: { reqId: number; ok: boolean; models?: UiModelConfigEntry[]; error?: string };
	  }
	| {
			type: "test_model_connection_result";
			result: { reqId: number; ok: boolean; latencyMs?: number; error?: string };
	  }
	| {
			type: "refresh_provider_result";
			result: { reqId: number; ok: boolean; added?: number; total?: number; error?: string };
	  }
	| {
			type: "refresh_builtin_result";
			result: { reqId: number; ok: boolean; error?: string };
	  }
	| {
			type: "append_builtin_result";
			result: { reqId: number; ok: boolean; error?: string };
	  }
	| {
			type: "clone_provider_result";
			result: { reqId: number; ok: boolean; config?: UiProviderConfig; configs?: UiProviderConfig[]; error?: string };
	  }
	| { type: "scm_data"; data: ServerMessage }
	| {
			type: "file_search_result";
			result: {
				reqId: number;
				ok: boolean;
				results: FileSearchResult[];
				truncated?: boolean;
			};
	  }
	| {
			type: "session_search_result";
			result: {
				reqId: number;
				ok: boolean;
				results: SessionSearchResult[];
			};
	  }
	| { type: "scm_changed" }
	| { type: "install_result"; result: { ok: boolean; detail: string } }
	| {
			type: "path_completions";
			completions: { name: string; path: string; type: "dir" | "file" }[];
	  }
	| { type: "widgets"; widgets: { key: string; lines: string[] }[] }
	| { type: "statuses"; statuses: { key: string; text: string | undefined }[] }
	| {
			type: "dialog";
			dialog: {
				id: number;
				kind: "select" | "confirm" | "input";
				title: string;
				args: unknown[];
			} | null;
	  }
	| {
			type: "question";
			question: UiPendingQuestion | null;
	  }
	| {
			type: "tool_approval";
			approval: UiToolApproval | null;
	  }
	| {
			type: "remote_question";
			question: {
				owner: string;
				convId: string;
				id: string;
				questions: UiQuestion[];
				conversationTitle?: string;
			} | null;
	  }
	| { type: "commands"; commands: CommandDef[]; path: string }
	| { type: "slash_commands"; commands: SlashCommandInfo[] }
	| { type: "terminal_add"; meta: TerminalMeta }
	| { type: "terminal_remove"; id: string }
	| { type: "terminal_exit"; conversationId?: string; terminalId: string; exitCode: number | null }
	| { type: "terminal_restart"; terminalId: string }
	| { type: "terminal_list"; conversationId?: string; terminals: TerminalInfo[] }
	| { type: "terminal_active"; id: string }
	| { type: "goal_status"; status: GoalStatus }
	| { type: "settings"; settings: UiSettingsState }
	| { type: "lsp_availability"; reqId: number; cwd: string; status: "available" | "missing" | "error" }
	| { type: "bg_servers"; servers: BgServer[] }
	| { type: "scheduler_tasks"; tasks: SchedulerTaskView[] }
	| { type: "collab_snapshot"; snap: CollabProjectSnapshot }
	| { type: "collab_stale"; projectCwd?: string }
	| {
			type: "collab_update";
			projectCwd: string;
			baseRevision: number;
			revision: number;
			link?: CollabLink;
			removedLinkId?: string;
			task?: CollabTaskSummary;
			awaits?: CollabAwait[];
			parentEnabled?: { parentSessionId: string; enabled: boolean };
	  }
	| { type: "plugins"; plugins: UiPluginInfo[]; epoch: number }
	| { type: "mcp_servers"; servers: UiMcpServerInfo[]; configPath: string }
	/** 插件目录授权表（服务端推）。 */
	| { type: "plugin_grants"; grants: { pluginId: string; paths: string[] }[] }
	/** 插件能力授权表（服务端推；session 授权只在本次运行有效）。 */
	| {
			type: "plugin_permissions";
			grants: {
				pluginId: string;
				family: "net" | "llm";
				hosts?: string[];
				models?: string[];
				reason?: string;
				grantedAt: number;
				session?: boolean;
			}[];
	  }
	/** 插件请求能力授权（等用户答复；答复/超时后服务端推 resolved，本地移除）。 */
	| {
			type: "plugin_permission_request";
			req: {
				id: string;
				pluginId: string;
				family: "net" | "llm";
				hosts?: string[];
				models?: string[];
				reason?: string;
			};
	  }
	| { type: "plugin_permission_resolved"; id: string }
	/** 插件请求访问某个目录（等用户答复；答复后本地移除）。 */
	| { type: "plugin_path_request"; req: { id: string; pluginId: string; path: string; reason?: string } }
	| { type: "plugin_path_resolved"; id: string }
	| { type: "agent_presets"; presets: UiAgentPreset[]; defaultPreset: string }
	| { type: "permission_presets"; options: PermissionOption[]; defaultPreset: string }
	| { type: "host_metrics"; metrics: UiHostMetrics };

const MAX_TERM_BUFFER = 200_000;

/** Initial (inactive) goal status before the server pushes the first one. */
const DEFAULT_GOAL: GoalStatus = {
	conversationId: null,
	goal: null,
	reviewModel: null,
	maxRounds: 3,
	locked: true,
	reviewing: false,
	round: 0,
	status: "",
	verdict: "pending",
	wizard: {
		active: false,
		draft: "",
		model: null,
		step: 0,
		maxSteps: 6,
		status: "",
	},
};

/**
 * Bridges terminal output from the socket to live xterm instances. Output for
 * a terminal whose component isn't mounted yet (or that this tab doesn't know
 * about) is buffered (capped) so nothing is lost during mount/reconnect.
 */
interface TerminalWriter {
	write: (data: string) => void;
	dispose: () => void;
}

function makeTerminalBridge() {
	/** Multiple writers may subscribe to the same (conversation, terminal) pair —
	 *  e.g. the SCM panel's hidden query terminal parses output through its own
	 *  writer while a (hidden) xterm instance may also be registered for it.
	 *  A Set keeps them all: later registrations no longer shadow earlier ones. */
	const writers = new Map<string, Set<TerminalWriter>>();
	const buffers = new Map<string, string>();
	const key = (conversationId: string, terminalId: string) => `${conversationId}:${terminalId}`;
	return {
		write(conversationId: string, terminalId: string, data: string): void {
			const writerKey = key(conversationId, terminalId);
			const set = writers.get(writerKey);
			if (set && set.size > 0) {
				for (const w of set) {
					try {
						w.write(data);
					} catch {
						// best effort
					}
				}
				return;
			}
			const prev = buffers.get(writerKey) ?? "";
			const next = prev.length + data.length > MAX_TERM_BUFFER ? data : prev + data;
			buffers.set(writerKey, next);
		},
		/** Register a writer (xterm instance / output parser); flushes buffered
		 *  output to the new subscriber. Returns an unregister fn. */
		register(conversationId: string, terminalId: string, writer: TerminalWriter): () => void {
			const writerKey = key(conversationId, terminalId);
			let set = writers.get(writerKey);
			if (!set) {
				set = new Set();
				writers.set(writerKey, set);
			}
			set.add(writer);
			const buffered = buffers.get(writerKey);
			if (buffered) {
				try {
					writer.write(buffered);
				} catch {
					// best effort
				}
				buffers.delete(writerKey);
			}
			return () => {
				const s = writers.get(writerKey);
				if (s) {
					s.delete(writer);
					if (s.size === 0) writers.delete(writerKey);
				}
				buffers.delete(writerKey);
			};
		},
		clear(): void {
			writers.clear();
			buffers.clear();
		},
	};
}

export function chatReducer(state: ChatState, action: Action): ChatState {
	switch (action.type) {
		case "status":
			return {
				...state,
				status: action.status,
				// A new socket is not ready until its hello/ready round-trip completes.
				ready: action.status === "open" ? state.ready : false,
				// PTYs are conversation-owned and survive socket reconnects. Clear only
				// the browser views so xterm writers remount when the server replays them.
				terminals: action.status === "closed" ? [] : state.terminals,
				hostMetrics: action.status === "closed" ? null : state.hostMetrics,
				// Connection loss cancels in-flight click feedback; confirmed state stays.
				pendingSessionPath: action.status === "closed" ? null : state.pendingSessionPath,
				pendingConversationId: action.status === "closed" ? null : state.pendingConversationId,
			};
		case "switch_begin":
			return {
				...state,
				pendingSessionPath: action.kind === "session" ? action.target : null,
				pendingConversationId: action.kind === "conversation" ? action.target : null,
				switchRequestId: action.requestId,
			};
		case "host_metrics":
			return {
				...state,
				hostMetrics: action.metrics,
			};
		case "ready":
			return {
				...state,
				serverVersion: action.serverVersion,
				appVersion: action.appVersion,
				tabs: action.tabs,
				ready: true,
				// Old page + new server (or the reverse) after an in-place update:
				// WS handling on either side may be stale — banner asks for refresh.
				protocolMismatch: action.protocolVersion !== undefined && action.protocolVersion !== PROTOCOL_VERSION,
			};
		case "snapshot": {
			const ack = action.switchAck;
			// 服务端按顺序处理导航；较早请求的快照不得覆盖最新请求的等待态。
			if (ack && ack.requestId < state.switchRequestId) return state;
			let pendingSessionPath = state.pendingSessionPath;
			let pendingConversationId = state.pendingConversationId;
			if (ack) {
				pendingSessionPath = null;
				pendingConversationId = null;
			} else {
				if (pendingSessionPath && action.state.sessionFile === pendingSessionPath) pendingSessionPath = null;
				if (pendingConversationId && action.state.conversationId === pendingConversationId)
					pendingConversationId = null;
			}
			return {
				...state,
				ready: true,
				state: action.state,
				approval: action.state.pendingApproval ?? null,
				activeConversationId: action.state.conversationId,
				pendingSessionPath,
				pendingConversationId,
				tools: pruneToolState(state.tools, action.state.conversationId, action.state.messages),
			};
		}
		case "snapshot_delta": {
			// Incremental checkpoint from the server. Apply ONLY when it chains
			// cleanly onto our current rev; a mismatch (dropped message under
			// backpressure, stale tab) is ignored here — the ws handler schedules
			// a get_state resync. Immutable merge: appended messages extend the
			// array (element references preserved → React memo keeps working);
			// light fields replace wholesale.
			const ui = state.state;
			const d = action;
			if (!ui || ui.conversationId !== d.conversationId || ui.rev !== d.baseRev) return state;
			const merged: UiState = {
				...ui,
				...d.state,
				messages: d.appended.length > 0 ? [...ui.messages, ...d.appended] : ui.messages,
			};
			return {
				...state,
				ready: true,
				state: merged,
				approval: merged.pendingApproval !== undefined ? (merged.pendingApproval ?? null) : state.approval,
				activeConversationId: merged.conversationId,
				tools: pruneToolState(state.tools, d.conversationId, d.appended),
			};
		}
		case "tool_approval":
			return { ...state, approval: action.approval };
		case "tool_delta":
		case "tool_status": {
			const tools = recordToolEvent(state.tools, state.state, action);
			return tools === state.tools ? state : { ...state, tools };
		}
		case "message_delta": {
			const ui = state.state;
			// Server only streams the active conversation, but filter defensively:
			// a late delta for another conversation must not clobber this view.
			if (!ui || ui.conversationId !== action.msg.conversationId) return state;
			// applyMessageDelta is pure/immutable (StrictMode double-invokes reducers).
			return { ...state, state: applyMessageDelta(ui, action.msg) };
		}
		case "notice":
			return { ...state, notices: [...state.notices, action.notice].slice(-6) };
		case "dismiss_notice":
			return {
				...state,
				notices: state.notices.filter((n) => n.id !== action.id),
			};
		case "sessions":
		case "project_sessions":
			// 旧服务端的 sessions 不带项目键，不能推断归属。展开项目另有 project_sessions。
			if (!action.path) return state;
			return {
				...state,
				projectSessions: { ...state.projectSessions, [normalizeCollabCwd(action.path)]: action.sessions },
			};
		case "archived_sessions":
			return { ...state, archivedSessions: action.sessions };
		case "pinned_sessions":
			return { ...state, pinnedSessions: action.sessions };
		case "conversations": {
			const tools = new Map(state.tools);
			for (const id of tools.keys()) {
				if (id !== action.activeId && !action.conversations.some((c) => c.id === id)) tools.delete(id);
			}
			// 切换请求等待确认期间保留原确认会话，避免列表广播先行改掉选中态。
			const switching = state.pendingSessionPath !== null || state.pendingConversationId !== null;
			return {
				...state,
				tools,
				conversations: action.conversations,
				elsewhere: action.elsewhere ?? [],
				activeConversationId: switching ? state.activeConversationId : action.activeId,
			};
		}
		case "projects":
			return { ...state, projects: action.projects };
		case "projects_reorder":
			return { ...state, projects: applyProjectOrder(state.projects, action.paths) };
		case "files":
			return { ...state, files: action.files };
		case "file_changed":
			return { ...state, fileChanged: { path: action.path } };
		case "file_content":
			return { ...state, fileContent: action.content };
		case "models":
			return { ...state, models: action.models, modelsLoading: action.loading };
		case "models_config":
			return { ...state, modelsConfig: action.providers };
		case "providers_status":
			return { ...state, providers: action.providers };
		case "provider_keys":
			return { ...state, providerKeys: action.keys };
		case "default_model":
			return { ...state, defaultModel: action.modelId };
		case "provider_oauth": {
			const oauth = reduceProviderOAuthState(
				{ flows: state.providerOAuthFlows, results: state.providerOAuthResults },
				action.message,
			);
			return { ...state, providerOAuthFlows: oauth.flows, providerOAuthResults: oauth.results };
		}
		case "fetch_models_result":
			return { ...state, fetchModelsResult: action.result };
		case "test_model_connection_result":
			return { ...state, testModelConnectionResult: action.result };
		case "refresh_provider_result":
			return { ...state, refreshProviderResult: action.result };
		case "refresh_builtin_result":
			return { ...state, refreshBuiltinResult: action.result };
		case "append_builtin_result":
			return { ...state, appendBuiltinResult: action.result };
		case "clone_provider_result":
			return { ...state, cloneProviderResult: action.result };
		case "install_result":
			return { ...state, installResult: action.result };
		case "scm_data":
			return { ...state, scmData: action.data };
		case "file_search_result":
			return { ...state, fileSearch: action.result };
		case "session_search_result":
			return { ...state, sessionSearch: action.result };
		case "scm_changed":
			return { ...state, scmDirty: state.scmDirty + 1 };
		case "path_completions":
			return { ...state, pathCompletions: action.completions };
		case "widgets":
			return { ...state, widgets: action.widgets };
		case "statuses":
			return { ...state, statuses: action.statuses };
		case "dialog":
			return { ...state, dialog: action.dialog };
		case "question":
			return { ...state, question: action.question };
		case "remote_question":
			return { ...state, remoteQuestion: action.question };
		case "commands":
			return {
				...state,
				commands: action.commands,
				commandsPath: action.path,
			};
		case "slash_commands":
			return { ...state, slashCommands: action.commands };
		case "goal_status":
			return { ...state, goal: action.status };
		case "settings":
			return { ...state, settings: action.settings };
		case "lsp_availability":
			// 乱序旧响应不得覆盖已匹配的更新结果（reqId 跨挂载单调递增）。
			if (state.lspAvailability && state.lspAvailability.reqId > action.reqId) return state;
			return { ...state, lspAvailability: action };
		case "bg_servers":
			return { ...state, bgServers: action.servers };
		case "scheduler_tasks":
			return { ...state, schedulerTasks: action.tasks };
		case "collab_stale": {
			const collab = { ...state.collab };
			for (const key of action.projectCwd ? [action.projectCwd] : Object.keys(collab)) {
				if (collab[key]) collab[key] = { ...collab[key], enabledParentIds: undefined };
			}
			return { ...state, collab };
		}
		case "collab_snapshot": {
			const snap = action.snap;
			const key = normalizeCollabCwd(snap.projectCwd);
			return {
				...state,
				collab: {
					...state.collab,
					[key]: {
						revision: snap.revision,
						links: snap.links,
						tasks: snap.tasks,
						awaits: snap.awaits ?? [],
						enabledParentIds: snap.enabledParentIds ?? [],
					},
				},
			};
		}
		case "collab_update": {
			const key = normalizeCollabCwd(action.projectCwd);
			const cur = state.collab[key];
			if (!cur) return state;
			if (action.revision <= cur.revision) return state; // stale incremental
			if (action.baseRevision !== cur.revision) return state; // gap: keep last snapshot
			let enabledParentIds = cur.enabledParentIds ?? [];
			if (action.parentEnabled) {
				enabledParentIds = enabledParentIds.filter((id) => id !== action.parentEnabled!.parentSessionId);
				if (action.parentEnabled.enabled) enabledParentIds.push(action.parentEnabled.parentSessionId);
			}
			let links = cur.links;
			if (action.removedLinkId) links = links.filter((l) => l.linkId !== action.removedLinkId);
			if (action.link) {
				const idx = links.findIndex((l) => l.linkId === action.link!.linkId);
				links =
					idx >= 0 ? links.map((l) => (l.linkId === action.link!.linkId ? action.link! : l)) : [...links, action.link];
			}
			let tasks = cur.tasks;
			if (action.task) {
				const idx = tasks.findIndex((t) => t.taskId === action.task!.taskId);
				tasks =
					idx >= 0 ? tasks.map((t) => (t.taskId === action.task!.taskId ? action.task! : t)) : [...tasks, action.task];
			}
			return {
				...state,
				collab: {
					...state.collab,
					[key]: { revision: action.revision, links, tasks, awaits: action.awaits ?? cur.awaits, enabledParentIds },
				},
			};
		}
		case "plugins":
			return { ...state, plugins: action.plugins, pluginsEpoch: action.epoch };
		case "mcp_servers":
			return { ...state, mcpServers: action.servers, mcpConfigPath: action.configPath };
		case "plugin_grants":
			return { ...state, pluginGrants: action.grants };
		case "plugin_permissions":
			return { ...state, pluginPermissions: action.grants };
		case "plugin_path_request":
			return {
				...state,
				pathRequests: [...state.pathRequests.filter((r) => r.id !== action.req.id), action.req],
			};
		case "plugin_path_resolved":
			return { ...state, pathRequests: state.pathRequests.filter((r) => r.id !== action.id) };
		case "plugin_permission_request":
			return {
				...state,
				permRequests: [...state.permRequests.filter((r) => r.id !== action.req.id), action.req],
			};
		case "plugin_permission_resolved":
			return { ...state, permRequests: state.permRequests.filter((r) => r.id !== action.id) };
		case "agent_presets":
			return { ...state, agentPresets: { presets: action.presets, defaultPreset: action.defaultPreset } };
		case "permission_presets":
			return { ...state, permissionPresets: { options: action.options, defaultPreset: action.defaultPreset } };
		case "terminal_add":
			return { ...state, terminals: [...state.terminals, action.meta] };
		case "terminal_remove":
			return {
				...state,
				terminals: state.terminals.filter((t) => t.id !== action.id),
			};
		case "terminal_exit":
			if (
				action.conversationId &&
				(state.activeConversationId || state.state?.conversationId) &&
				action.conversationId !== (state.activeConversationId || state.state?.conversationId)
			)
				return state;
			return {
				...state,
				terminals: state.terminals.map((t) =>
					t.id === action.terminalId ? { ...t, running: false, exitCode: action.exitCode } : t,
				),
			};
		case "terminal_restart":
			// The command is re-running in the same tab (server restarted the PTY).
			return {
				...state,
				terminals: state.terminals.map((t) =>
					t.id === action.terminalId ? { ...t, running: true, exitCode: null } : t,
				),
			};
		case "terminal_list":
			if (
				action.conversationId &&
				(state.activeConversationId || state.state?.conversationId) &&
				action.conversationId !== (state.activeConversationId || state.state?.conversationId)
			) {
				return state;
			}
			return {
				...state,
				terminals: action.terminals.map((terminal) => ({
					...terminal,
					conversationId: action.conversationId ?? state.state?.conversationId ?? "",
				})),
			};
		case "terminal_active":
			return { ...state, terminalActiveId: action.id };
		default:
			return state;
	}
}

const CLIENT_ID_KEY = "pi-web-client-id";
let cachedClientId: string | null = null;

/**
 * 客户端标识 —— **每标签页独立**（sessionStorage 而非 localStorage）。
 *
 * 曾用 localStorage：同源所有标签页共享同一 clientId，后端把它们挂到同一个
 * ClientSession 上互为镜像——B 标签页切换对话会同步切走 A 页、甚至把 A 页
 * 正在输出的 agent 强制中断且状态持久化（issue #10）。改为 sessionStorage 后
 * 新开标签页即新客户端；刷新本页仍保留同一 id，client-state（最近项目等）不丢。
 */
export function getClientId(): string {
	if (cachedClientId) return cachedClientId;
	let id: string | null = null;
	try {
		id = sessionStorage.getItem(CLIENT_ID_KEY);
		if (!id) {
			id = randomUuid();
			sessionStorage.setItem(CLIENT_ID_KEY, id);
		}
	} catch {
		// storage 不可用（隐私模式等）：退化为页面生命周期内的一次性 id
		id = id ?? randomUuid();
	}
	cachedClientId = id;
	return id;
}

/**
 * 上次成功工作目录（localStorage，跨浏览器重启记忆）——解决「每次打开浏览器都
 * 回默认目录」：clientId 在 sessionStorage（每标签页独立，issue #10），浏览器
 * 整个关闭后 sessionStorage 清空 → 新 clientId 在服务端 client-state 里查不到
 *  lastCwd → 落回默认目录。这里用 localStorage 单独记住最近一次成功的工作目录
 * （只存一个路径字符串，不涉及客户端身份），首帧快照时若服务端落在其他目录则
 * 补发 set_cwd 切回。
 */
const LAST_CWD_KEY = "pi-web-last-cwd";

/** Read the last-used working directory remembered across browser restarts. */
export function readLastCwd(): string | null {
	try {
		return localStorage.getItem(LAST_CWD_KEY);
	} catch {
		return null;
	}
}

function writeLastCwd(cwd: string): void {
	try {
		localStorage.setItem(LAST_CWD_KEY, cwd);
	} catch {
		/* storage 不可用（隐私模式等）：忽略，仅本次会话生效 */
	}
}

/** Resolve the WebSocket URL: same host when served by the backend, or the Vite proxy in dev. */
function wsUrl(): string {
	const proto = location.protocol === "https:" ? "wss:" : "ws:";
	// appUrl 补应用根前缀：子路径反代（/pi/）下 WS 也必须走 /pi/ws。
	return withToken(`${proto}//${location.host}${appUrl("/ws")}`);
}

export function initialChatState(): ChatState {
	return {
		status: "connecting",
		ready: false,
		state: null,
		hostMetrics: null,
		tools: new Map(),
		notices: [],
		projectSessions: {},
		archivedSessions: [],
		pinnedSessions: [],
		conversations: [],
		elsewhere: [],
		activeConversationId: "",
		pendingSessionPath: null,
		pendingConversationId: null,
		switchRequestId: 0,
		projects: [],
		files: null,

		fileChanged: null,
		fileContent: null,
		models: [],
		modelsLoading: false,
		modelsConfig: [],
		providers: [],
		providerKeys: {},
		defaultModel: null,
		providerOAuthFlows: [],
		providerOAuthResults: initialProviderOAuthState().results,
		installResult: null,
		pathCompletions: [],
		widgets: [],
		statuses: [],
		dialog: null,
		approval: null,
		question: null,
		remoteQuestion: null,
		commands: [],
		commandsPath: "",
		slashCommands: [],
		terminals: [],
		terminalActiveId: null,
		goal: DEFAULT_GOAL,
		bgServers: [],
		schedulerTasks: [],
		collab: {},
		settings: null,
		lspAvailability: null,
		fetchModelsResult: null,
		testModelConnectionResult: null,
		refreshProviderResult: null,
		refreshBuiltinResult: null,
		appendBuiltinResult: null,
		cloneProviderResult: null,
		scmData: null,
		fileSearch: null,
		sessionSearch: null,
		scmDirty: 0,
		plugins: [],
		pluginsEpoch: 0,
		mcpServers: [],
		mcpConfigPath: "",
		pluginGrants: [],
		pluginPermissions: [],
		pathRequests: [],
		permRequests: [],
		agentPresets: null,
		permissionPresets: null,
		protocolMismatch: false,
	};
}

export function useChat() {
	const [chat, dispatch] = useReducer(chatReducer, undefined, initialChatState);
	const chatRef = useRef(chat);
	chatRef.current = chat;
	const wsRef = useRef<WebSocket | null>(null);
	/** Terminal output bridge (writers keyed by terminalId). */
	const bridgeRef = useRef(makeTerminalBridge());
	/** Reconnect backoff counter — ref so it never causes re-renders. */
	const retryRef = useRef(0);
	/** Pending reconnect timer. */
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** False once the hook is unmounted/cleaned up — stops stale onclose handlers from reconnecting. */
	const aliveRef = useRef(true);
	/** Last time any server message arrived — used to detect half-open connections. */
	const lastBeatRef = useRef(0);
	const noticeId = useRef(0);
	/** Last delta seq seen per conversation (message_delta + tool_delta share
	 *  one per-conversation sequence) — a gap on the ACTIVE conversation
	 *  triggers a one-shot get_state resync; background conversations converge
	 *  via snapshot when switched to. */
	const lastDeltaSeqRef = useRef<Map<string, number>>(new Map());
	const resyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** Monotonic switch request id for server ordering + client stale-ack filtering. */
	const switchReqRef = useRef(0);
	/** 进行中的项目排序请求：count = 已发出尚未收到 projects 确认的次数；
	 *  expectedPaths = 最后一次拖动后的本地乐观顺序（用于识别并忽略较旧的确认）。 */
	const projectReorderPendingRef = useRef<{ count: number; expectedPaths: string[] } | null>(null);
	/** Image ref expiry resync guard: at most one automatic get_state per stale
	 * ref per connection/conversation (prevents expired-ref resync loops). */
	const imageResyncRef = useRef<{ conversationId: string; refs: Set<string> }>({
		conversationId: "",
		refs: new Set(),
	});

	/** 跨重启工作目录记忆：restoreRef 只允许首帧快照发起一次恢复；lastCwdRef
	 *  避免对同一目录重复写 localStorage。 */
	const restoreRef = useRef(false);
	const lastCwdRef = useRef<string | null>(null);

	/** 已作答/取消的问卷 id —— 在途旧快照不得把已答过的问卷重新弹出来。
	 *  id 全局单调递增（服务端 questionSeq / 时间戳），保留少量历史即可。 */
	const answeredQuestionsRef = useRef<Set<string>>(new Set());
	/** 当前问卷面板的来源：live = question_pending 即时通道弹出；snapshot = 由快照
	 *  恢复（重连/刷新）。在同一会话内，只有 snapshot 来源的才接受快照收起（切换会话
	 *  时无论来源一律收起，见 resolvePendingQuestion 规则 2）。 */
	const questionSourceRef = useRef<QuestionSource>("live");

	/** Debounced authoritative resync: get_state always returns a FULL snapshot.
	 *  Shared by delta-seq gap detection and snapshot_delta rev mismatch. */
	const scheduleResync = (): void => {
		if (resyncTimerRef.current) return;
		resyncTimerRef.current = setTimeout(() => {
			resyncTimerRef.current = null;
			const ws = wsRef.current;
			if (ws && ws.readyState === WebSocket.OPEN)
				ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
		}, 300);
	};

	const collabResyncRef = useRef(new Map<string, number>());
	/** Request one authoritative collaboration snapshot for a project (deduped). */
	const requestCollabSnapshot = (projectCwd: string): void => {
		const key = normalizeCollabCwd(projectCwd);
		const now = Date.now();
		if (now - (collabResyncRef.current.get(key) ?? 0) < 1500) return;
		collabResyncRef.current.set(key, now);
		const ws = wsRef.current;
		if (!ws || ws.readyState !== WebSocket.OPEN) return;
		ws.send(
			JSON.stringify({
				type: "collab_command",
				requestId: `resync-${key}-${now}`,
				command: { kind: "snapshot", projectCwd: key },
			} satisfies ClientMessage),
		);
	};

	const noteDeltaSeq = (conversationId: string, seq: number): void => {
		const map = lastDeltaSeqRef.current;
		const last = map.get(conversationId);
		if (last !== undefined && seq !== last + 1) {
			const c = chatRef.current;
			const active = c.activeConversationId || c.state?.conversationId;
			if (conversationId === active) {
				// Missed deltas (should not happen on a healthy WS) — resync via a
				// debounced get_state; keep patching meanwhile (the next snapshot
				// reconciles any drift).
				scheduleResync();
			}
		}
		map.set(conversationId, seq);
	};

	const pushNotice = useCallback((level: Notice["level"], text: string) => {
		const id = ++noticeId.current;
		dispatch({ type: "notice", notice: { id, level, text } });
		// 自动消失计时由通知组件（NoticeToast）管理：悬浮暂停、移开继续。
	}, []);

	const send = useCallback((msg: ClientMessage) => {
		const ws = wsRef.current;
		if (ws && ws.readyState === WebSocket.OPEN) {
			// 切换确认前不把输入投到旧/新任一未确认会话，避免串会话。
			const switching = chatRef.current.pendingSessionPath !== null || chatRef.current.pendingConversationId !== null;
			if (
				switching &&
				((msg.type === "collab_command" && msg.command.kind === "send_results") ||
					msg.type === "prompt" ||
					msg.type === "new_task" ||
					msg.type === "edit_message")
			) {
				return false;
			}
			let outgoing: ClientMessage = msg;
			if (msg.type === "switch_session" || msg.type === "switch_conversation") {
				const requestId = ++switchReqRef.current;
				outgoing = msg.type === "switch_session" ? { ...msg, requestId } : { ...msg, requestId };
				dispatch({
					type: "switch_begin",
					requestId,
					kind: msg.type === "switch_session" ? "session" : "conversation",
					target: msg.type === "switch_session" ? msg.path || msg.sessionId || "" : msg.id,
				});
			}
			if (msg.type === "reorder_projects" && Array.isArray(msg.paths)) {
				// 乐观更新：松手立即重排；等服务器 projects 消息确认（失败时服务端回推旧序 + 错误提示）。
				const expected = applyProjectOrder(chatRef.current.projects, msg.paths).map((p) => p.path);
				const pending = projectReorderPendingRef.current;
				projectReorderPendingRef.current = { count: (pending?.count ?? 0) + 1, expectedPaths: expected };
				dispatch({ type: "projects_reorder", paths: msg.paths });
			}
			outgoing = instrumentSwitchMessage(outgoing);
			ws.send(JSON.stringify(outgoing));
			// 提交/取消模型提问后立即收起对话框：服务端只 resolve 模型侧 Promise，
			// 不会发任何回执清除前端面板（否则会出现“回答后不消失、取消无效”）。
			// 模型再次 ask_user_question 时会重新 question_pending，面板自动回来。
			if (msg.type === "question_answer") {
				if (msg.owner) {
					// 跨页作答：只收跨页对话框。id 是对方会话作用域，绝不进 answered
					// 集合 —— 否则会误杀本会话未来同号问卷（两边计数器都从 q1 起）。
					const cur = chatRef.current.remoteQuestion;
					if (cur && cur.id === msg.id) dispatch({ type: "remote_question", question: null });
				} else {
					// 记住这个 id：快照恢复时跳过它（回答消息与快照在途时会交错，服务端
					// 删除 pending 之前生成的快照仍带着这张问卷）。
					answeredQuestionsRef.current.add(msg.id);
					if (answeredQuestionsRef.current.size > 64) {
						const oldest = answeredQuestionsRef.current.values().next().value;
						if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
					}
					questionSourceRef.current = "live";
					dispatch({ type: "question", question: null });
				}
			}
			return true;
		}
		return false;
	}, []);

	/** 快照里的待答问卷 → 恢复/收起对话框（页面刷新、WS 重连、新标签页）。
	 *
	 *  为什么需要它：question_pending 是即时通道，只推给「提问那一刻在线」的连接；
	 *  刷新/重连后前端拿不到那条历史消息，而服务端还在阻塞等人回答——问卷就从眼前
	 *  消失（QuestionDialog 无入口）。快照是权威态，据此把面板补回来。
	 *  判定规则（含三条边界）全在纯函数 resolvePendingQuestion。 */
	const syncPendingQuestion = useCallback((p: UiPendingQuestion | null | undefined, activeConversationId: string) => {
		const decision = resolvePendingQuestion({
			current: chatRef.current.question,
			source: questionSourceRef.current,
			snapshot: p,
			answered: answeredQuestionsRef.current,
			activeConversationId,
		});
		if (!decision.changed) return;
		questionSourceRef.current = decision.source;
		dispatch({ type: "question", question: decision.question });
	}, []);

	// 装配全局发送器（web/src/app-globals.ts 的 appSend）：**在 render 期间**赋值，不用 effect。
	// 子组件的 effect 先于父组件跑，若放到 effect 里装配，那些「挂载即发请求」的弹窗
	// （PiSetupModal / ModelConfigModal / TerminalPanel …）会在 appSend 还是空的时候发消息，
	// 静默丢包。send 是 useCallback([]) 的稳定引用，重复赋值无副作用（StrictMode 双渲染亦然）。
	setAppSend(send);

	/** Stable across renders — the reconnect loop lives entirely inside this closure. */
	const connect = useCallback(() => {
		if (!aliveRef.current) return;
		dispatch({ type: "status", status: "connecting" });
		const ws = new WebSocket(wsUrl());
		// Socket messages can arrive before React commits the previous update.
		// Track the accepted revision synchronously, per connection.
		const collabRevisions = new Map<string, number>();
		collabResyncRef.current.clear();
		wsRef.current = ws;

		ws.onopen = () => {
			if (wsRef.current !== ws) return; // stale socket
			projectReorderPendingRef.current = null;
			imageResyncRef.current = { conversationId: "", refs: new Set() };
			imageStore.beginConnection();
			dispatch({ type: "status", status: "open" });
			retryRef.current = 0;
			lastBeatRef.current = Date.now();
			ws.send(
				JSON.stringify({
					type: "hello",
					clientId: getClientId(),
					// UI language report (issue #91): server persists it per
					// client and uses it for tool return values / AI prompts.
					locale: readUiLocale(),
					// Optional capability marker: server answers ready.imageRefs and
					// sends reference-form snapshots only after confirming it.
					imageRefs: true,
				} satisfies ClientMessage),
			);
		};

		ws.onmessage = (ev) => {
			if (wsRef.current !== ws) return; // stale socket
			lastBeatRef.current = Date.now(); // any traffic proves the connection is alive
			let msg: ServerMessage;
			const rawData = typeof ev.data === "string" ? ev.data : String(ev.data);
			try {
				msg = JSON.parse(rawData) as ServerMessage;
			} catch {
				return;
			}
			switch (msg.type) {
				case "ready": {
					// Stale-build self-reload: the server reports the on-disk bundle
					// hash. Ours is baked in at build time. Mismatch = rebuilt since
					// this page loaded → reload once for the fresh bundle.
					// Loop guard: stamp sessionStorage BEFORE reloading — the fresh
					// page sees the same server hash, finds the stamp, and stops.
					// The stamp is per-build-id, so the NEXT rebuild reloads again.
					// Dev-server (Vite :5173) has no baked id — never reload there.
					const mine = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "";
					// Always reload a stale bundle after a server rebuild.
					if (msg.buildId && mine && msg.buildId !== mine) {
						const key = `ccui-reloaded-${msg.buildId}`;
						if (!sessionStorage.getItem(key)) {
							sessionStorage.setItem(key, "1");
							location.reload();
							return;
						}
					}
					// 全局运行态（tabs / 版本号）在这里落一次：
					// 同步于 dispatch 之前，等 React 因为新状态重渲染时，读全局的组件
					// 已经拿到正确值（不会闪一帧 pi）。详见 web/src/app-globals.ts。
					setAppGlobals({
						tabs: msg.tabs,
						appVersion: msg.appVersion,
						serverVersion: msg.serverVersion,
					});
					imageStore.configureTransport(send, msg.imageRefs === true);
					dispatch(msg);
					// Reconnect/attach: clear answered questions cache and stale dialog so
					// freshly started server runs don't collide on restarted question counters (e.g. q-1).
					dispatch({ type: "collab_stale" });
					answeredQuestionsRef.current.clear();
					dispatch({ type: "question", question: null });
					// Ensure a fresh snapshot on (re)connect.
					ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
					// Sessions + recent projects are LAZY: LeftPanel requests them
					// when it is actually shown — listing scans every session file
					// on disk (listAll scans ALL projects), too heavy for the
					// connect critical path.
					ws.send(JSON.stringify({ type: "list_files" } satisfies ClientMessage));
					ws.send(JSON.stringify({ type: "list_models" } satisfies ClientMessage));
					ws.send(JSON.stringify({ type: "list_commands" } satisfies ClientMessage));
					ws.send(JSON.stringify({ type: "get_commands" } satisfies ClientMessage));
					break;
				}
				case "snapshot":
					// 旧请求的迟到快照直接丢弃，不标记首屏提交/不触发问卷恢复。
					if (msg.switchAck && msg.switchAck.requestId < chatRef.current.switchRequestId) break;
					// Snapshot is authoritative — delta sequence tracking restarts.
					lastDeltaSeqRef.current = new Map();
					{
						const tracker = imageResyncRef.current;
						if (tracker.conversationId !== msg.state.conversationId) {
							imageResyncRef.current = { conversationId: msg.state.conversationId, refs: new Set() };
						}
					}
					imageStore.setConversation(msg.state.conversationId);
					markSwitchSnapshotReceived(msg.perf, rawData.length, msg.state);
					dispatch(msg);
					// 重连/刷新后从这里把待答问卷恢复出来（见 syncPendingQuestion）。
					syncPendingQuestion(msg.state.pendingQuestion, msg.state.conversationId);
					break;
				case "snapshot_delta": {
					// Gap detection BEFORE dispatch: if this incremental checkpoint
					// doesn't chain onto our current rev (a message was dropped under
					// backpressure, or we're stale), schedule one debounced full resync.
					const cur = chatRef.current.state;
					if (!cur || cur.conversationId !== msg.conversationId || cur.rev !== msg.baseRev) scheduleResync();
					dispatch(msg);
					syncPendingQuestion(msg.state.pendingQuestion, msg.conversationId);
					break;
				}
				case "tool_delta":
					noteDeltaSeq(msg.conversationId, msg.seq);
					dispatch(msg);
					break;
				case "tool_status":
					dispatch(msg);
					break;
				case "message_delta": {
					noteDeltaSeq(msg.conversationId, msg.seq);
					dispatch({ type: "message_delta", msg });
					break;
				}
				case "subagent_handoff": {
					// 收到子代理对等交接事件：快照与 notice 会同步下发，此处作为协同事件分发入口
					break;
				}
				case "notice": {
					const id = ++noticeId.current;
					dispatch({
						type: "notice",
						notice: { id, level: msg.level, text: msg.text, textEn: msg.textEn },
					});
					break;
				}
				case "sessions":
				case "project_sessions":
				case "archived_sessions":
				case "pinned_sessions":
				case "conversations":
					dispatch(msg);
					break;
				case "projects": {
					const pending = projectReorderPendingRef.current;
					if (!pending) {
						dispatch(msg);
						break;
					}
					if (sameProjectOrder(msg.projects, pending.expectedPaths)) {
						// 最新排序已确认：采用服务端权威排列。
						projectReorderPendingRef.current = null;
						dispatch(msg);
					} else if (pending.count > 1) {
						// 连续快速拖动：较早请求的确认（旧顺序）不得覆盖更新的乐观顺序。
						projectReorderPendingRef.current = { ...pending, count: pending.count - 1 };
					} else {
						// 保存失败/无效请求（服务端回推旧顺序）或无关推送：恢复服务端权威排列。
						projectReorderPendingRef.current = null;
						dispatch(msg);
					}
					break;
				}
				case "files":
					dispatch({ type: "files", files: msg });
					break;
				case "file_changed":
					dispatch({ type: "file_changed", path: msg.path });
					break;
				case "file_content":
					dispatch({ type: "file_content", content: msg });
					break;
				case "models":
					dispatch({ type: "models", models: msg.models, loading: false });
					break;
				case "models_config":
					dispatch({ type: "models_config", providers: msg.providers });
					break;
				case "providers_status":
					dispatch({ type: "providers_status", providers: msg.providers });
					break;
				case "provider_keys":
					dispatch({ type: "provider_keys", keys: msg.keys });
					break;
				case "default_model":
					dispatch({ type: "default_model", modelId: msg.modelId });
					break;
				case "provider_oauth_started":
				case "provider_oauth_flows":
				case "provider_oauth_prompt":
				case "provider_oauth_event":
				case "provider_oauth_result":
				case "provider_oauth_logout_result":
					dispatch({ type: "provider_oauth", message: msg });
					break;
				case "fetch_models_result":
					dispatch({
						type: "fetch_models_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							models: msg.models,
							error: msg.error,
						},
					});
					break;
				case "test_model_connection_result":
					dispatch({
						type: "test_model_connection_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							latencyMs: msg.latencyMs,
							error: msg.error,
						},
					});
					break;
				case "refresh_provider_result":
					dispatch({
						type: "refresh_provider_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							added: msg.added,
							total: msg.total,
							error: msg.error,
						},
					});
					break;
				case "refresh_builtin_result":
					dispatch({
						type: "refresh_builtin_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							error: msg.error,
						},
					});
					break;
				case "append_builtin_result":
					dispatch({
						type: "append_builtin_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							error: msg.error,
						},
					});
					break;
				case "clone_provider_result":
					dispatch({
						type: "clone_provider_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							config: msg.config,
							configs: (msg as { configs?: UiProviderConfig[] }).configs,
							error: msg.error,
						},
					});
					break;
				case "scm_data":
					dispatch({ type: "scm_data", data: msg });
					break;
				case "search_files_result":
					dispatch({
						type: "file_search_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							results: msg.results,
							truncated: msg.truncated,
						},
					});
					break;
				case "session_search_results":
					dispatch({
						type: "session_search_result",
						result: {
							reqId: msg.reqId,
							ok: msg.ok,
							results: msg.results,
						},
					});
					break;
				case "scm_changed":
					dispatch({ type: "scm_changed" });
					break;
				case "tool_info":
					receiveToolInfo(msg);
					break;
				case "image_data":
					imageStore.receive(msg);
					break;
				case "image_error": {
					imageStore.receive(msg);
					if (msg.code === "expired") {
						const conv = chatRef.current.state?.conversationId ?? "";
						const tracker = imageResyncRef.current;
						if (tracker.conversationId !== conv) {
							imageResyncRef.current = { conversationId: conv, refs: new Set() };
						}
						const active = imageResyncRef.current;
						if (conv && !active.refs.has(msg.imageRef)) {
							active.refs.add(msg.imageRef);
							scheduleResync();
						}
					}
					break;
				}
				case "heartbeat":
					if (msg.hostMetrics) {
						dispatch({ type: "host_metrics", metrics: msg.hostMetrics });
					}
					break;
				case "install_result":
					dispatch({ type: "install_result", result: msg });
					break;
				case "path_completions":
					dispatch({ type: "path_completions", completions: msg.completions });
					break;
				case "widgets":
					dispatch({ type: "widgets", widgets: msg.widgets });
					break;
				case "statuses":
					dispatch({ type: "statuses", statuses: msg.statuses });
					break;
				case "dialog":
					dispatch({
						type: "dialog",
						dialog: {
							id: msg.id,
							kind: msg.kind,
							title: msg.title,
							args: msg.args,
						},
					});
					break;
				case "dialog_closed":
					dispatch({ type: "dialog", dialog: null });
					break;
				case "question_pending":
					questionSourceRef.current = "live";
					dispatch({
						type: "question",
						question: {
							id: msg.id,
							...(msg.deadline !== undefined ? { deadline: msg.deadline } : {}),
							questions: msg.questions,
							...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
							...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
						},
					});
					break;
				case "tool_approval_pending":
					dispatch({
						type: "tool_approval",
						approval: {
							id: msg.id,
							toolCallId: msg.toolCallId,
							toolName: msg.toolName,
							params: msg.params,
							reason: msg.reason,
							reasonEn: msg.reasonEn,
							...(msg.category ? { category: msg.category } : {}),
							...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
							...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
						},
					});
					break;
				case "tool_approval_resolved":
					dispatch({ type: "tool_approval", approval: null });
					break;
				case "question_retracted": {
					// 问卷被搬走/取消（手动过户到另一会话）：源页面正在展示该 id 即立即收起。
					// 快照为 null 收不掉 live 面板（见 pending-question.ts 规则 3），必须显式撤回；
					// 记入 answered，迟到的旧快照也不会把它复活。
					const cur = chatRef.current.question;
					if (cur && cur.id === msg.id) {
						answeredQuestionsRef.current.add(msg.id);
						if (answeredQuestionsRef.current.size > 64) {
							const oldest = answeredQuestionsRef.current.values().next().value;
							if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
						}
						questionSourceRef.current = "live";
						dispatch({ type: "question", question: null });
					}
					break;
				}
				case "elsewhere_question":
					// 跨页作答预告（peek 的回包）：别处问卷原文直接弹框，提交带 owner
					// 由持有方 resolve。与本地问卷独立共存，id 不进 answered 集合。
					dispatch({
						type: "remote_question",
						question: {
							owner: msg.owner,
							convId: msg.convId,
							id: msg.id,
							questions: msg.questions,
							...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
						},
					});
					break;
				case "page_request": {
					// 模型要操作浏览器里的页面（browser_page 工具）：转给扩展，再把结果回给服务端。
					// 服务端的工具正阻塞等这个 page_response —— 任何一条路径（宿主桥缺失、
					// 扩展没装、页面没授权、动作失败）都必须回一条，否则模型只能等到超时。
					void (async () => {
						const host = (
							window as unknown as {
								__piWebUiHost?: {
									pageCall?: (opts: {
										op: string;
										args?: Record<string, unknown>;
										target?: string;
										timeoutMs?: number;
									}) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
								};
							}
						).__piWebUiHost;
						let res: { ok: boolean; result?: unknown; error?: string };
						if (!host?.pageCall) {
							res = { ok: false, error: "宿主页面桥不可用（页面版本过旧？）—— 刷新本页后再试" };
						} else {
							try {
								res = await host.pageCall({
									op: msg.op,
									...(msg.args === undefined ? {} : { args: msg.args }),
									...(msg.target ? { target: msg.target } : {}),
									timeoutMs: msg.timeoutMs,
								});
							} catch (err) {
								res = { ok: false, error: err instanceof Error ? err.message : String(err) };
							}
						}
						send({
							type: "page_response",
							id: msg.id,
							ok: res.ok === true,
							...(res.ok === true
								? res.result === undefined
									? {}
									: { result: res.result }
								: { error: res.error ?? "页面操作失败" }),
						});
					})();
					break;
				}
				case "terminal_output":
					bridgeRef.current.write(msg.conversationId ?? chatRef.current.activeConversationId, msg.terminalId, msg.data);
					break;
				case "terminal_exit":
					dispatch({
						type: "terminal_exit",
						conversationId: msg.conversationId,
						terminalId: msg.terminalId,
						exitCode: msg.exitCode,
					});
					break;
				case "terminal_list":
					dispatch({
						type: "terminal_list",
						conversationId: msg.conversationId,
						terminals: msg.terminals,
					});
					break;
				case "commands":
					dispatch({
						type: "commands",
						commands: msg.commands,
						path: msg.path,
					});
					break;
				case "slash_commands":
					dispatch({ type: "slash_commands", commands: msg.commands });
					break;
				case "goal_status":
					dispatch({ type: "goal_status", status: msg.status });
					break;
				case "settings_state":
					dispatch({ type: "settings", settings: msg.settings });
					break;
				case "lsp_availability":
					dispatch({ type: "lsp_availability", reqId: msg.reqId, cwd: msg.cwd, status: msg.status });
					break;
				case "bg_servers":
					dispatch({ type: "bg_servers", servers: msg.servers });
					break;
				case "collab_snapshot":
					collabRevisions.set(normalizeCollabCwd(msg.projectCwd), msg.revision);
					collabResyncRef.current.delete(normalizeCollabCwd(msg.projectCwd));
					dispatch({ type: "collab_snapshot", snap: msg });
					break;
				case "collab_update": {
					const key = normalizeCollabCwd(msg.projectCwd);
					const revision = collabRevisions.get(key);
					if (revision === undefined || (msg.revision > revision && msg.baseRevision !== revision)) {
						// Unknown project or revision gap: request one authoritative snapshot
						// instead of silently dropping the change (deduped per project).
						collabRevisions.delete(key);
						dispatch({ type: "collab_stale", projectCwd: key });
						requestCollabSnapshot(key);
						break;
					}
					if (msg.revision <= revision) break;
					collabRevisions.set(key, msg.revision);
					dispatch({
						type: "collab_update",
						projectCwd: key,
						baseRevision: msg.baseRevision,
						revision: msg.revision,
						...(msg.link ? { link: msg.link } : {}),
						...(msg.removedLinkId ? { removedLinkId: msg.removedLinkId } : {}),
						...(msg.task ? { task: msg.task } : {}),
						...(msg.awaits ? { awaits: msg.awaits } : {}),
						...(msg.parentEnabled ? { parentEnabled: msg.parentEnabled } : {}),
					});
					break;
				}
				case "collab_ack":
					handleCollabAck(msg);
					break;
				case "scheduler_tasks":
					dispatch({ type: "scheduler_tasks", tasks: msg.tasks });
					break;
				case "plugins":
					dispatch({ type: "plugins", plugins: msg.plugins, epoch: msg.epoch });
					break;
				case "mcp_servers":
					dispatch({ type: "mcp_servers", servers: msg.servers, configPath: msg.configPath });
					break;
				case "plugin_grants":
					dispatch({ type: "plugin_grants", grants: msg.grants });
					break;
				case "plugin_permissions":
					dispatch({ type: "plugin_permissions", grants: msg.grants });
					break;
				case "plugin_permission_request":
					dispatch({
						type: "plugin_permission_request",
						req: {
							id: msg.id,
							pluginId: msg.pluginId,
							family: msg.family,
							...(msg.hosts ? { hosts: msg.hosts } : {}),
							...(msg.models ? { models: msg.models } : {}),
							...(msg.reason ? { reason: msg.reason } : {}),
						},
					});
					break;
				case "plugin_permission_resolved":
					dispatch({ type: "plugin_permission_resolved", id: msg.id });
					break;
				case "plugin_path_request":
					dispatch({
						type: "plugin_path_request",
						req: {
							id: msg.id,
							pluginId: msg.pluginId,
							path: msg.path,
							...(msg.reason ? { reason: msg.reason } : {}),
						},
					});
					break;
				case "agent_presets":
					dispatch({ type: "agent_presets", presets: msg.presets, defaultPreset: msg.defaultPreset });
					break;
				case "permission_presets":
					dispatch({ type: "permission_presets", options: msg.options, defaultPreset: msg.defaultPreset });
					break;
				case "plugin_data":
					// 宿主保留通道（host.log 按需拉取回包）先拦截：命中即吞掉，只进日志 store。
					if (!ingestPluginLogsData(msg.pluginId, msg.payload)) emitPluginData(msg.pluginId, msg.payload);
					break;
				default:
					break;
			}
		};

		ws.onclose = () => {
			if (wsRef.current === ws) {
				wsRef.current = null;
				clearCollabPending();
			}
			// Terminals died with the server-side PTYs — drop writers/buffers.
			bridgeRef.current.clear();
			// Cleanup closed this socket on purpose — do not reconnect.
			if (!aliveRef.current) return;
			// A newer socket already took over (e.g. a StrictMode remount raced
			// this socket's close) — do not spawn a third connection that would
			// shadow the live one and drop its incoming messages.
			if (wsRef.current && wsRef.current !== ws) return;
			dispatch({ type: "status", status: "closed" });
			imageStore.configureTransport(null, false);
			// Reconnect with exponential backoff (1s → 2s → 4s → … capped at 10s).
			const delay = Math.min(1000 * 2 ** retryRef.current, 10_000);
			retryRef.current += 1;
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				connect();
			}, delay);
		};

		ws.onerror = () => {
			// onclose fires after onerror, triggering reconnect.
			// Do NOT call ws.close() here: it's redundant and causes a browser
			// warning "WebSocket is closed before the connection is established"
			// when the connection is still in CONNECTING state.
		};
	}, []);

	// UI language changes (i18n.tsx setLocale) → report to the server so tool
	// return values / AI prompts follow the UI locale (issue #91). Socket may
	// be mid-reconnect — hello already carries the fresh code on re-open.
	useEffect(() => {
		const onLocale = (ev: Event) => {
			const locale = (ev as CustomEvent<string>).detail ?? readUiLocale();
			if (locale) send({ type: "set_locale", locale });
		};
		window.addEventListener(UI_LOCALE_EVENT, onLocale);
		return () => window.removeEventListener(UI_LOCALE_EVENT, onLocale);
	}, [send]);

	// Mount once; all reconnection is self-contained in `connect`.
	useEffect(() => {
		aliveRef.current = true;
		connect();
		// Watchdog: if no server message arrives for 30s, assume the connection is
		// half-open and force a close, which triggers the normal reconnect path.
		const watchdog = setInterval(() => {
			if (!aliveRef.current) return;
			const ws = wsRef.current;
			if (ws && ws.readyState === WebSocket.OPEN && Date.now() - lastBeatRef.current > 30_000) {
				ws.close();
			}
		}, 5_000);
		return () => {
			aliveRef.current = false;
			clearInterval(watchdog);
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			wsRef.current?.close();
			wsRef.current = null;
		};
	}, [connect]);

	// -- 跨浏览器重启：恢复上次工作目录（localStorage 记忆） ---------------------
	// 服务端按 clientId 记 lastCwd，而 clientId 在 sessionStorage（关浏览器即失），
	// 重启后新 clientId 查不到记录 → 落回默认目录。这里在首帧快照上：若服务端
	// 当前目录 ≠ 记忆目录，补发 set_cwd 切回；此后每次 cwd 变化都写回记忆。
	useEffect(() => {
		const cwd = chat.state?.cwd;
		if (!cwd) return;
		if (!restoreRef.current) {
			restoreRef.current = true;
			const remembered = readLastCwd();
			if (remembered && remembered !== cwd) {
				// 记忆目录存在则服务端切换后会推新快照；不存在则服务端报错通知，
				// 保持默认目录——两种结果都不回写记忆，等用户下次操作再更新。
				send({ type: "set_cwd", path: remembered });
				return;
			}
		}
		if (lastCwdRef.current !== cwd) {
			lastCwdRef.current = cwd;
			writeLastCwd(cwd);
			// Session collaboration: fetch the project snapshot on project switch / reconnect.
			send({ type: "collab_command", requestId: `snap-${Date.now()}`, command: { kind: "snapshot", projectCwd: cwd } });
		}
	}, [chat.state?.cwd, send]);

	// -- 全局镜像：连接态 + 当前工作目录 -----------------------------------------
	// 这三个值整棵树都要（左栏/输入框/右栏/全局搜索/底栏…）且变化频率低，放全局 store
	// 省掉逐层传参（见 web/src/app-globals.ts）。用 effect 单一写入：值就是 reducer
	// 里的真值，不会出现第二个 source of truth；最多晚一帧（对应默认值只会是
	//「未就绪 / 未连接 / 空目录」，用户看不出）。
	useEffect(() => {
		setAppGlobals({
			ready: chat.ready,
			status: chat.status,
			cwd: chat.state?.cwd ?? "",
			// 额外工作区根（多根）与 cwd 同源：右栏文件树用 useAppField("workspaceRoots") 取。
			workspaceRoots: chat.state?.workspaceRoots ?? [],
			// 用户主目录（右栏 🏠）：与 cwd 同源，空串 = 旧服务不提供 → 不渲染 🏠。
			homeDir: chat.state?.homeDir ?? "",
			// 桌面目录（右栏 🖥️）：与 cwd 同源，空串 = 不存在/旧服务 → 不渲染 🖥️。
			desktopDir: chat.state?.desktopDir ?? "",
		});
	}, [
		chat.ready,
		chat.status,
		chat.state?.cwd,
		chat.state?.workspaceRoots,
		chat.state?.homeDir,
		chat.state?.desktopDir,
	]);

	const dismissNotice = useCallback((id: number) => dispatch({ type: "dismiss_notice", id }), []);

	// -- terminal tab management ----------------------------------------------

	const terminalCreate = useCallback((meta: TerminalMeta) => dispatch({ type: "terminal_add", meta }), []);
	const terminalClose = useCallback((id: string) => dispatch({ type: "terminal_remove", id }), []);
	const terminalRestart = useCallback((id: string) => dispatch({ type: "terminal_restart", terminalId: id }), []);

	const terminalSelect = useCallback((id: string) => dispatch({ type: "terminal_active", id }), []);
	const terminalRegister = useCallback(
		(conversationId: string, id: string, writer: TerminalWriter) =>
			bridgeRef.current.register(conversationId, id, writer),
		[],
	);

	const collabRequest = useCallback((command: CollabCommand) => requestCollab(send, command), [send]);

	return {
		chat,
		send,
		collabRequest,
		pushNotice,
		dismissNotice,
		terminal: {
			create: terminalCreate,
			close: terminalClose,
			register: terminalRegister,
			restart: terminalRestart,
			select: terminalSelect,
		},
	};
}
