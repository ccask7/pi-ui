import type { LiveOutput } from "../live-output";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	FiArrowRight,
	FiCheck,
	FiCheckCircle,
	FiChevronDown,
	FiChevronRight,
	FiClock,
	FiCopy,
	FiLoader,
	FiMinus,
	FiSquare,
	FiTerminal,
	FiX,
} from "react-icons/fi";
import type { ToolStatus, UiImageBlock, UiMessage, UiToolCallBlock } from "../types";
import { useT } from "../i18n";
import { openContextMenu } from "../context-menu-state";
// 工具定义说明弹窗（模块级 store：卡片只负责发打开请求，弹窗挂在 App 上）。
import { openToolInfo } from "../tool-info-state";
import type { UiSlotEntry } from "../ui-slots";
import { parseDelegateArgs, shortenPath, toolArgHints, type DelegateField } from "../tool-args";
import { PRESENT_FILES_TOOL_NAME } from "../../../server/tool-manager.js";
import { parsePresentArgs } from "../present-items";
import { PresentedFiles } from "./PresentedFiles";
import { OnDemandImage } from "./OnDemandImage";

/** Kill just the running bash command(s) — the agent run itself continues. */
export type KillBashHandler = () => void;

const TOOL_ICONS: Record<string, string> = {
	bash: "$",
	delegate_task: "◈",
	read: "📄",
	write: "✍️",
	edit: "✏️",
	edit_soft: "✏️",
	grep: "🔍",
	find: "🧭",
	ls: "📂",
	[PRESENT_FILES_TOOL_NAME]: "🖼",
};

function toolIcon(name: string): string {
	return TOOL_ICONS[name] ?? "🛠";
}

