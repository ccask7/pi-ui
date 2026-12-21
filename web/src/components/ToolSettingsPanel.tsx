import { useState } from "react";
import { LuRotateCcw } from "react-icons/lu";
import type { UiMarkerInfo, UiMcpServerInfo, UiPluginInfo, UiSettingsState } from "../types";
import { useT } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { HintTip } from "./HintTip";
import { ToggleRow } from "./SettingsControls";
import { AdvancedToolSettings } from "./AdvancedToolSettings";
import { LspCheckButton, lspRowState, type LspSettingInput } from "./lsp-setting";
import {
	AGENT_TOOL_FEATURES,
	agentToolFeature,
	featureSwitchState,
	resetAgentToolsToDefault,
	setFeatureEnabled,
} from "../../../server/tool-manager.js";

interface Props {
	disabledTools: Set<string>;
	setDisabledAgentTools: (next: string[]) => void;
	toggleAgentTool: (name: string) => void;
	isBlockedByPreset: (name: string) => boolean;
	piPresetFiltering: boolean;
	piPresetName: string;
	blockedPresetCount: number;
	blockedPluginCount: number;
	onBackToStandard: () => void;
	settings: UiSettingsState;
	setPartial: (patch: {
		readDirEnabled?: boolean;
		toolWatchdogTimeoutMs?: number;
		terminalBash?: boolean;
		terminalBashIdleMs?: number;
		terminalBashMaxForegroundMs?: number;
	}) => void;
	markersEnabled: boolean;
	markers: UiMarkerInfo[];
	toggleMarker: (name: string) => void;
	setMarkersEnabled: (on: boolean) => void;
	pluginsCount: number;
	pluginToolGroups: { plugin: UiPluginInfo; tools: { name: string; label?: string; description?: string }[] }[];
	disabledPluginTools: Set<string>;
	togglePluginTool: (name: string) => void;
	mcpServers: UiMcpServerInfo[];
	/** LSP 行的统一状态/操作（主面板与高级管理共用，由 SettingsModal 注入）。 */
	lsp: LspSettingInput;
}

const SECTION_ORDER = ["basic", "dev", "interaction", "ext"] as const;
const SECTION_LABEL: Record<(typeof SECTION_ORDER)[number], string> = {
	basic: "toolSectionBasic",
	dev: "toolSectionDev",
	interaction: "toolSectionInteraction",
	ext: "toolSectionExt",
};

/**
 * 设置 → 工具（精简版）：按功能分组管理（约 12 个功能开关），
 * 底层仍是同一份 disabledAgentTools；工具执行参数、持久终端参数、高级工具管理、
 * 插件/MCP 工具都收进折叠区，主页面不直接暴露底层英文工具名。
 */
