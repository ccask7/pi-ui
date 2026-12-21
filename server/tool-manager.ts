/**
 * tool-manager.ts — Agent 工具开关的唯一事实源 + 统一出入口（tool_manage）。
 *
 * 背景：工具启用散在 4 种写法里——applyToolGating 只会 terminal_* + edit_soft、
 * “子代理系列”/delegate_task/ask_user_question/markers_list 注册即常驻（无开关）、
 * skills/extensions 走 resourceLoader 过滤（要 reload）、terminalBash 等是行为
 * 分支。本模块只收 **ActiveSet 层**（SDK customTools 经
 * getActiveToolNames/setActiveToolsByName 的启用/禁用，live 生效、无需 reload）；
 * skills/extensions（资源过滤，另一生命周期）与行为开关不进此表。
 *
 * 持久化只有 `ClientSettings.disabledAgentTools: string[]`（禁用的工具名）；
 * 旧的 terminalToolsEnabled/editSoftEnabled/questionnaireEnabled 作为遗留别名
 * 保留（协议兼容），由本模块的 legacy*  helper 双向同步。
 *
 * 纯模块：零 node 依赖（不 import 任何 server 模块），前端可直接 import
 * （vite 构建不断），单测零开销。
 */

import type { UiAgentPreset, PermissionOption } from "./protocol.js";

/** 持久终端工具（定义见 terminals.ts，工具名在此唯一登记）。 */
export const TERMINAL_TOOL_NAMES = [
	"terminal_create",
	"terminal_list",
	"terminal_close",
	"terminal_input",
	"terminal_key",
	"terminal_read",
	"terminal_wait",
] as const;

/** 第一方子代理工具（定义见 subagents.ts，逐个可关）。 */
export const SUBAGENT_TOOL_NAMES = [
	"subagent_spawn",
	"subagent_get_result",
	"subagent_steer",
	"subagent_list",
	"subagent_stop",
	"subagent_wait_all",
	"subagent_templates",
	"subagent_handoff",
] as const;

/** 独立宽松编辑工具（定义见 edit-soft-tool.ts）。 */
export const EDIT_SOFT_TOOL_NAME = "edit_soft";
/** 结构化派单工具（定义见 delegate-task.ts，执行体复用子代理 spawn 通道）。 */
export const DELEGATE_TASK_TOOL_NAME = "delegate_task";
/** 问卷提问工具（定义见 agent-service.ts makeAskUserQuestionTool）。 */
export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";
/** 任务列表只读查询工具（定义见 agent-service.ts makeMarkersListTool；只服务 todo）。
 * 曾用名 markers_list（名过其实，已迁移，见 normalizeDisabledAgentTools）。 */
export const MARKERS_LIST_TOOL_NAME = "todo_list";
/** 浏览器页面操作工具（定义见 agent-service.ts makeBrowserPageTool）：模型经
 *  page-picker 浏览器扩展读/操作用户已授权的页面。 */
export const BROWSER_PAGE_TOOL_NAME = "browser_page";
/** 别的对话读取工具（定义见 conversation-read-tool.ts）：运行中对话（含子代理）+
 *  历史会话转录，只读。 */
export const CONVERSATION_READ_TOOL_NAME = "conversation_read";
/** 定时任务工具（定义见 schedule-agent-tool.ts）：创建/查看/取消内置调度任务，
 *  到期自动唤醒发起对话执行 prompt 并汇报。 */
export const SCHEDULE_TASK_TOOL_NAME = "schedule_task";
export const SCHEDULE_LIST_TOOL_NAME = "schedule_list";
export const SCHEDULE_CANCEL_TOOL_NAME = "schedule_cancel";
/** 持久代码求值沙箱工具（定义见 eval-tool.ts）：在受控持久内核中执行 Python 或 JS/TS 代码。 */
export const EVAL_TOOL_NAME = "eval";
/** 展示文件工具（定义见 present-files-tool.ts）：把图片/视频/文本作为预览卡片
 *  推到对话里，卡片带预览/本地打开/在文件夹中显示/下载/复制路径。 */
