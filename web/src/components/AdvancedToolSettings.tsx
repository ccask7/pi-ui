import { useState } from "react";
import type { UiMarkerInfo, UiMcpServerInfo, UiPluginInfo } from "../types";
import { useT } from "../i18n";
import { ToggleRow } from "./SettingsControls";
import { LspCheckButton, lspRowState, type LspSettingInput } from "./lsp-setting";
import {
	AGENT_TOOL_CATALOG,
	BASIC_TOOL_NAMES,
	TERMINAL_TOOL_NAMES,
	agentToolFeature,
	featureOfAgentTool,
} from "../../../server/tool-manager.js";

type ToolGroupId = "code" | "subagent" | "terminal" | "schedule" | "other";

interface Props {
	disabledTools: Set<string>;
	toggleAgentTool: (name: string) => void;
	isBlockedByPreset: (name: string) => boolean;
	piPresetName: string;
	markersEnabled: boolean;
	markers: UiMarkerInfo[];
	toggleMarker: (name: string) => void;
	setMarkersEnabled: (on: boolean) => void;
	pluginsCount: number;
	pluginToolGroups: { plugin: UiPluginInfo; tools: { name: string; label?: string; description?: string }[] }[];
	disabledPluginTools: Set<string>;
	togglePluginTool: (name: string) => void;
	mcpServers: UiMcpServerInfo[];
	lsp: LspSettingInput;
}

/** 高级管理里的分组（基础编程始终启用，只展示）。 */
const ADVANCED_GROUPS: {
	id: ToolGroupId | "basic";
	labelKey: string;
	tools: readonly string[];
	alwaysOn?: boolean;
}[] = [
	{ id: "basic", labelKey: "toolGroupBasicProgramming", tools: BASIC_TOOL_NAMES, alwaysOn: true },
	{ id: "code", labelKey: "toolGroupCodeEdit", tools: ["patch", "lsp", "edit_soft"] },
	{ id: "subagent", labelKey: "toolGroupSubagent", tools: agentToolFeature("subagent")?.tools ?? [] },
	{ id: "terminal", labelKey: "toolGroupTerminal", tools: TERMINAL_TOOL_NAMES },
	{ id: "schedule", labelKey: "toolGroupSchedule", tools: agentToolFeature("schedule")?.tools ?? [] },
	{ id: "other", labelKey: "toolGroupOtherTools", tools: [], alwaysOn: false },
];

const LISTED = new Set([
	...BASIC_TOOL_NAMES,
	"patch",
	"lsp",
	"edit_soft",
	...(agentToolFeature("subagent")?.tools ?? []),
	...TERMINAL_TOOL_NAMES,
	...(agentToolFeature("schedule")?.tools ?? []),
]);

// 「其他工具」= 目录里没在上面出现的剩余工具。
const OTHER_TOOLS = AGENT_TOOL_CATALOG.map((e) => e.name).filter((n) => !LISTED.has(n));

const TOOL_NAME_KEYS: Record<string, string> = {
	read: "toolNameRead",
	write: "toolNameWrite",
	edit: "toolNameEdit",
	bash: "toolNameBash",
	patch: "toolNamePatch",
	lsp: "toolNameLsp",
	[agentToolFeature("ask")?.tools[0] ?? "ask_user_question"]: "toolNameAsk",
	plan_update: "toolNamePlan",
	present_files: "toolNamePresent",
	subagent_spawn: "toolNameSubagentSpawn",
	subagent_get_result: "toolNameSubagentGetResult",
	subagent_steer: "toolNameSubagentSteer",
	subagent_list: "toolNameSubagentList",
	subagent_stop: "toolNameSubagentStop",
	subagent_wait_all: "toolNameSubagentWaitAll",
	subagent_templates: "toolNameSubagentTemplates",
	subagent_handoff: "toolNameSubagentHandoff",
	delegate_task: "toolNameDelegateTask",
	claim_files: "toolNameClaimFiles",
	terminal_create: "toolNameTerminalCreate",
	terminal_list: "toolNameTerminalList",
	terminal_close: "toolNameTerminalClose",
	terminal_input: "toolNameTerminalInput",
	terminal_key: "toolNameTerminalKey",
	terminal_read: "toolNameTerminalRead",
	terminal_wait: "toolNameTerminalWait",
	browser_page: "toolNameBrowserPage",
	conversation_read: "toolNameConversationRead",
	schedule_task: "toolNameScheduleTask",
	schedule_list: "toolNameScheduleList",
	schedule_cancel: "toolNameScheduleCancel",
	eval: "toolNameEval",
	edit_soft: "toolNameEditSoft",
	todo_list: "toolNameTodoList",
	compact_context: "toolNameCompactContext",
};