export const ToolCallBlock = memo(function ToolCallBlock({
	block,
	result,
	liveOutput,
	streaming,
	status,
	onKillBash,
	wrap = true,
	showImages = true,
	forceOpen = false,
	uiContextToolCall,
	onUiAction,
}: {
	block: UiToolCallBlock;
	result?: UiMessage;
	liveOutput?: LiveOutput;
	streaming: boolean;
	status?: ToolStatus;
	/** Kill the running bash command (bash cards only, while running). */
	onKillBash?: KillBashHandler;
	/** 设置面板「完整显示工具」开关：true（开）→ 工具始终完整展开；
	 *  false（关）→ 默认折叠，点击展开。 */
	wrap?: boolean;
	/** 设置面板「直接显示工具结果图片」开关：false → 不渲染缩略图
	 *  （快照仍带图；纯展示门，服务端不做开关分支）。 */
	showImages?: boolean;
	/** 会话内搜索打开时强制展开（折叠内容不在 DOM，搜索索引搜到的词会
	 *  “展开后看不到”——见 ThinkingBlock.forceOpen）。 */
	forceOpen?: boolean;
	/** `contextmenu.toolcall` 槽位的最终条目（宿主用 buildUiSlots 算好）：右键**卡头**
	 *  （工具名那一行）时弹宿主唯一的右键菜单。宿主内置的 `host:tool-info` 由本组件
	 *  自己分派（打开定义弹窗），其余条目交回 onUiAction（插件动作）。 */
	uiContextToolCall?: UiSlotEntry[];
	/** 插件条目的动作分发（view 切视图 / action 交给插件）。 */
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}) {
	const t = useT();
	// null = 未手动点过 → 跟随开关：wrap=true（开）→ 全部展开；wrap=false（关）→ 全部折叠。
	// 与 ThinkingBlock 一致——开关切换时自动折叠/展开所有未手动点过的工具。
	// 例外：present_files（展示文件）默认展开——它的正文就是内容本身（图片/视频
	// 在折叠态下等于没展示），折叠开关的意图不是「把卡片藏起来」。
	const [open, setOpen] = useState<boolean | null>(null);
	const isPresent = block.name === PRESENT_FILES_TOOL_NAME;
	const expanded = open ?? (isPresent ? true : wrap);
	// 搜索期间 forceOpen 只是“视口展开”，用户 open 状态不受影响
	const shown = expanded || forceOpen;
	const [copied, setCopied] = useState(false);

	const running = !result && streaming && !status;
	const isBashRunning = block.name === "bash" && running;
	const done = result !== undefined;
	/** Command finished (tool_status fired) but the authoritative toolResult
	 *  message hasn't landed in a snapshot yet — the model is still chewing on
	 *  the result. */
	const waitingModel = !result && !!status;
	const isError = result?.isError ?? status?.isError ?? false;

	/** 工具结果里的图片（web_shot 截图、read 读到的图……）：开关开着就在卡片里
	 *  直接出缩略图（折叠态也可见 —— 「直接显示出来」），点击进灯箱看大图。
	 *  只认 data: 内联图（服务端 serialize.ts 只下发这种；远端 URL 不内联展示）。 */
	const resultImages = useMemo(() => {
		if (!showImages) return [];
		const content = result?.content ?? [];
		return content.filter((b): b is UiImageBlock => {
			if (b.type !== "image") return false;
			const img = b as UiImageBlock;
			return (
				(typeof img.dataUrl === "string" && img.dataUrl.startsWith("data:")) ||
				(typeof img.imageRef === "string" && img.imageRef.length > 0)
			);
		});
	}, [showImages, result]);
	const [zoomed, setZoomed] = useState<UiImageBlock | null>(null);
	useEffect(() => {
		if (!zoomed) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setZoomed(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [zoomed]);
	const isDelegate = block.name === "delegate_task";
	const delegateArgs = isDelegate ? parseDelegateArgs(block.argumentsText) : {};
	// 展示文件卡片：参数（路径清单）在流式期间可能是半截 JSON，解析失败就回落到
	// 原文展示；卡片内容本体不依赖 details（它只让 kind/size/摘录更准）。
	const presentArgs = useMemo(
		() => (isPresent ? parsePresentArgs(block.argumentsText) : null),
		[isPresent, block.argumentsText],
	);
	// 跳到子代理对话：首选结果 details 里的 convId（服务端拼装时写入），
	// 老快照没有 details 时从结果文本里认 sa-<8hex>（与 spawn 文案格式对应）。
	const detailsConv =
		isDelegate && result && typeof result.details === "object" && result.details !== null
			? ((result.details as Record<string, unknown>).convId as string | undefined)
			: undefined;
	const lookupDelegate = isDelegate && done && (typeof detailsConv !== "string" || !detailsConv);
	const rawOutput = useMemo(() => {
		if (!shown && !lookupDelegate) return "";
		return result ? result.content.map((b) => (b.type === "text" ? b.text : "")).join("") : (liveOutput?.text ?? "");
	}, [shown, lookupDelegate, result, liveOutput]);
	const delegateConvId = lookupDelegate ? /sa-[0-9a-f]{8}/.exec(rawOutput)?.[0] : detailsConv;
	const output =
		shown && !result && liveOutput?.omitted ? t("liveOutputOmitted", { n: liveOutput.omitted }) + rawOutput : rawOutput;

	// 记录工具执行耗时：
	// 1. 优先取 result?.durationMs（若服务端在 toolResult 消息上附带了耗时）
	// 2. 其次取 status?.durationMs（流式阶段 tool_status 事件带回的实时耗时）
	// 3. 用 ref 缓存曾经捕获到的 durationMs，确保 status 被 prune 或状态切到 done 后耗时不丢失
	const durationMsRef = useRef<number | undefined>(undefined);
	if (status?.durationMs !== undefined) {
		durationMsRef.current = status.durationMs;
	}
	const resultDuration = (result as unknown as { durationMs?: number } | undefined)?.durationMs;
	if (typeof resultDuration === "number") {
		durationMsRef.current = resultDuration;
	}
	const durationMs =
		typeof resultDuration === "number" ? resultDuration : (status?.durationMs ?? durationMsRef.current);

	const statusClass = isError ? "err" : done ? "ok" : running || waitingModel ? "run" : "idle";
	let statusLabel = isError
		? t("error")
		: done
			? t("done")
			: running
				? t("running")
				: waitingModel
					? t("toolDoneWaitingModel")
					: t("toolQueued");
	const duration = (waitingModel || done) && durationMs !== undefined ? formatDuration(durationMs) : "";
	if ((waitingModel || done) && duration) statusLabel = `${statusLabel} · ${duration}`;

	// tool_status doesn't carry the exit code for successful bash runs (only
	// failures embed "exited with code N" in the error text); show it when known.
	const exitHint = waitingModel && status?.exitCode !== undefined ? `exit ${status.exitCode}` : "";

	// 卡头右侧提示：任何工具都从参数里安全取路径/超时（AI 填错也只是不显示，见
	// tool-args.ts）；bash 类的命令行给正文的终端行，折叠时卡头跟一小段预览。
	// delegate_task 额外取 agent 名。
	const hints = toolArgHints(block.argumentsText);
	const bashCommand = block.name === "bash" ? hints.command : undefined;
	// 折叠预览：只取首行（空白压成单空格），80 字截断；多行折成 +N 后缀。
	// 完整命令放 title 悬浮里；展开时正文有完整终端行，这里不再显示。
	const collapsedCmd = !shown && bashCommand ? collapsedBashPreview(bashCommand) : undefined;

	const copyArgs = () => {
		if (block.argumentsText) {
			void navigator.clipboard.writeText(block.argumentsText);
			setCopied(true);
			setTimeout(() => setCopied(false), 1200);
		}
	};

	/** 该槽位当前有没有可显示的东西：一条都没有就别抢浏览器菜单（同 Message.tsx 的口径：
	 *  hidden 跳过、divider 不算内容）。 */
	const ctxMenuAvailable = (uiContextToolCall ?? []).some((e) => e && e.hidden !== true && e.kind !== "divider");

	/**
	 * 右键**卡头**（工具名那一行）→ 宿主的通用右键菜单（contextmenu.toolcall 槽位）。
	 *
	 * 与 Message.tsx 的右键消息同款取舍：
	 *  1. 点在 `pre` / `code` / `a` / `input` / `textarea` / contenteditable 上 —— 让浏览器菜单
	 *     干活（复制代码、打开链接、系统粘贴），抢了是净损失（卡头里没有这些，但卡头是
	 *     整张卡的一部分，展开后正文就在下方，保险起见仍然判一下）。
	 *  2. 页面里已有选中文本 —— 用户正在选字准备复制，此时右键的意图是复制/搜索。
	 *  3. 该槽位没有可用条目 —— 没有菜单可给，就别 preventDefault。
	 * 其余情况 preventDefault + stopPropagation：工具卡自己的菜单优先，且不让事件冒到
	 * 整条消息的右键处理上（否则会又弹一个消息菜单把它顶掉）。
	 */
	const onHeadContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
		if (!ctxMenuAvailable) return;
		const el = e.target;
		if (el instanceof Element && el.closest("pre, code, a, input, textarea, [contenteditable='true']")) return;
		const sel = window.getSelection?.();
		if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
		e.preventDefault();
		e.stopPropagation();
		openContextMenu({
			x: e.clientX,
			y: e.clientY,
			slot: "contextmenu.toolcall",
			// target.id = 本次工具调用的 toolCallId（菜单条目的分派要靠它认工具）。
			target: { id: block.id, kind: "toolcall", label: block.name },
			entries: uiContextToolCall ?? [],
			// 宿主内置条目的分派器：工具名只有本组件知道，App 只知道插件动作。
			onHostAction: (entry) => {
				if (entry.id === "host:tool-info") {
					openToolInfo(block.name);
					return undefined;
				}
				onUiAction?.(entry);
				return undefined;
			},
		});
	};

	return (
		<div className={`toolcall ${statusClass}`}>
			<div
				className="chead toolcall-head"
				role="button"
				tabIndex={0}
				aria-expanded={shown}
				title={shown ? t("collapseMsg") : t("expandMsg")}
				onClick={() => setOpen(!expanded)}
				onContextMenu={onHeadContextMenu}
				onKeyDown={(e) => {
					if (e.target !== e.currentTarget) return;
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						setOpen(!expanded);
					}
				}}
			>
				<button
					type="button"
					className="chead-toggle toolcall-toggle"
					title={shown ? t("collapseMsg") : t("expandMsg")}
					aria-label={shown ? t("collapseMsg") : t("expandMsg")}
					aria-expanded={shown}
					onClick={(e) => {
						e.stopPropagation();
						setOpen(!expanded);
					}}
				>
					{shown ? <FiChevronDown /> : <FiChevronRight />}
				</button>
				<span className="chead-icon toolcall-icon">{toolIcon(block.name)}</span>
				<span className="chead-title toolcall-name">{block.name}</span>
				<span
					className="toolcall-status"
					title={exitHint ? `${statusLabel} · ${exitHint}` : statusLabel}
					aria-label={exitHint ? `${statusLabel} · ${exitHint}` : statusLabel}
				>
					{isError ? <FiX /> : done ? <FiCheck /> : running ? <FiLoader /> : waitingModel ? <FiClock /> : <FiMinus />}
				</span>
				{duration && (
					<span
						className="toolcall-duration toolcall-timeout"
						style={{ marginLeft: -2, fontFamily: "var(--mono)" }}
						title={exitHint ? `${statusLabel} · ${exitHint}` : statusLabel}
					>
						{duration}
					</span>
				)}
				{collapsedCmd && (
					<span className="toolcall-cmd" title={bashCommand}>
						$ {collapsedCmd}
					</span>
				)}
				{hints.path && (
					<span className="toolcall-path" title={hints.path}>
						{shortenPath(hints.path)}
					</span>
				)}
				{hints.timeout && <span className="toolcall-timeout">⏱ {hints.timeout}</span>}
				{isDelegate && hints.agent && (
					<span className="toolcall-agent" title={hints.agent}>
						◈ {hints.agent}
					</span>
				)}
				<span className="toolcall-spacer" />
				{isBashRunning && onKillBash && (
					<button
						type="button"
						className="toolcall-kill"
						title={t("stopBashTip")}
						onClick={(e) => {
							e.stopPropagation();
							onKillBash?.();
						}}
					>
						<FiSquare />
						<span>{t("stopBash")}</span>
					</button>
				)}
				{isDelegate && done && delegateConvId && (
					<button
						type="button"
						className="toolcall-open"
						title={t("delegateOpenSubagent")}
						onClick={(e) => {
							e.stopPropagation();
							window.dispatchEvent(new CustomEvent<string>("ccui:switch-conversation", { detail: delegateConvId }));
						}}
					>
						<FiArrowRight />
						<span>{t("delegateOpenSubagent")}</span>
					</button>
				)}
				<button
					type="button"
					className="chead-copy toolcall-copy"
					title={t("copyArgs")}
					onClick={(e) => {
						e.stopPropagation();
						copyArgs();
					}}
				>
					{copied ? <FiCheckCircle /> : <FiCopy />}
				</button>
			</div>
			{resultImages.length > 0 && (
				<div className="toolcall-images">
					{resultImages.map((img, i) => (
						<div
							key={`${result?.id ?? block.id}-${i}`}
							className="toolcall-image"
							role="button"
							tabIndex={0}
							title={t("toolImageZoom")}
							aria-label={t("toolImageZoom")}
							onClick={(e) => {
								e.stopPropagation();
								setZoomed(img);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									setZoomed(img);
								}
							}}
						>
							<OnDemandImage image={img} alt={`tool result image ${i + 1}`} variant="tool" />
						</div>
					))}
				</div>
			)}
			{zoomed &&
				createPortal(
					<div className="img-lightbox" role="dialog" aria-label={t("toolImageZoom")} onClick={() => setZoomed(null)}>
						<OnDemandImage image={zoomed} alt="tool result preview" variant="message" priority="user" />
					</div>,
					document.body,
				)}
			{shown && (
				<div className="toolcall-body">
					{isPresent && presentArgs ? (
						<PresentedFiles
							args={presentArgs}
							details={result?.details}
							toolCallId={result?.toolCallId ?? block.id}
							resultTimestamp={result?.timestamp}
						/>
					) : isDelegate ? (
						<DelegateBrief args={delegateArgs} />
					) : (
						block.argumentsText && (
							<div className="toolcall-args">
								{bashCommand ? <TerminalCommand command={bashCommand} /> : <pre>{block.argumentsText}</pre>}
							</div>
						)
					)}
					{output.length > 0 && (
						<div className="toolcall-output">
							<div className="toolcall-output-label">
								{isError ? t("errorOutput") : t("output")}
								{(running || waitingModel) && <span className="cursor" />}
							</div>
							<pre>{output}</pre>
						</div>
					)}
					{running && output.length === 0 && (
						<div className="toolcall-waiting">
							<span className="cursor" /> {t("waitingOutput")}
						</div>
					)}
					{waitingModel && output.length === 0 && (
						<div className="toolcall-waiting">
							<span className="cursor" /> {t("waitingModel")}
						</div>
					)}
				</div>
			)}
		</div>
	);
});