export const PRESENT_FILES_TOOL_NAME = "present_files";
/** 文件认领工具（定义见 claim-files-tool.ts）：声明要改哪些文件，让同项目的
 *  并行对话绕行（纯建议，不拦编辑）。 */
export const CLAIM_FILES_TOOL_NAME = "claim_files";
/** 任务计划看板更新工具（定义见 plan-manager.ts，Plan Mode / 步骤状态机）。 */
export const PLAN_UPDATE_TOOL_NAME = "plan_update";
/** 主动上下文压缩工具（定义见 compact-context-tool.ts）。 */
export const COMPACT_CONTEXT_TOOL_NAME = "compact_context";
/** 高可靠结构化补丁工具（定义见 patch-tool.ts）：基于内容哈希锚点与语法块的行补丁工具。 */
export const PATCH_TOOL_NAME = "patch";
/** 原生语言服务器工具（定义见 lsp-tool.ts）：代码定义跳转、引用查询、类型悬停与诊断。 */
export const LSP_TOOL_NAME = "lsp";
/** 旧工具名（持久化迁移用；新代码一律用 MARKERS_LIST_TOOL_NAME）。 */
export const LEGACY_MARKERS_LIST_TOOL_NAME = "markers_list";

export type AgentToolGroup = "terminal" | "subagent" | "other";

export interface AgentToolEntry {
	name: string;
	group: AgentToolGroup;
	/** 默认开关（终端组/edit_soft/browser_page 默认关，其余默认开：AI 动用户浏览器须 opt-in）。 */
	defaultOn: boolean;
	/**
	 * 设置页「其他」组开关行的文案 key（SettingsModal 用 tt 按名取；缺失回落工具名）。
	 * 终端/子代理组走各自的通用文案不用填；「其他」组必填（单测强制），否则新工具
	 * 的行就没有说明。顺序即设置页渲染顺序（todo_list 例外，见下）。
	 */
	descKey?: string;
	offHintKey?: string;
}

