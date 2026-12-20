import { useState } from "react";
import { LuCamera, LuChevronRight, LuLayoutTemplate, LuMic, LuPaperclip, LuPlus, LuWrench } from "react-icons/lu";
import { useT } from "../i18n";
import type { UiSlotEntry } from "../ui-slots";
import { Dropdown } from "./Dropdown";

interface Props {
	/** 是否在菜单里提供「添加文件」/「提示词模板」（这两条被用户单独勾回工具栏时不重复出现）。 */
	showFile: boolean;
	showTemplates: boolean;
	onPickFile: () => void;
	onPickTemplates: () => void;
	/** 插件工具（composer.actions 里 align=start 的插件 action 条目，保持原顺序）。 */
	plugins: UiSlotEntry[];
	onPluginAction: (entry: UiSlotEntry) => void;
	disabled?: boolean;
}

/**
 * 输入框左侧「＋」菜单：附件、提示词模板、插件工具统一收纳。
 * 向上展开；无插件时自动隐藏插件分组；点击外部 / Esc 关闭（Dropdown 自带）。
 */
export function ComposerPlusMenu({
	showFile,
	showTemplates,
	onPickFile,
	onPickTemplates,
	plugins,
	onPluginAction,
	disabled = false,
}: Props) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [pluginsOpen, setPluginsOpen] = useState(false);
	const hasAny = showFile || showTemplates || plugins.length > 0;
	if (!hasAny) return null;
	const close = () => {
		setOpen(false);
		setPluginsOpen(false);
	};

	return (
		<Dropdown
			trigger={<LuPlus className="composer-icon" />}
			triggerClassName="composer-icon-btn composer-plus-btn"
			tip={t("composerMore")}
			open={open}
			onOpenChange={(v) => {
				setOpen(v);
				if (!v) setPluginsOpen(false);
			}}
			align="left"
			direction="up"
			menuClassName="dd-menu-plus"
		>
			{showFile && (
				<button
					type="button"
					className="dd-item dd-plus-item"
					disabled={disabled}
					onClick={() => {
						close();
						onPickFile();
					}}
				>
					<LuPaperclip className="dd-plus-icon" />
					<span>{t("composerAddFile")}</span>
				</button>
			)}
			{showTemplates && (
				<button
					type="button"
					className="dd-item dd-plus-item"
					onClick={() => {
						close();
						onPickTemplates();
					}}
				>
					<LuLayoutTemplate className="dd-plus-icon" />
					<span>{t("composerTemplates")}</span>
				</button>
			)}
			{plugins.length > 0 && (
				<>
					{(showFile || showTemplates) && <div className="dd-divider" />}
					<div className="dd-plus-sub">
						<button
							type="button"
							className="dd-item dd-plus-item dd-plus-plugins"
							aria-expanded={pluginsOpen}
							onClick={() => setPluginsOpen((v) => !v)}
						>
							<LuWrench className="dd-plus-icon" />
							<span>{t("composerPluginTools")}</span>
							<LuChevronRight className="dd-plus-sub-caret" />
						</button>
						{pluginsOpen && (
							<div className="dd-plus-submenu">
								{plugins.map((entry, i) => (
									<button
										type="button"
										key={`${entry.id}#${i}`}
										className="dd-item dd-plus-item"
										title={entry.hint || entry.label}
										onClick={() => {
											close();
											onPluginAction(entry);
										}}
									>
										{entry.icon === "mic" ? (
											<LuMic className="dd-plus-icon" />
										) : entry.icon === "camera" ? (
											<LuCamera className="dd-plus-icon" />
										) : entry.icon ? (
											<span className="dd-plus-glyph">{entry.icon}</span>
										) : null}
										<span>{entry.label || entry.id}</span>
									</button>
								))}
							</div>
						)}
					</div>
				</>
			)}
		</Dropdown>
	);
}