export function ToolSettingsPanel({
	disabledTools,
	setDisabledAgentTools,
	toggleAgentTool,
	isBlockedByPreset,
	piPresetFiltering,
	piPresetName,
	blockedPresetCount,
	blockedPluginCount,
	onBackToStandard,
	settings,
	setPartial,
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
	const disabledList = [...disabledTools];
	const [basicOpen, setBasicOpen] = useState(false);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [execOpen, setExecOpen] = useState(false);
	const [terminalOpen, setTerminalOpen] = useState(false);
	const [confirmReset, setConfirmReset] = useState(false);
	const [watchdogDraft, setWatchdogDraft] = useState(() =>
		String(Math.round((settings.toolWatchdogTimeoutMs ?? 1_200_000) / 60_000)),
	);
	const [idleMsDraft, setIdleMsDraft] = useState(String(settings.terminalBashIdleMs ?? 15_000));
	const [maxMsDraft, setMaxMsDraft] = useState(String(settings.terminalBashMaxForegroundMs ?? 60_000));

	const terminalFeature = agentToolFeature("terminal");
	const terminalBlocked = !!terminalFeature && terminalFeature.tools.every(isBlockedByPreset);

	const toggleFeature = (id: string, state: string) => {
		const on = state !== "on";
		setDisabledAgentTools(setFeatureEnabled(disabledList, id, on));
	};

	return (
		<div className="tool-settings">
			<div className="set-section-title">
				<span>{t("settingsTools")}</span>
			</div>
			<p className="set-hint tool-settings-intro">{t("settingsToolsDesc")}</p>
			{piPresetFiltering && (
				<p className="set-catalog-hint warn">
					{t("toolsPresetBanner", { name: piPresetName, count: blockedPresetCount + blockedPluginCount })}{" "}
					<button type="button" className="chip" onClick={onBackToStandard}>
						{t("toolsBackToStandard")}
					</button>
				</p>
			)}

			{SECTION_ORDER.map((section) => (
				<div key={section} className="tool-feature-section">
					<div className="set-field-label">{t(SECTION_LABEL[section] as Parameters<typeof t>[0])}</div>
					{AGENT_TOOL_FEATURES.filter((f) => f.section === section).map((f) => {
						if (f.id === "lsp") {
							// LSP 行：开关只绑定保存值；检测结果只进说明与操作入口，不改写开关。
							const row = lspRowState(lsp, t as never);
							return (
								<ToggleRow
									key={f.id}
									title={t("toolFeatureLsp")}
									tip={`${t("toolFeatureLspDesc")}\n${row.tip}`}
									subtitle={`${t("toolFeatureLspDesc")} · ${row.subtitle}`}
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
						const state = featureSwitchState(disabledList, f.id);
						const blockedByPreset = f.tools.length > 0 && f.tools.every((n) => isBlockedByPreset(n));
						const reason = blockedByPreset ? t("toolsBlockedByPreset", { name: piPresetName }) : undefined;
						const enabled = !blockedByPreset && (state === "on" || state === "partial");
						const offCount = f.tools.filter((n) => disabledTools.has(n)).length;
						const partialText =
							state === "partial" ? ` · ${t("toolStatePartialCount", { n: offCount, m: f.tools.length })}` : "";
						const desc = t(f.descriptionKey as Parameters<typeof t>[0]) + partialText;
						if (f.alwaysOn) {
							return (
								<div key={f.id} className="set-row tool-feature-row">
									<div className="set-row-info">
										<div className="set-row-name">{t(f.labelKey as Parameters<typeof t>[0])}</div>
										<div className="set-row-desc">{desc}</div>
									</div>
									<span className="tool-always-on">{t("toolAlwaysOn")}</span>
									<button
										type="button"
										className="tpl-chip"
										aria-expanded={basicOpen}
										onClick={() => setBasicOpen((v) => !v)}
									>
										{t("toolDetails")}
									</button>
									{basicOpen && (
										<div className="tool-basic-detail">
											{f.tools.map((n) => (
												<code key={n}>{n}</code>
											))}
										</div>
									)}
								</div>
							);
						}
						return (
							<ToggleRow
								key={f.id}
								title={t(f.labelKey as Parameters<typeof t>[0])}
								subtitle={reason ? `${desc} · ${reason}` : desc}
								tip={reason}
								enabled={enabled}
								disabled={!!reason}
								onToggle={() => toggleFeature(f.id, state)}
							/>
						);
					})}
				</div>
			))}

			<hr className="set-sep" />

			{/* 高级工具管理 */}
			<div className="set-field">
				<button
					type="button"
					className="tool-disclosure"
					aria-expanded={advancedOpen}
					onClick={() => setAdvancedOpen((v) => !v)}
				>
					<span className="adv-tool-caret">{advancedOpen ? "▾" : "▸"}</span>
					{t("toolAdvanced")}
				</button>
				{advancedOpen && (
					<AdvancedToolSettings
						disabledTools={disabledTools}
						toggleAgentTool={toggleAgentTool}
						isBlockedByPreset={isBlockedByPreset}
						piPresetName={piPresetName}
						markersEnabled={markersEnabled}
						markers={markers}
						toggleMarker={toggleMarker}
						setMarkersEnabled={setMarkersEnabled}
						pluginsCount={pluginsCount}
						pluginToolGroups={pluginToolGroups}
						disabledPluginTools={disabledPluginTools}
						togglePluginTool={togglePluginTool}
						mcpServers={mcpServers}
						lsp={lsp}
					/>
				)}
			</div>

			{/* 工具执行设置（超时 / 读取目录） */}
			<div className="set-field">
				<button
					type="button"
					className="tool-disclosure"
					aria-expanded={execOpen}
					onClick={() => setExecOpen((v) => !v)}
				>
					<span className="adv-tool-caret">{execOpen ? "▾" : "▸"}</span>
					{t("toolExecSettings")}
				</button>
				{execOpen && (
					<div className="tool-exec-detail">
						<div className="set-row set-field-row">
							<label className="set-row-name" htmlFor="tool-watchdog-timeout">
								{t("toolWatchdogTimeout")}
								<HintTip text={t("toolWatchdogTimeoutDesc")} />
							</label>
							<input
								id="tool-watchdog-timeout"
								className="set-input"
								type="number"
								min={0}
								step={1}
								placeholder={t("toolWatchdogOff")}
								value={watchdogDraft}
								onChange={(e) => setWatchdogDraft(e.target.value)}
								onBlur={() => {
									const raw = watchdogDraft.trim();
									const min = raw === "" ? 20 : Math.max(0, Math.floor(Number(raw) || 0));
									setWatchdogDraft(String(min));
									const ms = min * 60_000;
									if (ms !== settings.toolWatchdogTimeoutMs) setPartial({ toolWatchdogTimeoutMs: ms });
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
							/>
						</div>
						<ToggleRow
							title={t("readDirEnabled")}
							tip={t("readDirEnabledDesc")}
							enabled={settings.readDirEnabled !== false}
							onToggle={() => setPartial({ readDirEnabled: settings.readDirEnabled === false })}
						/>
					</div>
				)}
			</div>

			{/* 持久终端详细设置 */}
			<div className="set-field">
				<button
					type="button"
					className="tool-disclosure"
					aria-expanded={terminalOpen}
					onClick={() => setTerminalOpen((v) => !v)}
				>
					<span className="adv-tool-caret">{terminalOpen ? "▾" : "▸"}</span>
					{t("toolTerminalDetails")}
				</button>
				{terminalOpen && (
					<div className="tool-exec-detail">
						{terminalBlocked && (
							<p className="set-catalog-hint warn">{t("toolsBlockedByPreset", { name: piPresetName })}</p>
						)}
						<ToggleRow
							title={t("terminalBashTakeover")}
							tip={t("terminalBashTakeoverDesc")}
							enabled={settings.terminalBash}
							onToggle={() => setPartial({ terminalBash: !settings.terminalBash })}
						/>
						{settings.terminalBash && (
							<>
								<div className="set-row set-field-row">
									<label className="set-row-name" htmlFor="tb-idle-ms">
										{t("terminalBashIdleMs")}
										<HintTip text={t("terminalBashIdleMsDesc")} />
									</label>
									<input
										id="tb-idle-ms"
										className="set-input"
										type="number"
										min={0}
										step={1000}
										value={idleMsDraft}
										onChange={(e) => setIdleMsDraft(e.target.value)}
										onBlur={() => {
											const n = Math.max(0, Math.floor(Number(idleMsDraft) || 0));
											setIdleMsDraft(String(n));
											if (n !== settings.terminalBashIdleMs) setPartial({ terminalBashIdleMs: n });
										}}
									/>
								</div>
								<div className="set-row set-field-row">
									<label className="set-row-name" htmlFor="tb-max-ms">
										{t("terminalBashMaxForegroundMs")}
										<HintTip text={t("terminalBashMaxForegroundMsDesc")} />
									</label>
									<input
										id="tb-max-ms"
										className="set-input"
										type="number"
										min={0}
										step={1000}
										value={maxMsDraft}
										onChange={(e) => setMaxMsDraft(e.target.value)}
										onBlur={() => {
											const n = Math.max(0, Math.floor(Number(maxMsDraft) || 0));
											setMaxMsDraft(String(n));
											if (n !== settings.terminalBashMaxForegroundMs) setPartial({ terminalBashMaxForegroundMs: n });
										}}
									/>
								</div>
							</>
						)}
					</div>
				)}
			</div>

			<div className="tool-settings-foot">
				<button type="button" className="btn tool-reset-btn" onClick={() => setConfirmReset(true)}>
					<LuRotateCcw /> {t("toolRestoreDefaults")}
				</button>
			</div>
			{confirmReset && (
				<ConfirmDialog
					title={t("toolRestoreDefaults")}
					confirmLabel={t("toolRestoreDefaults")}
					onClose={() => setConfirmReset(false)}
					onConfirm={() => {
						setDisabledAgentTools(resetAgentToolsToDefault());
						setConfirmReset(false);
					}}
				>
					{t("toolRestoreDefaultsConfirm")}
				</ConfirmDialog>
			)}
		</div>
	);
}