/** 可开关的 Agent 工具总目录。常驻基础工具单独列在 BASIC_TOOL_NAMES 中。 */
export const AGENT_TOOL_CATALOG: AgentToolEntry[] = [
	...TERMINAL_TOOL_NAMES.map((name): AgentToolEntry => ({
		name,
		group: "terminal",
		defaultOn: false,
	})),
	...SUBAGENT_TOOL_NAMES.map((name): AgentToolEntry => ({
		name,
		group: "subagent",
		defaultOn: false,
	})),
	{
		name: EDIT_SOFT_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "editSoftEnabledDesc",
		offHintKey: "editSoftOffHint",
	},
	{
		name: DELEGATE_TASK_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "delegateTaskEnabledDesc",
		offHintKey: "delegateTaskOffHint",
	},
	{
		name: ASK_USER_QUESTION_TOOL_NAME,
		group: "other",
		defaultOn: true,
		descKey: "questionnaireEnabledDesc",
		offHintKey: "questionnaireOffHint",
	},
	// 默认关（AI 动用户浏览器，opt-in 才开）：页面桥不经 SDK，需显式允许。
	{
		name: BROWSER_PAGE_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "browserPageEnabledDesc",
		offHintKey: "browserPageOffHint",
	},
	// 只读别的对话（含子代理实时消息与历史转录），默认开；DSH 引擎没有该 customTool。
	{
		name: CONVERSATION_READ_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "conversationReadEnabledDesc",
		offHintKey: "conversationReadOffHint",
	},
	// 文件认领（事前打招呼，纯 advisory）：默认开，不打开 AI 不知道能认领；
	// 关掉只少一路提醒（事后触碰集照常工作）；DSH 引擎没有该 customTool
	// （走 goal-rpc，无 customTool 注册面），提醒是服务端算的、DSH 照样能看到。
	{
		name: CLAIM_FILES_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "claimFilesEnabledDesc",
		offHintKey: "claimFilesOffHint",
	},
	// 结构化任务计划更新（Plan Mode / Step State Machine），默认开。
	{
		name: PLAN_UPDATE_TOOL_NAME,
		group: "other",
		defaultOn: true,
		descKey: "planUpdateEnabledDesc",
		offHintKey: "planUpdateOffHint",
	},
	{
		name: PATCH_TOOL_NAME,
		group: "other",
		defaultOn: true,
		descKey: "patchToolEnabledDesc",
		offHintKey: "patchToolOffHint",
	},
	{
		name: LSP_TOOL_NAME,
		group: "other",
		defaultOn: true,
		descKey: "lspToolEnabledDesc",
		offHintKey: "lspToolOffHint",
	},
	// 展示文件给用户（图片/视频内联、文本开预览弹窗、本地打开按钮）：默认开，
	// 不打开模型根本不知道能“给用户看”；DSH 引擎没有该 customTool（走 shipped preset）。
	{
		name: PRESENT_FILES_TOOL_NAME,
		group: "other",
		defaultOn: true,
		descKey: "presentFilesEnabledDesc",
		offHintKey: "presentFilesOffHint",
	},
	// 持久代码求值沙箱（Python / Node.js）：默认关（opt-in，防工具挤占）；
	// DSH 引擎没有该 customTool。
	{
		name: EVAL_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "evalEnabledDesc",
		offHintKey: "evalOffHint",
	},
	// 定时/延时唤醒：默认开（不打开 AI 根本不知道能定时；60s 间隔底线＋面板可随时取消），
	// DSH 引擎没有该 customTool（走 goal-rpc，无 customTool 注册面）。
	{
		name: SCHEDULE_TASK_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "scheduleTaskEnabledDesc",
		offHintKey: "scheduleTaskOffHint",
	},
	{
		name: SCHEDULE_LIST_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "scheduleTaskEnabledDesc",
		offHintKey: "scheduleTaskOffHint",
	},
	{
		name: SCHEDULE_CANCEL_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "scheduleTaskEnabledDesc",
		offHintKey: "scheduleTaskOffHint",
	},
	// 主动上下文压缩：默认开（让 AI 可以根据当前问题主动精简上下文）。
	// DSH 引擎无 customTool 注册面，不接。
	{
		name: COMPACT_CONTEXT_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "compactContextEnabledDesc",
		offHintKey: "compactContextOffHint",
	},
	// todo_list 唯一例外：行不在「其他」组，固定在上面的 markers 分区（设置页循环
	// 跳过它，见 OTHER_AGENT_TOOLS；文案 key 照给，万一哪天搬家不用补）。
	{
		name: MARKERS_LIST_TOOL_NAME,
		group: "other",
		defaultOn: false,
		descKey: "todoListEnabledDesc",
		offHintKey: "todoListOffHint",
	},
];

// ---------------------------------------------------------------------------
// 功能分组层（工具管理精简）：用户看到的是功能开关，底层仍映射到 catalog 工具名，
// 持久化仍只用 disabledAgentTools（不新增第二份配置存储）。
// ---------------------------------------------------------------------------

/** 设置页分区：基础能力（始终启用）/ 开发增强 / 交互功能 / 扩展能力 / 高级管理。 */
export type AgentToolFeatureSection = "basic" | "dev" | "interaction" | "ext" | "advanced";

export interface AgentToolFeature {
	id: string;
	section: AgentToolFeatureSection;
	labelKey: string;
	descriptionKey: string;
	/** 映射的底层工具名（始终启用的基础能力只作展示，不可关）。 */
	tools: string[];
	/** 始终启用（行内显示「始终启用」，没有开关）。 */
	alwaysOn?: boolean;
	/** 运行依赖标识：宿主/环境不满足时显示具体原因并禁用开关。 */
	requires?: "lsp";
}

export const BASIC_TOOL_NAMES = ["read", "write", "edit", "bash"] as const;

