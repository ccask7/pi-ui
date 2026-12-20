import { memo, useEffect, useState } from "react";
import { LuShield, LuShieldOff } from "react-icons/lu";
import type { PermissionOption, UiAgentPreset } from "../types";
import { useT } from "../i18n";
import { appSend } from "../app-globals";
import { Dropdown, DropdownItem } from "./Dropdown";
import { ConfirmDialog } from "./ConfirmDialog";
import { PERMISSION_ORDER, permDescKey, permLabelKey } from "./PermissionBar";
import { sortAgentPresets, type AgentPresetInfo } from "./PresetBar";

interface Props {
	/** 快照当前会话权限值（null = 尚未拉取，回落默认展示）。 */
	current: string | null;
	/** 权限选项表（空 = 运行时不支持权限设置）。 */
	options: PermissionOption[];
	/** 新会话默认权限。 */
	defaultPreset: string;
	/** 会话切换时重置确认态/展开态。 */
	conversationId: string;
	/** 是否把智能体模式并进这个菜单（独立按钮被勾回工具栏时为 false）。 */
	includePresets: boolean;
	preset: AgentPresetInfo | null;
	presets: UiAgentPreset[];
	presetDefault: string;
	/** 空白会话（无消息）才允许切换智能体模式。 */
	blank: boolean;
}

/**
 * 极简输入框的权限 + 智能体模式合并入口：默认只显示一个盾牌图标。
 *  - 默认权限：灰色盾牌；受限权限：盾牌锁定（ShieldOff）图标；完全访问：橙色盾牌 + 简短文字。
 *  - 不支持权限与模式设置时自动隐藏。
 *  - 完全访问仍走二次确认（保留原安全机制）。
 */
export const ComposerMode = memo(function ComposerMode({
	current,
	options,
	defaultPreset,
	conversationId,
	includePresets,
	preset,
	presets,
	presetDefault,
	blank,
}: Props) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [confirmFull, setConfirmFull] = useState(false);
	useEffect(() => {
		setConfirmFull(false);
		setOpen(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [conversationId]);

	const offered = PERMISSION_ORDER.filter((v) => options.some((o) => o.value === v));
	const hasPerm = offered.length > 0;
	const ordered = sortAgentPresets(presets);
	const hasPresets = includePresets && presets.length > 0;
	if (!hasPerm && !hasPresets) return null;

	const effective = current ?? defaultPreset;
	const isCustom = !!current && !offered.includes(current);
	const fullAccess = hasPerm && effective === "danger-full-access";
	const restricted = hasPerm && effective === "read-only";
	const locked = preset?.locked || !blank;

	const pickPerm = (value: string) => {
		if (value === "danger-full-access" && value !== effective) {
			setConfirmFull(true);
			return;
		}
		setOpen(false);
		if (value !== effective) appSend({ type: "permission_set", preset: value });
	};
	const pickPreset = (id: string) => {
		setOpen(false);
		if (blank && id !== preset?.id) appSend({ type: "agent_preset_select", preset: id });
	};

	const confirmDialog = confirmFull ? (
		<ConfirmDialog
			title={t("permFullAccess")}
			confirmLabel={t("ok")}
			danger
			onClose={() => setConfirmFull(false)}
			onConfirm={() => {
				setOpen(false);
				appSend({ type: "permission_set", preset: "danger-full-access" });
			}}
		>
			{t("permConfirmFull")}
		</ConfirmDialog>
	) : null;

	const stateClass = fullAccess ? "full" : restricted ? "restricted" : "default";
	const permTitle = isCustom ? (current ?? t("permCustom")) : t(permDescKey(effective));

	return (
		<>
			<Dropdown
				trigger={
					<>
						{restricted ? <LuShieldOff className="composer-icon" /> : <LuShield className="composer-icon" />}
						{fullAccess && <span className="composer-mode-tag">{t("permFullAccess")}</span>}
					</>
				}
				triggerClassName={`composer-icon-btn composer-mode-btn ${stateClass}`}
				tip={fullAccess ? t("permFullAccess") : permTitle}
				open={open}
				onOpenChange={(v) => {
					setOpen(v);
					if (!v) setConfirmFull(false);
				}}
				align="left"
				direction="up"
				menuClassName="dd-menu-mode"
			>
				{hasPerm && (
					<>
						<div className="dd-header">{t("permSection")}</div>
						{offered.map((v) => {
							const opt = options.find((o) => o.value === v);
							return (
								<DropdownItem
									key={v}
									active={v === effective}
									title={opt?.description ?? t(permDescKey(v))}
									onClick={() => pickPerm(v)}
								>
									<span className="dd-preset-name">
										{t(permLabelKey(v))}
										{v === defaultPreset && <span className="dd-preset-tag">{t("agentPresetDefaultTag")}</span>}
										{v === "danger-full-access" && <span className="dd-preset-tag warn">{t("permFullAccessTag")}</span>}
									</span>
									<span className="dd-preset-desc">{t(permDescKey(v))}</span>
								</DropdownItem>
							);
						})}
					</>
				)}
				{hasPerm && hasPresets && <div className="dd-divider" />}
				{hasPresets && (
					<>
						<div className="dd-header">{t("agentPresetSection")}</div>
						{ordered.map((p) => (
							<DropdownItem
								key={p.id}
								active={p.id === (preset?.id ?? presetDefault)}
								disabled={!!p.broken || locked}
								title={p.broken ?? (locked ? t("agentPresetBlankOnly") : (p.description ?? p.id))}
								onClick={() => pickPreset(p.id)}
							>
								<span className="dd-preset-name">
									{p.name ?? p.id}
									{p.trust === "user" && <span className="dd-preset-tag">{t("agentPresetUser")}</span>}
									{p.id === presetDefault && <span className="dd-preset-tag">{t("agentPresetDefaultTag")}</span>}
									{p.broken && <span className="dd-preset-tag warn">{t("agentPresetBroken")}</span>}
								</span>
								{p.description && !p.broken && <span className="dd-preset-desc">{p.description}</span>}
							</DropdownItem>
						))}
					</>
				)}
			</Dropdown>
			{confirmDialog}
		</>
	);
});