const TOOL_DESC_KEYS: Record<string, string> = {
	delegate_task: "delegateTaskEnabledDesc",
	claim_files: "claimFilesEnabledDesc",
	compact_context: "compactContextEnabledDesc",
	edit_soft: "editSoftEnabledDesc",
	present_files: "presentFilesEnabledDesc",
	eval: "evalEnabledDesc",
};

/**
 * 高级工具管理：按功能分组展开到单个底层工具（中文名 + 英文工具名），
 * 与主页面共用同一份 disabledAgentTools；另收容任务/提醒标记与插件/MCP 工具。
 */
export function AdvancedToolSettings({
	disabledTools,
	toggleAgentTool,
	isBlockedByPreset,
	piPresetName,
	markersEnabled,
	markers,
	toggleMarker,
	setMarkersEnabled,
	pluginsCount,
	pluginToolGroups,
	disabledPluginTools,
	togglePluginTool,
	mcpServers,
	lsp,
}: Props) {
	const t = useT();
	const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
	const toggleGroup = (id: string) => setOpenGroups((prev) => ({ ...prev, [id]: !prev[id] }));
	const toolTitle = (name: string) => {
		const key = TOOL_NAME_KEYS[name];
		return key ? t(key as Parameters<typeof t>[0]) : name;
	};
	const toolDesc = (name: string) => {
		const key = TOOL_DESC_KEYS[name];
		if (key) return t(key as Parameters<typeof t>[0]);
		const feature = featureOfAgentTool(name);
		if (feature) {
			const label = t(feature.labelKey as Parameters<typeof t>[0]);
			return label;
		}
		return undefined;
	};

	const renderToolRow = (name: string) => {
		if (name === "lsp") {
			// 与主面板共用同一套 LSP 行规则（aria-checked=保存值，disabled 单独控制）。
			const row = lspRowState(lsp, t as never);
			return (
				<ToggleRow
					key={name}
					title={toolTitle(name)}
					tip={row.tip}
					subtitle={`lsp · ${row.subtitle}`}
					enabled={row.checked}
					disabled={row.disabled}
					onToggle={() => lsp.onToggle(!row.checked)}
					action={
						row.showCheck ? (
							<LspCheckButton label={row.checkLabel} disabled={lsp.pending} onClick={lsp.onCheck} />
						) : undefined
					}
				/>
			);
		}
		const blocked = isBlockedByPreset(name);
		const known = AGENT_TOOL_CATALOG.some((e) => e.name === name);
		const enabled = !blocked && !disabledTools.has(name);
		return (
			<ToggleRow
				key={name}
				title={toolTitle(name)}
				subtitle={blocked ? `${name} · ${t("toolsBlockedByPreset", { name: piPresetName })}` : name}
				tip={`${name}\n${toolDesc(name) ?? ""}${known ? "" : `\n${t("toolAlwaysOn")}`}`}
				enabled={enabled}
				disabled={blocked || !known}
				onToggle={() => toggleAgentTool(name)}
			/>
		);
	};

	const groups = ADVANCED_GROUPS.map((g) =>
		g.id === "other" ? { ...g, tools: OTHER_TOOLS } : { ...g, tools: [...g.tools] },
	);

	return (
		<div className="adv-tools">
			{groups.map((g) => {
				const enabledCount = g.alwaysOn
					? g.tools.length
					: g.tools.filter((n) => !disabledTools.has(n) && !isBlockedByPreset(n)).length;
				const open = !!openGroups[g.id];
				return (
					<div key={g.id} className="adv-tool-group">
						<button
							type="button"
							className="adv-tool-group-head"
							aria-expanded={open}
							onClick={() => toggleGroup(g.id)}
						>
							<span className="adv-tool-caret">{open ? "▾" : "▸"}</span>
							<span className="adv-tool-group-name">{t(g.labelKey as Parameters<typeof t>[0])}</span>
							<span className="adv-tool-group-count">
								{g.tools.length === 0 ? "0/0" : `${enabledCount}/${g.tools.length}`}
							</span>
						</button>
						{open && <div className="adv-tool-list">{g.tools.map(renderToolRow)}</div>}
					</div>
				);
			})}

			{/* 任务标记 / 提醒标记（原工具页 markers 分区；AI 自动重命名已移到通用设置 → 会话行为） */}
			<div className="adv-tool-group">
				<button
					type="button"
					className="adv-tool-group-head"
					aria-expanded={!!openGroups.markers}
					onClick={() => toggleGroup("markers")}
				>
					<span className="adv-tool-caret">{openGroups.markers ? "▾" : "▸"}</span>
					<span className="adv-tool-group-name">{t("toolGroupMarkers")}</span>
				</button>
				{openGroups.markers && (
					<div className="adv-tool-list">
						<ToggleRow
							title={t("markersEnabled")}
							tip={`${t("markersEnabledDesc")}\n${t("markersOffHint")}`}
							enabled={markersEnabled}
							onToggle={() => setMarkersEnabled(!markersEnabled)}
						/>
						{markersEnabled &&
							markers
								.filter((m) => m.name !== "conv")
								.map((m) => (
									<ToggleRow
										key={m.name}
										title={
											m.name === "todo" ? t("markerGroupTodo") : m.name === "notify" ? t("markerGroupNotify") : m.name
										}
										tip={m.guidance.join("\n")}
										enabled={m.enabled}
										onToggle={() => toggleMarker(m.name)}
									/>
								))}
					</div>
				)}
			</div>

			{/* 插件工具 */}
			<div className="adv-tool-group">
				<button
					type="button"
					className="adv-tool-group-head"
					aria-expanded={!!openGroups.plugins}
					onClick={() => toggleGroup("plugins")}
				>
					<span className="adv-tool-caret">{openGroups.plugins ? "▾" : "▸"}</span>
					<span className="adv-tool-group-name">{t("toolsSectionPlugin")}</span>
				</button>
				{openGroups.plugins && (
					<div className="adv-tool-list">
						{pluginToolGroups.length === 0 ? (
							<p className="set-empty">{pluginsCount === 0 ? t("noUiPlugins") : t("pluginToolsEmpty")}</p>
						) : (
							pluginToolGroups.map((g) => (
								<div key={g.plugin.id}>
									<div className="set-row-desc">
										{g.plugin.icon ? `${g.plugin.icon} ` : ""}
										{g.plugin.name} · {g.plugin.id}
									</div>
									{g.tools.map((tool) => (
										<ToggleRow
											key={tool.name}
											title={tool.label && tool.label !== tool.name ? `${tool.label} (${tool.name})` : tool.name}
											tip={tool.description ? `${tool.description}\n${t("pluginToolOffHint")}` : t("pluginToolOffHint")}
											enabled={!disabledPluginTools.has(tool.name)}
											onToggle={() => togglePluginTool(tool.name)}
										/>
									))}
								</div>
							))
						)}
					</div>
				)}
			</div>

			{/* MCP 工具（只读展示：启用/停用由 MCP 服务器配置决定） */}
			<div className="adv-tool-group">
				<button
					type="button"
					className="adv-tool-group-head"
					aria-expanded={!!openGroups.mcp}
					onClick={() => toggleGroup("mcp")}
				>
					<span className="adv-tool-caret">{openGroups.mcp ? "▾" : "▸"}</span>
					<span className="adv-tool-group-name">{t("toolGroupMcpTools")}</span>
				</button>
				{openGroups.mcp && (
					<div className="adv-tool-list">
						{mcpServers.length === 0 ? (
							<p className="set-empty">{t("toolMcpEmpty")}</p>
						) : (
							mcpServers.map((srv) => (
								<div key={srv.name} className="set-row-desc">
									{srv.name} · {srv.status}
									{srv.error ? ` — ${srv.error}` : ""}
									{srv.tools.length > 0 ? `: ${srv.tools.map((tool) => tool.name).join(", ")}` : ""}
								</div>
							))
						)}
					</div>
				)}
			</div>
		</div>
	);
}