/** 功能分组（顺序即设置页渲染顺序）。覆盖全部可开关工具和常驻基础工具。 */
export const AGENT_TOOL_FEATURES: AgentToolFeature[] = [
	{
		id: "basic",
		section: "basic",
		labelKey: "toolGroupBasic",
		descriptionKey: "toolGroupBasicDesc",
		tools: [...BASIC_TOOL_NAMES],
		alwaysOn: true,
	},
	{
		id: "patch",
		section: "dev",
		labelKey: "toolFeaturePatch",
		descriptionKey: "toolFeaturePatchDesc",
		tools: [PATCH_TOOL_NAME],
	},
	{
		id: "lsp",
		section: "dev",
		labelKey: "toolFeatureLsp",
		descriptionKey: "toolFeatureLspDesc",
		tools: [LSP_TOOL_NAME],
		requires: "lsp",
	},
	{
		id: "ask",
		section: "interaction",
		labelKey: "toolFeatureAsk",
		descriptionKey: "toolFeatureAskDesc",
		tools: [ASK_USER_QUESTION_TOOL_NAME],
	},
	{
		id: "plan",
		section: "interaction",
		labelKey: "toolFeaturePlan",
		descriptionKey: "toolFeaturePlanDesc",
		tools: [PLAN_UPDATE_TOOL_NAME],
	},
	{
		id: "present",
		section: "interaction",
		labelKey: "toolFeaturePresent",
		descriptionKey: "toolFeaturePresentDesc",
		tools: [PRESENT_FILES_TOOL_NAME],
	},
	{
		id: "subagent",
		section: "ext",
		labelKey: "toolGroupSubagent",
		descriptionKey: "toolGroupSubagentDesc",
		tools: [...SUBAGENT_TOOL_NAMES, DELEGATE_TASK_TOOL_NAME, CLAIM_FILES_TOOL_NAME],
	},
	{
		id: "terminal",
		section: "ext",
		labelKey: "toolGroupTerminal",
		descriptionKey: "toolGroupTerminalDesc",
		tools: [...TERMINAL_TOOL_NAMES],
	},
	{
		id: "browser",
		section: "ext",
		labelKey: "toolGroupBrowser",
		descriptionKey: "toolGroupBrowserDesc",
		tools: [BROWSER_PAGE_TOOL_NAME],
	},
	{
		id: "conversation",
		section: "ext",
		labelKey: "toolGroupConversation",
		descriptionKey: "toolGroupConversationDesc",
		tools: [CONVERSATION_READ_TOOL_NAME],
	},
	{
		id: "schedule",
		section: "ext",
		labelKey: "toolGroupSchedule",
		descriptionKey: "toolGroupScheduleDesc",
		tools: [SCHEDULE_TASK_TOOL_NAME, SCHEDULE_LIST_TOOL_NAME, SCHEDULE_CANCEL_TOOL_NAME],
	},
	{
		id: "eval",
		section: "ext",
		labelKey: "toolGroupEval",
		descriptionKey: "toolGroupEvalDesc",
		tools: [EVAL_TOOL_NAME],
	},
	{
		id: "edit_soft",
		section: "advanced",
		labelKey: "toolFeatureEditSoft",
		descriptionKey: "toolFeatureEditSoftDesc",
		tools: [EDIT_SOFT_TOOL_NAME],
	},
	{
		id: "todo",
		section: "advanced",
		labelKey: "toolFeatureTodo",
		descriptionKey: "toolFeatureTodoDesc",
		tools: [MARKERS_LIST_TOOL_NAME],
	},
	{
		id: "compact",
		section: "advanced",
		labelKey: "toolFeatureCompact",
		descriptionKey: "toolFeatureCompactDesc",
		tools: [COMPACT_CONTEXT_TOOL_NAME],
	},
];

const FEATURE_BY_ID = new Map(AGENT_TOOL_FEATURES.map((f) => [f.id, f]));
const FEATURE_BY_TOOL = new Map<string, AgentToolFeature>();
for (const f of AGENT_TOOL_FEATURES) for (const n of f.tools) FEATURE_BY_TOOL.set(n, f);

export function agentToolFeature(id: string): AgentToolFeature | undefined {
	return FEATURE_BY_ID.get(id);
}

/** 工具名 → 所属功能分组（常驻基础工具也有 basic 分组）。 */
export function featureOfAgentTool(name: string): AgentToolFeature | undefined {
	return FEATURE_BY_TOOL.get(name);
}