/** Pretty-print a bash tool call's command line as a terminal row. */
function TerminalCommand({ command }: { command: string }) {
	return (
		<div className="termline">
			<FiTerminal className="termline-icon" />
			<code>{command}</code>
		</div>
	);
}

/** 派单卡片正文：六段式结构化展示（只渲染非空段；脏参数解析出空对象时回落原文）。 */
function DelegateBrief({ args }: { args: Partial<Record<DelegateField | "agent" | "model", string>> }) {
	const t = useT();
	const sections: { field: DelegateField; label: string }[] = [
		{ field: "task", label: t("delegateSecTask") },
		{ field: "expected_outcome", label: t("delegateSecExpected") },
		{ field: "required_tools", label: t("delegateSecTools") },
		{ field: "must_do", label: t("delegateSecMustDo") },
		{ field: "must_not_do", label: t("delegateSecMustNotDo") },
		{ field: "context", label: t("delegateSecContext") },
	];
	const shown = sections.filter(({ field }) => args[field]?.trim());
	if (shown.length === 0) return null;
	return (
		<div className="delegate-brief">
			{shown.map(({ field, label }) => (
				<div className="delegate-sec" key={field}>
					<div className="delegate-sec-label">{label}</div>
					<div className="delegate-sec-text">{args[field]}</div>
				</div>
			))}
		</div>
	);
}

/** 折叠态 bash 命令预览：首行空白归一后取 80 字，多行追加 `+N` 后缀。
 *  输入脏（空串/全空白）返回 undefined——卡头不显示。 */
export function collapsedBashPreview(command: string): string | undefined {
	const lines = command.split("\n");
	const first = lines[0].replace(/\s+/g, " ").trim();
	if (!first) return undefined;
	const rest = lines.length - 1;
	const short = first.length > 80 ? `${first.slice(0, 80)}…` : first;
	return rest > 0 ? `${short} +${rest}` : short;
}

/** "45ms" / "1.2s" / "1m 05s" — for tool execution duration. */
export function formatDuration(ms?: number): string {
	if (ms === undefined || ms < 0 || !Number.isFinite(ms)) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const totalSec = ms / 1000;
	if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
	const m = Math.floor(totalSec / 60);
	const s = Math.round(totalSec % 60);
	return `${m}m ${String(s).padStart(2, "0")}s`;
}