export type FeatureSwitchState = "on" | "off" | "partial" | "always";

/** 功能开关的三态（主页面与高级管理共用同一份 disabledAgentTools）。 */
export function featureSwitchState(disabled: readonly string[], featureId: string): FeatureSwitchState {
	const f = FEATURE_BY_ID.get(featureId);
	if (!f) return "off";
	if (f.alwaysOn) return "always";
	const off = new Set(disabled);
	const offCount = f.tools.filter((n) => off.has(n)).length;
	if (offCount === 0) return "on";
	if (offCount === f.tools.length) return "off";
	return "partial";
}

/** 切换整个功能分组：on = 从禁用名单移除该组工具；off = 全部加入。返回归一化后的新名单。 */
export function setFeatureEnabled(disabled: readonly string[], featureId: string, on: boolean): string[] {
	const f = FEATURE_BY_ID.get(featureId);
	if (!f || f.alwaysOn) return normalizeDisabledAgentTools(disabled);
	const next = new Set(normalizeDisabledAgentTools(disabled));
	for (const n of f.tools) {
		if (on) next.delete(n);
		else next.add(n);
	}
	return normalizeDisabledAgentTools([...next]);
}

/** 恢复默认：应用精简默认配置（只影响内置工具名单，不碰插件/MCP 工具）。 */
export function resetAgentToolsToDefault(): string[] {
	return defaultDisabledAgentTools();
}

const KNOWN_NAMES = new Set(AGENT_TOOL_CATALOG.map((t) => t.name));

/** 是否为本表登记的可开关工具（未知名一律 false，不抛错）。 */
export function isKnownAgentTool(name: string): boolean {
	return KNOWN_NAMES.has(name);
}

/** 归一化禁用名单：非数组回落默认（= 默认关的那些）；数组则只保留已知工具名
 *  （去重；未知名丢弃，防旧文件/手写脏数据污染）。 */
export function normalizeDisabledAgentTools(v: unknown): string[] {
	if (!Array.isArray(v)) return defaultDisabledAgentTools();
	const out: string[] = [];
	for (const x of v) {
		// 旧名迁移：markers_list → todo_list（改名前已关闭的用户保持关闭）。
		const name = x === LEGACY_MARKERS_LIST_TOOL_NAME ? MARKERS_LIST_TOOL_NAME : x;
		if (typeof name === "string" && KNOWN_NAMES.has(name) && !out.includes(name)) out.push(name);
	}
	return out;
}

/** 默认禁用名单（= 目录里 defaultOn=false 的那些）。 */
export function defaultDisabledAgentTools(): string[] {
	return AGENT_TOOL_CATALOG.filter((t) => !t.defaultOn).map((t) => t.name);
}

/** 单个工具是否启用（禁用名单里没有 = 启用）。 */
export function isAgentToolEnabled(name: string, disabled: readonly string[]): boolean {
	return !disabled.includes(name);
}

/** ActiveSet 子集（SDK AgentSession 的门控面；结构化类型便于单测传假对象）。 */
export interface ActiveToolSet {
	getActiveToolNames(): string[];
	setActiveToolsByName(names: string[]): void;
}

/**
 * 统一出入口 tool_manage：开关任意一个已登记的工具（live 生效，无需 reload；
 * 工具仍留在注册表，重开可直接加回）。未知工具名返回 false（不抛错，
 * 调用方据此给 AI/用户报错）；session 未就绪同样返回 false。
 */
export function setAgentToolEnabled(session: ActiveToolSet, name: string, on: boolean): boolean {
	if (!isKnownAgentTool(name)) return false;
	try {
		const names = new Set(session.getActiveToolNames());
		if (on) names.add(name);
		else names.delete(name);
		session.setActiveToolsByName([...names]);
		return true;
	} catch {
		return false;
	}
}

/** 批量版（组头全开/全关用；含未知名时照常处理已知部分，返回实际处理数）。 */
export function setAgentToolsEnabled(session: ActiveToolSet, names: readonly string[], on: boolean): number {
	const known = names.filter(isKnownAgentTool);
	if (known.length === 0) return 0;
	try {
		const active = new Set(session.getActiveToolNames());
		for (const n of known) {
			if (on) active.add(n);
			else active.delete(n);
		}
		session.setActiveToolsByName([...active]);
		return known.length;
	} catch {
		return 0;
	}
}

/**
 * 全量重放（创建会话 / reload 后 / 设置变更后调）：按禁用名单把目录内工具
 * 逐个加回或剔除；目录外的工具（bash/SDK 内置/插件工具）原样不动。
 * 支持传入 preset（预设 id），按预设白名单做二次过滤。
 * Session 未就绪时静默跳过（下次创建/reload 会再应用）。
 */
export function applyAgentToolsGating(session: ActiveToolSet, disabled: readonly string[], preset?: string): void {
	try {
		const off = new Set(disabled);
		const names = new Set(session.getActiveToolNames());
		for (const t of AGENT_TOOL_CATALOG) {
			if (off.has(t.name)) names.delete(t.name);
			else names.add(t.name);
		}
		const filtered = filterToolsByPreset(names, preset);
		session.setActiveToolsByName(filtered);
	} catch {
		// Session 未就绪——下次创建/reload 会再应用。
	}
}

/** pi 引擎内置 Agent 预设名录（对齐 DSH 预设体系，会话级工具白名单）。 */
export const PI_AGENT_PRESETS: UiAgentPreset[] = [
	{
		id: "standard",
		trust: "system",
		isDefault: true,
		name: "全功能",
		description: "提供全部可用工具与扩展能力（默认）",
		order: 0,
	},
	{
		id: "minimal",
		trust: "system",
		isDefault: false,
		name: "极简模式",
		description: "仅保留 bash 与 read；插件工具、技能名录与终端引导同步隐藏",
		order: 1,
	},
	{
		id: "code",
		trust: "system",
		isDefault: false,
		name: "代码开发",
		description: "专注于代码读写与执行（bash, read, edit, write, edit_soft）；插件工具与技能名录同步隐藏",
		order: 2,
	},
	{
		id: "reader",
		trust: "system",
		isDefault: false,
		name: "只读分析",
		description: "仅保留只读工具，禁止写操作；插件工具同步隐藏（读写未知，保守处理）",
		order: 3,
	},
	{
		id: "ask",
		trust: "system",
		isDefault: false,
		name: "纯对话",
		description: "无工具问答模式，模型不调用任何工具；插件工具与技能名录同步隐藏",
		order: 4,
	},
];

/** pi 引擎权限预设选项（三档沙箱策略）。 */
export const PI_PERMISSION_OPTIONS: PermissionOption[] = [
	{
		value: "read-only",
		name: "只读模式",
		description: "禁止所有文件修改（write/edit/edit_soft）及任何非只读操作",
	},
	{
		value: "workspace-write-never",
		name: "工作区内修改",
		description: "仅允许在当前工作区目录下修改文件，工作区外写操作一律拒绝",
	},
	{
		value: "danger-full-access",
		name: "完全权限",
		description: "允许修改任意目录文件及执行全量操作（需要二次确认）",
	},
];

/** 按预设过滤活跃工具名。 */
export function filterToolsByPreset(tools: Iterable<string>, preset?: string): string[] {
	const all = Array.from(tools);
	if (!preset || preset === "standard") return all;
	if (preset === "ask") return [];
	if (preset === "minimal") {
		return all.filter((n) => n === "bash" || n === "read");
	}
	if (preset === "code") {
		const codeSet = new Set(["bash", "read", "edit", "write", "edit_soft"]);
		return all.filter((n) => codeSet.has(n));
	}
	if (preset === "reader") {
		const writeTools = new Set([
			"write",
			"edit",
			"edit_soft",
			"bash",
			"terminal_create",
			"terminal_input",
			"terminal_close",
			"terminal_key",
		]);
		return all.filter((n) => !writeTools.has(n));
	}
	return all;
}

/**
 * pi 预设语义总表（唯一事实源，本文件是唯一定义处）：
 *
 * 预设是「禁用名单之外」的第二层门控，按会话生效（conv.agentPreset），新对话
 * 取默认预设、首轮发言后锁定。标准预设不过滤；其余预设同时约束四处：
 *
 * - 目录/内置工具（ActiveSet）：filterToolsByPreset 直接过滤活跃集
 *   （standard 全留 / ask 全拔 / minimal 仅 bash+read /
 *   code 仅 bash+read+edit+write+edit_soft / reader 拔写类）。
 * - 插件工具（registerAgentTool 动态注册）：presetAllowsPluginTools —— 只有
 *   standard 保留，其余已知预设一律拔掉。插件工具读写性质未知，保守按最严处理
 *   （minimal/code/ask 是白名单语义本来就过不去；reader 是 deny 名单，
 *   未知工具同样不放行；未知预设 id 按不过滤，与 filterToolsByPreset 同口径）。
 * - 技能名录段（{{skills}} 名录＋全文注入）：由 presetShowsSkillCatalog 控制。
 *   子代理模板的显式技能白名单优先于预设。
 * - 终端引导（TERMINAL_TOOLS_GUIDANCE）：isTerminalGuidanceOn(disabled, preset) ——
 *   只教「开关开着且预设下仍可用」的终端工具，不教不存在的工具。
 * - 并行提醒（parallel-work-reminder）：信息层，不按预设开关（只看
 *   parallelReminderEnabled 开关）；但文案里的问卷指引按
 *   presetHasQuestionnaire 切换措辞——有问卷工具时调工具，否则正文提问。
 *   认领信息是事实层，照常展示（store 是按项目全局的）。
 *
 * 显式配置永远优先于预设：disabledAgentTools / disabledPluginTools /
 * disabledSkills / 子代理模板白名单照常生效，预设只做减法不做加法
 * （开关关掉的东西，standard 也不会加回来）。
 */

/**
 * 预设是否允许插件工具（动态注册，读写未知）：只有 standard 允许；
 * 其余已知预设一律拒绝。未知 id 按不过滤（与 filterToolsByPreset 同口径，
 * 防手写脏配置把插件工具全灭）。
 */
export function presetAllowsPluginTools(preset?: string): boolean {
	if (!preset || preset === "standard") return true;
	return !PI_AGENT_PRESETS.some((p) => p.id === preset);
}

/** 名录可见性独立于 read 工具。极简和代码预设保留 read，但仍隐藏技能名录。 */
export function presetShowsSkillCatalog(preset?: string): boolean {
	return preset !== "minimal" && preset !== "code" && preset !== "ask";
}

/**
 * 预设下问卷工具是否可用（并行提醒等服务端文案用：有则指引调工具，
 * 无则指引正文提问——不教不存在的工具）。同样单源推导。
 */
export function presetHasQuestionnaire(preset?: string): boolean {
	return filterToolsByPreset([ASK_USER_QUESTION_TOOL_NAME], preset).includes(ASK_USER_QUESTION_TOOL_NAME);
}

// ---------------------------------------------------------------------------
// 遗留别名同步（terminalToolsEnabled / editSoftEnabled / questionnaireEnabled）
// ---------------------------------------------------------------------------

/** 遗留三开关的结构视图（client-state / settings-service 共用，避免循环 import）。 */
export interface LegacyToolSwitches {
	terminalToolsEnabled?: boolean;
	editSoftEnabled?: boolean;
	questionnaireEnabled?: boolean;
	disabledAgentTools?: unknown;
}

/**
 * 旧存档迁移：已有新字段直接归一化；否则按遗留三开关折算
 * （语义与改动前一致：terminal/edit 未设/关 = 禁用对应组；问卷未设/开 = 启用）。
 */
/** 旧版（无 disabledAgentTools）默认关闭名单：终端组 + edit_soft + browser_page + lsp + eval。 */
const LEGACY_DEFAULT_OFF = [...TERMINAL_TOOL_NAMES, EDIT_SOFT_TOOL_NAME, "browser_page", "lsp", "eval"];

export function legacyToDisabled(s: LegacyToolSwitches): string[] {
	if (Array.isArray(s.disabledAgentTools)) return normalizeDisabledAgentTools(s.disabledAgentTools);
	// 完全没有配置痕迹 = 新安装 → 应用精简默认。
	const hasLegacyTrace =
		s.terminalToolsEnabled !== undefined || s.editSoftEnabled !== undefined || s.questionnaireEnabled !== undefined;
	if (!hasLegacyTrace) return defaultDisabledAgentTools();
	// 旧存档只有遗留三开关：先套旧版默认（其余工具当时默认开），再按三开关折算，避免升级后功能突然消失。
	const off = new Set<string>(LEGACY_DEFAULT_OFF);
	if (s.terminalToolsEnabled === true) for (const n of TERMINAL_TOOL_NAMES) off.delete(n);
	if (s.editSoftEnabled === true) off.delete(EDIT_SOFT_TOOL_NAME);
	if (s.questionnaireEnabled === false) off.add(ASK_USER_QUESTION_TOOL_NAME);
	else off.delete(ASK_USER_QUESTION_TOOL_NAME);
	return normalizeDisabledAgentTools([...off]);
}

/** 由禁用名单推导遗留三开关（协议兼容用；终端组按“全开才算开”的全有/全无视图）。 */
export function deriveLegacy(disabled: readonly string[]): {
	terminalToolsEnabled: boolean;
	editSoftEnabled: boolean;
	questionnaireEnabled: boolean;
} {
	const off = new Set(disabled);
	return {
		terminalToolsEnabled: TERMINAL_TOOL_NAMES.every((n) => !off.has(n)),
		editSoftEnabled: !off.has(EDIT_SOFT_TOOL_NAME),
		questionnaireEnabled: !off.has(ASK_USER_QUESTION_TOOL_NAME),
	};
}

/**
 * 遗留单开关写入时折回新字段（只动开关覆盖的组，其余条目原样保留）：
 * 传 true = 把该组从禁用名单移除，false = 加入，未传 = 不动。
 */
export function foldLegacyIntoDisabled(
	current: readonly string[],
	legacy: Pick<LegacyToolSwitches, "terminalToolsEnabled" | "editSoftEnabled" | "questionnaireEnabled">,
): string[] {
	const next = new Set(normalizeDisabledAgentTools(current));
	const applyGroup = (names: readonly string[], v: boolean | undefined) => {
		if (v === undefined) return;
		for (const n of names) {
			if (v) next.delete(n);
			else next.add(n);
		}
	};
	applyGroup(TERMINAL_TOOL_NAMES, legacy.terminalToolsEnabled);
	applyGroup([EDIT_SOFT_TOOL_NAME], legacy.editSoftEnabled);
	applyGroup([ASK_USER_QUESTION_TOOL_NAME], legacy.questionnaireEnabled);
	return [...next];
}

/**
 * 门控实效名单：新字段 + 问卷别名合并（问卷关 = ask 工具必关，双保险；
 * 两处平时由 set() 同步一致，合并只防陈旧会话/旧客户端的半边状态）。
 */
export function effectiveDisabledAgentTools(s: LegacyToolSwitches): string[] {
	const next = new Set(legacyToDisabled({ ...s, disabledAgentTools: s.disabledAgentTools }));
	if (s.questionnaireEnabled === false) next.add(ASK_USER_QUESTION_TOOL_NAME);
	return [...next];
}

/**
 * 终端使用引导是否注入：组内有任一工具「开关开着且预设下仍可用」才教 AI 用，
 * 否则就是教不存在的工具（preset 缺省/standard = 只看开关，保持旧语义）。
 */
export function isTerminalGuidanceOn(disabled: readonly string[], preset?: string): boolean {
	const on = TERMINAL_TOOL_NAMES.filter((n) => !disabled.includes(n));
	if (on.length === 0) return false;
	if (!preset || preset === "standard") return true;
	return filterToolsByPreset(on, preset).length > 0;
}
