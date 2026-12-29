import type { LiveOutput } from "../live-output";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFloatingPanel } from "../use-floating-panel";
import {
	FiArchive,
	FiBookOpen,
	FiCheckCircle,
	FiChevronDown,
	FiChevronRight,
	FiChevronUp,
	FiCode,
	FiCopy,
	FiEdit3,
	FiFileText,
	FiGitBranch,
	FiImage,
	FiMoreHorizontal,
	FiRotateCcw,
	FiRefreshCw,
	FiX,
	FiZap,
} from "react-icons/fi";
import type {
	PromptAttachment,
	ToolStatus,
	UiBashBlock,
	UiContentBlock,
	UiImageBlock,
	UiMessage,
	UiTextBlock,
} from "../types";
import { Markdown, PluginWidgetBlock } from "./Markdown";
import { openFilePreview } from "../file-preview-bridge";
import { localFileLink } from "../local-file-link";
import { StreamMarkdown } from "./StreamMarkdown";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallBlock } from "./ToolCallBlock";
import { OnDemandImage } from "./OnDemandImage";
import { ActivityGroup } from "./ActivityGroup";
import { asThinking, asToolCall, isStageAssistantMessage, turnConclusion, type TurnActivity } from "../activity-turns";
import { useT, type Translate } from "../i18n";
import { parseSkillBlock, type SkillBlock } from "../skill-block";
import { isRasterImage, fileToProcessedImage } from "../image-paste";
import { openContextMenu } from "../context-menu-state";
import { messageMarkdown, messagePlainText } from "../copy-text";
import { openExportImage, toggleExportImageSelect, useExportImage } from "../export-image-state";
import { hasMessageWidget } from "../plugin-fence";
import { openRollbackDialog } from "../rollback-state";
import type { UiSlotEntry } from "../ui-slots";
import { appSend } from "../app-globals";
import { blobToDataUrl, resolveImageBlockDataUrl } from "../image-store";
import { appUrl } from "../base-url";
import type { EditPromptAttachment } from "../question-attachments";

/** 编辑重问编辑器里直接拖入/粘贴文件的上限（与服务端 MAX_UPLOAD_BYTES 一致）。 */
const MAX_EDIT_UPLOAD_BYTES = 20 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Narrowing guards. UiContentBlock is an open union (its last member is
// `{ type: string; [k: string]: unknown }`), so plain `switch` narrowing does
// not work — same pattern pi-vsc uses in shared/blocks.ts.
// ---------------------------------------------------------------------------

export function asText(block: UiContentBlock): UiTextBlock | null {
	return block.type === "text" && typeof (block as UiTextBlock).text === "string" ? (block as UiTextBlock) : null;
}

export function asImage(block: UiContentBlock): UiImageBlock | null {
	if (block.type !== "image") return null;
	const img = block as UiImageBlock;
	return typeof img.dataUrl === "string" || typeof img.imageRef === "string" ? img : null;
}

export function asBash(block: UiContentBlock): UiBashBlock | null {
	return block.type === "bash" && typeof (block as UiBashBlock).command === "string" ? (block as UiBashBlock) : null;
}

/** Editor chip kind: raster image (thumb), restored upload (uploadPath),
 *  newly-added raw file (fileData) or workspace-path attachment. */
type EditAttKind = "image" | "upload" | "file" | "path";
function editAttKind(att: EditPromptAttachment): EditAttKind {
	if (att.imageData || att.imageRef || att.imageUrl) return "image";
	if (att.uploadPath) return "upload";
	if (att.fileData) return "file";
	return "path";
}

/** Tooltip label for an editor chip (reuses the chat-input attachment i18n). */
function editAttLabel(att: EditPromptAttachment, t: Translate): string {
	if (att.imageData || att.imageRef || att.imageUrl) return t("attachImage", { name: att.name ?? "image" });
	if (att.uploadPath) return t("attachFile", { name: att.name ?? att.uploadPath });
	if (att.fileData) return t("attachFile", { name: att.name ?? "file" });
	const base = att.path.split("/").pop() ?? att.path;
	if (att.mode === "lines" && att.lines)
		return t("attachLines", {
			path: base,
			start: att.lines.start,
			end: att.lines.end,
		});
	if (att.mode === "page") return t("attachPage", { name: att.name ?? att.path });
	if (att.mode === "conversation") return t("attachConversation", { name: att.name ?? att.path });
	if (att.mode === "reference") return t("refOnly", { path: base });
	return t("attachContent", { path: base });
}

/**
 * 工具条图标：宿主的 icon 是**词表名**（`"edit"` / `"copy"`，见 ui-slots.ts 末尾那份词表），
 * 直接当文本画出来就是一个英文单词；插件条目的 icon 按协议本来就是 emoji / 单个符号。
 * 判定口径与 context-menu-state.ts 的 `contextMenuGlyph` 保持一致（那边画 unicode 字形，
 * 这边画 react-icons —— 本组件已经引了这几个图标，不为图标新增依赖）。
 */
const SLOT_ICONS: Record<string, ReactNode> = {
	edit: <FiEdit3 />,
	copy: <FiCopy />,
	branch: <FiGitBranch />,
	undo: <FiRotateCcw />,
	text: <FiFileText />,
	markdown: <FiCode />,
	image: <FiImage />,
	x: <FiX />,
};

/** 条目图标：词表命中 → react-icons；emoji/符号短串 → 原样文本；其余（含空）→ 通用图标。 */
function slotIcon(icon?: string): ReactNode {
	const s = (icon ?? "").trim();
	if (!s) return <FiZap />;
	const known = SLOT_ICONS[s.toLowerCase()];
	if (known) return known;
	// 不含字母数字（纯 emoji / 符号）且长度 ≤ 4（emoji 带修饰符可能占 2 个 code unit）。
	if (!/[\p{L}\p{N}]/u.test(s) && s.length <= 4) return <span className="msg-action-glyph">{s}</span>;
	return <FiZap />;
}

/** 压成一行 + 截断（右键菜单的 target.label 用：菜单与读屏只该看到一小段纯文本）。 */
function truncateText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 只在展开时挂载浮层和监听器，避免长会话给每条消息都注册滚动事件。 */
function MessageActionPanel({
	anchor,
	close,
	children,
}: {
	anchor: HTMLButtonElement;
	close: (restoreFocus?: boolean) => void;
	children: ReactNode;
}) {
	const { panelRef, pos, style } = useFloatingPanel({ anchor, onClose: close });
	const ready = !!pos;
	const enabledItems = () =>
		Array.from(panelRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), select:not(:disabled)") ?? []);
	useEffect(() => {
		if (ready) enabledItems()[0]?.focus({ preventScroll: true });
		// panelRef 稳定；ready 变 true 时面板已挂载，直接找第一个可用条目。
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ready, panelRef]);
	return createPortal(
		<div
			className="dd-menu msg-action-panel"
			ref={panelRef}
			style={style}
			role="group"
			aria-label={anchor.getAttribute("aria-label") ?? undefined}
			onContextMenu={(e) => e.stopPropagation()}
			onBlur={(e) => {
				if (e.relatedTarget && e.relatedTarget !== anchor && !e.currentTarget.contains(e.relatedTarget)) close(false);
			}}
			onKeyDown={(e) => {
				if (e.target instanceof HTMLSelectElement || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
				const items = enabledItems();
				if (items.length === 0) return;
				const current = items.indexOf(document.activeElement as HTMLElement);
				const delta = e.key === "ArrowDown" ? 1 : -1;
				const next = current < 0 ? (delta > 0 ? 0 : items.length - 1) : (current + delta + items.length) % items.length;
				e.preventDefault();
				items[next]?.focus();
			}}
			onClick={(e) => {
				if (e.target instanceof Element && e.target.closest("button")) close();
			}}
			onChange={() => close()}
		>
			{children}
		</div>,
		document.body,
	);
}

function MessageMore({ children, feedback }: { children: ReactNode; feedback?: { ok: boolean } }) {
	const t = useT();
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const close = (restoreFocus = true) => {
		if (restoreFocus) anchor?.focus({ preventScroll: true });
		setAnchor(null);
	};
	const hint = feedback ? t(feedback.ok ? "copied" : "copyFailed") : t("more");
	return (
		<>
			<button
				type="button"
				className="msg-action msg-more"
				aria-label={t("more")}
				title={hint}
				aria-expanded={!!anchor}
				onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
			>
				{feedback ? feedback.ok ? <FiCheckCircle /> : <FiX /> : <FiMoreHorizontal />}
			</button>
			{anchor && (
				<MessageActionPanel anchor={anchor} close={close}>
					{children}
				</MessageActionPanel>
			)}
		</>
	);
}

/** 插件动作透传的消息目标：id = 消息 ID，kind 固定 message，label = 可读摘要。 */
export type UiActionTarget = { id: string; kind?: string; label?: string; conversationId?: string };

interface MessageProps {
	collabRequest?: import("../collab-workspace").CollabRequest;
	projectCwd?: string;
	message: UiMessage;
	/** 这条消息所属对话 ID；随插件动作目标透传，用于多会话精确回溯来源。 */
	conversationId?: string;
	/** 会话稳定标识/文件：编辑提交时随请求发送，旧提交在切换/重开后由服务端拒绝。 */
	sessionId?: string;
	sessionFile?: string;
	/** 同一用户回合的聚合工作记录；未提供时兼容单消息独立渲染。 */
	turnActivity?: TurnActivity;
	/** toolResult messages by toolCallId (precomputed in MessageList, memoized). */
	toolResults: ReadonlyMap<string, UiMessage>;
	liveOutputs: ReadonlyMap<string, LiveOutput>;
	/** tool_status entries (tool_execution_end) by toolCallId. */
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	/** 当前会话是否正在生成（控制改变会话结构的操作：编辑/派生/回滚）。 */
	isConversationStreaming: boolean;
	/** 这条消息自身是否正在生成（控制流式渲染与复制/重试等单消息操作）。 */
	isMessageStreaming: boolean;
	/** True when this is the last rendered message (stream cursor + live blocks). */
	isLast: boolean;
	/** Edit-and-re-ask handler (user messages only). Stable identity — Message is memoized.
	 *  Attachments are the images kept from the original message plus any newly
	 *  pasted/dropped ones; they re-fill the visual context the fork drops. */
	onEdit?: (
		messageId: string,
		text: string,
		attachments?: PromptAttachment[],
		target?: { conversationId?: string; sessionId?: string; sessionFile?: string },
	) => boolean | void;
	/** Original attachments attached to this question (precomputed in MessageList
	 *  from the attachment-card run that follows it): pasted/uploaded images
	 *  (imageData or temporary imageRef), uploaded files (uploadPath) and
	 *  workspace-path attachments (path+mode) — restored in the editor because
	 *  fork(entry.parent) drops the persisted attachment asides. */
	questionAttachments?: EditPromptAttachment[];
	/** Kill the running bash command from its tool card (agent run continues). */
	onKillBash?: () => void;
	/** Manually retry the last failed model call (red error on the LAST message
	 *  while idle). Wired to the server `retry_last` message. */
	onRetry?: () => void;
	/** When set, shows a collapse button (message was expanded from the collapsed view). */
	onCollapse?: (messageId: string) => void;

	/** Question-nav tag (user questions only): ordinal, active highlight, jump. */
	qnIndex?: number;
	qnActive?: boolean;
	onJump?: (messageId: string) => void;
	/** 思考文本是否换行（设置面板开关；false = 不换行横向滚动）。 */
	thinkingWrap?: boolean;
	/** 工具调用是否默认展开（设置面板开关；false = 默认折叠）。 */
	toolsWrap?: boolean;
	/** 工具结果图片直接显示（设置面板开关；false = 不渲染缩略图）。 */
	toolImages?: boolean;
	/** 会话内搜索打开：强制展开思考/工具卡/附件卡/技能卡——折叠内容不在
	 *  DOM，折叠层搜索索引搜到的词会“展开后看不到”。不改变用户折叠状态。 */
	searchActive?: boolean;
	/** 新插入的压缩摘要卡：首次渲染即自动展开一次，之后用户可手动收起
	 *  （收起后不再自动打开）。 */
	autoExpand?: boolean;

	/** `message.actions` 槽位的最终条目（宿主用 buildUiSlots 算好）。
	 *  **数组顺序 = 渲染顺序**（排序是宿主的活）。
	 *  缺省（undefined）= 宿主还没接线 → 回落到内置的硬编码「编辑重问」，行为与旧版一致；
	 *  传了（哪怕空数组）= 完全数据驱动（见 Message 里的 renderMessageActions）。
	 *  提示：请把 `uiSlots["message.actions"]` 原样透传 —— Message 是 memo 的，中间
	 *  `?? []` 新建数组会让整条消息每次渲染都白重建。 */
	uiMessageActions?: UiSlotEntry[];
	/** `contextmenu.message` 槽位的最终条目：右键消息时用它们弹宿主唯一的右键菜单。
	 *  （ContextMenu 实例由 App 渲染，这里只负责 openContextMenu。） */
	uiContextMessage?: UiSlotEntry[];
	/** `contextmenu.toolcall` 槽位的最终条目：右键**工具卡的卡头**（工具名那一行）时用它们
	 *  弹菜单（今天只有宿主内置的「显示工具详细信息」，插件也可贡献）。
	 *  与 uiContextMessage 同一口径：数组顺序 = 渲染顺序，hidden 跳过。 */
	uiContextToolCall?: UiSlotEntry[];
	/** 点一个插件条目的回调（宿主按 kind 分发 view/action）。内置条目（host:msg-*）由本
	 *  组件自己处理，不会走这里 —— 避免「宿主与组件都处理一遍」的双分发。
	 *  第三参数是触发动作的消息目标（插件据此定位整条消息与来源）。 */
	onUiAction?: (item: UiSlotEntry, value?: string, target?: UiActionTarget) => void;
}

export const Message = memo(function Message({
	message,
	collabRequest,
	projectCwd,
	conversationId,
	sessionId,
	sessionFile,
	turnActivity,
	toolResults,
	liveOutputs,
	toolStatuses,
	isConversationStreaming,
	isMessageStreaming,
	isLast,
	onEdit,
	onKillBash,
	onRetry,
	onCollapse,
	questionAttachments,

	qnIndex,
	qnActive,
	onJump,
	thinkingWrap,
	toolsWrap,
	toolImages,
	searchActive,
	autoExpand,
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	onUiAction,
}: MessageProps) {
	const t = useT();
	// Inline edit-and-re-ask editor (user messages only).
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	// Attachments kept for the edited message: pre-filled from the original
	// message's attachment cards (fork drops persisted asides — they live on
	// the old branch past the fork point), extended by paste/drop. Mix of
	// imageData (pasted images), uploadPath (restored uploads), fileData
	// (newly added files) and path+mode (workspace attachments).
	const [editAttachments, setEditAttachments] = useState<EditPromptAttachment[]>([]);
	const [editSubmitting, setEditSubmitting] = useState(false);
	const streamingRef = useRef(isConversationStreaming);
	streamingRef.current = isConversationStreaming;
	const editTokenRef = useRef(0);
	const editAbortRef = useRef<AbortController | null>(null);
	const editTargetRef = useRef({ conversationId, sessionId, sessionFile });
	editTargetRef.current = { conversationId, sessionId, sessionFile };
	const invalidateEdit = () => {
		editTokenRef.current += 1;
		editAbortRef.current?.abort();
		editAbortRef.current = null;
	};
	useEffect(
		() => () => {
			editTokenRef.current += 1;
			editAbortRef.current?.abort();
			editAbortRef.current = null;
		},
		[conversationId, sessionId, sessionFile],
	);
	const [editDragOver, setEditDragOver] = useState(false);
	// Transient inline notice for the editor (oversized/unreadable dropped
	// files) — Message has no toast access, so it renders under the chips.
	const [editNotice, setEditNotice] = useState<string | null>(null);
	const pushEditNotice = (msg: string) => {
		setEditNotice(msg);
		window.setTimeout(() => setEditNotice((cur) => (cur === msg ? null : cur)), 4000);
	};
	// toolResult content is rendered inside its toolCall card — never standalone
	// (otherwise the same output shows twice: formatted card + plain text).
	if (message.role === "toolResult") return null;
	// system 消息(prompt sections 内部差量)不同步到浏览器——服务端已过滤，
	// 这里是兑底：旧快照/缓存里残留的也不画空泡。
	if (message.role === "system") return null;
	// Compaction summaries get a distinct collapsible card (the CLI's
	// CompactionSummaryMessageComponent counterpart): a long summary dumped as
	// a plain bubble buries what the compaction actually produced.
	if (message.role === "compactionSummary") {
		return <CompactionCard message={message} forceOpen={searchActive} autoExpand={autoExpand} />;
	}
	// Attached files are rendered as their own collapsible card, separate from
	// the user message text.
	const isFileAttachment = message.role === "custom" && message.customType === "file";
	// Question text for the per-question tag's tooltip.
	const userText = message.content
		.map((b) => asText(b)?.text ?? "")
		.filter(Boolean)
		.join("\n");
	// 右键菜单 target.label 用的单行纯文本（../copy-text 的去标记版本；
	// truncateText 会把换行压成空格，菜单定位信息不该带换行/标记）。
	// A user message whose text is a `<skill …>` block (the SDK's /skill:name
	// expansion) renders as a compact collapsible skill card instead of dumping
	// the whole SKILL.md into the user bubble — same as the pi CLI.
	const skillBlock = message.role === "user" ? parseSkillBlock(userText) : null;
	const questionText = skillBlock
		? (skillBlock.userMessage ?? `skill:${skillBlock.name}`)
		: userText.split("\n").join(" ").trim();
	// Streaming bubble with no content yet (first token not arrived) — show a
	// visible “thinking…” placeholder instead of an invisible empty bubble.
	const isEmptyStreaming = isMessageStreaming && isLast && message.content.length === 0;

	// 生成期间历史用户消息仍显示入口，但禁用（见下方 disabled）；正在生成的消息不显示。
	const canEdit = message.role === "user" && !isMessageStreaming && !isEmptyStreaming && !!onEdit;
	const editLocked = isConversationStreaming || editSubmitting;
	const conclusion = turnConclusion(message.stopReason, message.errorMessage);
	const cancelEdit = () => {
		invalidateEdit();
		setEditSubmitting(false);
		setEditing(false);
	};
	/** Paste/drop handler inside the edit composer — same downscale pipeline
	 *  as the main input bar so payloads stay under the server's cap. */
	const addEditImageFiles = async (files: File[]) => {
		const added: PromptAttachment[] = [];
		for (const f of files) {
			if (!isRasterImage(f.type)) continue;
			const img = await fileToProcessedImage(f);
			if (!img) continue;
			added.push({
				path: "",
				imageData: img.data,
				mimeType: img.mimeType,
				name: img.name,
			});
		}
		if (added.length > 0) setEditAttachments((prev) => [...prev, ...added]);
	};
	/** Add a raw uploaded file (non-image, dropped in the editor) — read into
	 *  base64 fileData, same 20MB cap as the main input bar. */
	const addEditFile = async (f: File) => {
		if (f.size > MAX_EDIT_UPLOAD_BYTES) {
			pushEditNotice(t("fileTooLarge", { name: f.name, size: 20 }));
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
			pushEditNotice(t("fileLoadFailed", { name: f.name }));
			return;
		}
		setEditAttachments((prev) => [
			...prev,
			{
				path: "",
				fileData: base64,
				name: f.name,
				size: f.size,
				mimeType: f.type || undefined,
			},
		]);
	};
	/** Add any dropped file: raster images through the resize pipeline, all
	 *  other files (incl. SVG) as raw uploads. */
	const addEditDropFiles = async (files: File[]) => {
		const imgs: File[] = [];
		for (const f of files) {
			if (isRasterImage(f.type)) imgs.push(f);
			else void addEditFile(f);
		}
		if (imgs.length > 0) await addEditImageFiles(imgs);
	};
	const startEdit = () => {
		invalidateEdit();
		setEditSubmitting(false);
		setDraft(
			skillBlock
				? `/skill:${skillBlock.name}${skillBlock.userMessage ? ` ${skillBlock.userMessage}` : ""}`
				: message.content
						.map((b) => asText(b)?.text ?? "")
						.filter(Boolean)
						.join("\n"),
		);
		setEditAttachments(questionAttachments ?? []);
		setEditing(true);
	};
	const stripTempRefs = (attachments: EditPromptAttachment[]): PromptAttachment[] =>
		attachments.map((att) => {
			const { imageRef: _ref, imageUrl: _url, ...rest } = att;
			return rest;
		});
	const submitEdit = () => {
		const text = draft.trim();
		if (!text || editSubmitting) return;
		if (isConversationStreaming) {
			// 生成期间不关闭编辑器、不丢草稿：结束时仍可直接提交。
			pushEditNotice(t("actionsBusyHint"));
			return;
		}
		const token = editTokenRef.current;
		const target = { ...editTargetRef.current };
		const isCurrent = () =>
			editTokenRef.current === token &&
			editTargetRef.current.conversationId === target.conversationId &&
			editTargetRef.current.sessionId === target.sessionId &&
			editTargetRef.current.sessionFile === target.sessionFile;
		const sendEdit = (atts?: PromptAttachment[]): boolean => {
			const result = onEdit?.(message.id, text, atts, target);
			if (result === false) {
				pushEditNotice(t("editSendFailed"));
				return false;
			}
			if (isCurrent()) setEditing(false);
			return true;
		};
		const needsResolve = editAttachments.some((att) => !att.imageData && (!!att.imageRef || !!att.imageUrl));
		if (!needsResolve) {
			if (!isCurrent()) return;
			sendEdit(editAttachments.length > 0 ? stripTempRefs(editAttachments) : undefined);
			return;
		}
		setEditSubmitting(true);
		const ac = new AbortController();
		editAbortRef.current = ac;
		void (async () => {
			try {
				const resolved: PromptAttachment[] = [];
				for (const att of editAttachments) {
					if (!isCurrent() || ac.signal.aborted) return;
					const isImageSource = !att.imageData && (!!att.imageRef || !!att.imageUrl);
					if (!isImageSource) {
						const { imageRef: _ref, imageUrl: _url, ...rest } = att;
						resolved.push(rest);
						continue;
					}
					let dataUrl: string;
					let fallbackMime: string | undefined;
					try {
						if (att.imageRef) {
							const res = await resolveImageBlockDataUrl({ imageRef: att.imageRef, mimeType: att.mimeType }, ac.signal);
							dataUrl = res.dataUrl;
						} else if (att.imageUrl && /^\/api\/attachment\/[a-f0-9]{8,}$/i.test(att.imageUrl)) {
							const res = await fetch(appUrl(att.imageUrl), { signal: ac.signal, credentials: "same-origin" });
							if (!res.ok) throw new Error(`attachment HTTP ${res.status}`);
							const blob = await res.blob();
							if (!blob.size) throw new Error("empty attachment");
							fallbackMime = blob.type || undefined;
							dataUrl = await blobToDataUrl(blob, att.mimeType ?? fallbackMime, ac.signal);
						} else {
							throw new Error("unsupported attachment image source");
						}
					} catch {
						if (!isCurrent() || ac.signal.aborted) return;
						pushEditNotice(t("imageLoadFailed", { name: att.name ?? "image" }));
						return;
					}
					if (!isCurrent() || ac.signal.aborted) return;
					const mm = /^data:([^;]*);base64,(.+)$/.exec(dataUrl);
					if (!mm) {
						pushEditNotice(t("imageLoadFailed", { name: att.name ?? "image" }));
						return;
					}
					const { imageRef: _ref, imageUrl: _url, ...rest } = att;
					resolved.push({
						...rest,
						imageData: mm[2],
						mimeType: att.mimeType ?? fallbackMime ?? mm[1] ?? "image/png",
					});
				}
				if (!isCurrent() || ac.signal.aborted) return;
				if (streamingRef.current) {
					pushEditNotice(t("actionsBusyHint"));
					return;
				}
				sendEdit(resolved.length > 0 ? resolved : undefined);
			} finally {
				if (editTokenRef.current === token) {
					setEditSubmitting(false);
					if (editAbortRef.current === ac) editAbortRef.current = null;
				}
			}
		})();
	};

	// ---- 宿主 UI 扩展点（issue #146）：message.actions 工具条 + contextmenu.message ----

	const actionVisible = (id: string) => uiMessageActions?.some((e) => e?.id === id && !e.hidden) ?? true;
	const copyAllowed = actionVisible("host:msg-copy");

	// ---- 整条消息一键复制（issue #228）：纯文本 / Markdown / 长图 ----
	const cardRef = useRef<HTMLDivElement>(null);
	/** 最近一次整条复制的回显（成功 ✓ / 失败 title 报错），1.6s 后自动复位。 */
	const [copyState, setCopyState] = useState<{ id: string; ok: boolean } | null>(null);
	const exportImage = useExportImage();
	const copyTimer = useRef(0);
	/** 只有人/助手消息的文本才值得整条复制（工具卡片、附件卡各有自己的复制键）。 */
	const canCopyWhole =
		(message.role === "assistant" || message.role === "user") &&
		message.content.some(
			(b) =>
				b?.type === "text" &&
				typeof (b as { text?: unknown }).text === "string" &&
				(b as { text: string }).text.length > 0,
		) &&
		!isMessageStreaming;
	// 单段原文和整条 Markdown 完全相同时只保留一个快捷复制入口；文本转换延迟到点击时。
	const mergeBlockCopy = canCopyWhole && actionVisible("host:msg-copy-text") && actionVisible("host:msg-copy-markdown");
	const textBlockCount = message.content.reduce(
		(n, b) =>
			n +
			(b?.type === "text" &&
			typeof (b as { text?: unknown }).text === "string" &&
			(b as { text: string }).text.length > 0
				? 1
				: 0),
		0,
	);
	const singleBlockCopy = mergeBlockCopy && textBlockCount === 1;
	const doWholeCopy = async (id: string) => {
		try {
			if (id === "host:msg-copy-text") await navigator.clipboard.writeText(messagePlainText(message.content));
			else if (id === "host:msg-copy-markdown") await navigator.clipboard.writeText(messageMarkdown(message.content));
			else {
				openExportImage(message.id);
				return;
			}
			window.clearTimeout(copyTimer.current);
			setCopyState({ id, ok: true });
			copyTimer.current = window.setTimeout(() => setCopyState(null), 1600);
		} catch {
			window.clearTimeout(copyTimer.current);
			setCopyState({ id, ok: false });
			copyTimer.current = window.setTimeout(() => setCopyState(null), 1600);
		}
	};

	/** 右键目标的可读名按需计算（纯文本去标记较贵，不能放在每条消息首屏渲染路径）。 */
	const buildMessageTarget = (): UiActionTarget => ({
		id: message.id,
		kind: "message",
		label: truncateText(messagePlainText(message.content), 40) || roleLabel(message.role, t),
		...(conversationId ? { conversationId } : {}),
	});

	/** 该槽位当前有没有可显示的东西：一条都没有就别抢浏览器菜单
	 *  （弹个空菜单比不弹更糟，还会顺手废掉「检查元素 / 复制」）。
	 *  判定与 contextMenuItems 同口径：hidden 跳过、divider 不算内容。 */
	const ctxMenuAvailable = (uiContextMessage ?? []).some((e) => e && e.hidden !== true && e.kind !== "divider");

	/**
	 * 右键消息 → 宿主的通用右键菜单（ContextMenu 实例由 App 渲染，这里只发请求）。
	 *
	 * 「不打扰」的三种取舍（一律交回浏览器默认菜单）：
	 *  1. 点在 `pre` / `code` / `a` / `input` / `textarea` / contenteditable 上 —— 代码要复制、
	 *     链接要「在新标签打开 / 另存」、输入框要系统菜单（拼写检查、粘贴），抢了是净损失。
	 *  2. 页面里已有选中的文本 —— 用户正在选字准备复制，此时右键的意图是复制/搜索。
	 *  3. 该槽位没有可用条目 —— 没有菜单可给，就别 preventDefault 了。
	 * 其余情况一律 preventDefault：消息级操作菜单是宿主给的，不该再冒出第二个菜单。
	 */
	const onMsgContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
		if (!ctxMenuAvailable) return;
		const el = e.target;
		if (el instanceof Element && el.closest("pre, code, a, input, textarea, [contenteditable='true']")) return;
		const sel = window.getSelection?.();
		if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
		e.preventDefault();
		openContextMenu({
			x: e.clientX,
			y: e.clientY,
			slot: "contextmenu.message",
			target: buildMessageTarget(),
			entries: uiContextMessage ?? [],
		});
	};

	// 保留布局设置中的显隐与各组内顺序，块级复制由 copyAllowed 独立控制。
	const renderMessageActions = () => {
		const quick: ReactNode[] = [];
		const more: ReactNode[] = [];
		let divider = false;
		const add = (id: string, label: string, entry?: UiSlotEntry) => {
			const key = id + "#" + (quick.length + more.length);
			if (id === "host:msg-copy") return;
			if (id === "host:msg-edit-reask") {
				if (canEdit)
					quick.push(
						<button
							type="button"
							key={key}
							className="msg-action"
							title={editLocked ? t("actionsBusyHint") : t("editReaskTip")}
							aria-label={label}
							disabled={editLocked}
							onClick={startEdit}
						>
							<FiEdit3 />
						</button>,
					);
				return;
			}
			if (id === "host:msg-copy-text") {
				if (!canCopyWhole) return;
				const active = copyState?.id === id;
				quick.push(
					<button
						key={key}
						type="button"
						className="msg-action"
						aria-label={label}
						title={active ? t(copyState.ok ? "copied" : "copyFailed") : label}
						onClick={() => void doWholeCopy(id)}
					>
						{active ? copyState.ok ? <FiCheckCircle /> : <FiX /> : <FiCopy />}
					</button>,
				);
				return;
			}
			if (entry?.kind === "divider") {
				divider = more.length > 0;
				return;
			}
			if ((id === "host:msg-fork" || id === "host:msg-rollback") && isMessageStreaming) return;
			if ((id === "host:msg-copy-markdown" || id === "host:msg-copy-image") && !canCopyWhole) return;
			// 生成期间保留入口但禁用，避免并发 fork / 回滚打断正在执行的任务。
			const lockedByStreaming = (id === "host:msg-fork" || id === "host:msg-rollback") && isConversationStreaming;
			if (divider) {
				more.push(<div key={"divider-" + key} className="dd-divider" aria-hidden="true" />);
				divider = false;
			}
			if (entry?.kind === "badge") {
				more.push(
					<span key={key} className="msg-action-badge" title={label}>
						{entry.badge ?? label}
					</span>,
				);
				return;
			}
			if (entry?.kind === "select" && entry.options?.length) {
				more.push(
					<select
						key={key}
						className="msg-action-select"
						title={label}
						aria-label={label}
						value={entry.options.some((o) => o.value === entry.value) ? entry.value : entry.options[0].value}
						onChange={(e) => onUiAction?.(entry, e.target.value, buildMessageTarget())}
					>
						{entry.options.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>,
				);
				return;
			}
			const run = () => {
				switch (id) {
					case "host:msg-fork":
						appSend({ type: "fork_session", messageId: message.id, position: "before" });
						break;
					case "host:msg-rollback":
						openRollbackDialog({ messageId: message.id });
						break;
					case "host:msg-copy-markdown":
					case "host:msg-copy-image":
						void doWholeCopy(id);
						break;
					default:
						if (entry) onUiAction?.(entry, undefined, buildMessageTarget());
				}
			};
			const hint =
				id === "host:msg-fork"
					? t("forkSessionTip")
					: id === "host:msg-rollback"
						? t("rollbackSessionTip")
						: entry?.hint;
			more.push(
				<button
					type="button"
					key={key}
					className="dd-item"
					disabled={lockedByStreaming}
					onClick={run}
					title={lockedByStreaming ? t("actionsBusyHint") : (hint ?? label)}
					aria-label={label}
				>
					{slotIcon(entry ? entry.icon : id === "host:msg-copy-image" ? "image" : "markdown")}
					<span>{label}</span>
					{entry?.badge && <span className="msg-action-count">{entry.badge}</span>}
				</button>,
			);
		};
		if (uiMessageActions) {
			for (const entry of uiMessageActions) if (entry && !entry.hidden) add(entry.id, entry.label || entry.id, entry);
		} else {
			add("host:msg-edit-reask", t("editReask"));
			add("host:msg-copy-text", t("copyText"));
			add("host:msg-copy-markdown", t("copyMarkdown"));
			add("host:msg-copy-image", t("copyImage"));
		}
		if (
			conclusion === "failed" &&
			message.errorMessage &&
			isLast &&
			!isConversationStreaming &&
			!isMessageStreaming &&
			onRetry
		) {
			quick.push(
				<button
					type="button"
					key="retry"
					className="msg-action msg-retry-btn"
					title={t("retryLastTip")}
					aria-label={t("retryNow")}
					onClick={onRetry}
				>
					<FiRefreshCw />
				</button>,
			);
		}
		if (!quick.length && !more.length) return null;
		return (
			<div className="msg-actions">
				{quick}
				{more.length > 0 && (
					<MessageMore key={message.id} feedback={copyState?.id === "host:msg-copy-markdown" ? copyState : undefined}>
						{more}
					</MessageMore>
				)}
			</div>
		);
	};

	if (message.role === "custom" && message.customType === "collab-report") {
		const info = message.details as
			{ name?: string; title?: string; taskId?: string; status?: string; excerpt?: boolean } | undefined;
		const status =
			info?.status === "succeeded"
				? t("collabTaskSucceeded")
				: info?.status === "stopped"
					? t("collabTaskStopped")
					: info?.status === "interrupted"
						? t("collabTaskInterrupted")
						: t("collabTaskFailed");
		const body = message.content[1];
		const text = body?.type === "text" && typeof body.text === "string" ? body.text.replace(/^> /gm, "").trim() : "";
		return (
			<div ref={cardRef} className="msg msg-custom" data-role="custom" data-msg-id={message.id}>
				<details className="coop-report" data-task-id={info?.taskId} open={searchActive || undefined}>
					<summary>
						<strong>
							{t("collabReport")} · {info?.name} · {status}
						</strong>
						<span>{text.slice(0, 120) || info?.title}</span>
					</summary>
					{info?.title && info.title !== info.name && <strong>{info.title}</strong>}
					<CollabReportBody
						text={text}
						excerpt={info?.excerpt}
						taskId={info?.taskId}
						cwd={projectCwd}
						request={collabRequest}
					/>
				</details>
			</div>
		);
	}

	// Goal-review verdict cards (server customType "goal-review") and wizard
	// progress cards ("goal-wizard") get a distinct frame so they read as goal
	// feedback rather than a plain plugin message.
	const isGoalReview =
		message.role === "custom" && (message.customType === "goal-review" || message.customType === "goal-wizard");
	const isGoalWizard = message.role === "custom" && message.customType === "goal-wizard";
	// 插件认领的自定义消息类型（messageWidget 泛化）：file / goal-review /
	// goal-wizard 走上面的专属卡片，其余 customType 有插件认领时交 PluginWidgetBlock
	// 渲染（载荷 JSON.stringify({customType, details})），原文做回退 children。
	const isCustomWidget =
		message.role === "custom" &&
		!!message.customType &&
		message.customType !== "file" &&
		!isGoalReview &&
		hasMessageWidget(message.customType);
	const widgetPayload = isCustomWidget
		? JSON.stringify({ customType: message.customType, details: message.details ?? {} })
		: "";

	const exportSelected = exportImage.open && exportImage.selectedIds.includes(message.id);
	const showExportCheck = exportImage.open && canCopyWhole;
	const exportForceThinking = exportSelected && exportImage.includeThinking;
	const exportForceTools = exportSelected && exportImage.includeTools;
	const hasAssistantText =
		message.role === "assistant" && message.content.some((block) => !!asText(block)?.text.trim());
	// 纯过程消息（只有思考/工具调用）挂载收纳栏后，若同轮后面还有最终正文，不在这条
	// 内部消息上重复渲染消息操作条 —— 否则「更多」按钮会夹在收纳栏与正文之间。
	const hasActivityBlock = message.content.some((block) => !!asThinking(block) || !!asToolCall(block));
	const onlyActivityBlocks = message.content.every(
		(block) => !!asThinking(block) || !!asToolCall(block) || (!!asText(block) && !asText(block)?.text.trim()),
	);
	const hideTurnProcessActions =
		message.role === "assistant" &&
		!!turnActivity &&
		!!turnActivity.finalTextId &&
		turnActivity.finalTextId !== message.id &&
		!hasAssistantText &&
		!message.errorMessage &&
		hasActivityBlock &&
		onlyActivityBlocks;
	const isStageMessage = hasAssistantText && isStageAssistantMessage(message, turnActivity);
	const isTurnContinuation = message.role === "assistant" && !!turnActivity && turnActivity.headerId !== message.id;
	const showMessageMeta = message.role !== "assistant" || !turnActivity || !isTurnContinuation;

	/** 一次用户回合只保留一个过程收纳；自然语言文本仍按原顺序独立显示。 */
	const renderContent = (skipText = false): ReactNode[] => {
		const ownsActivity = !turnActivity || turnActivity.ownerId === message.id;
		let activityInserted = false;
		const nodes: ReactNode[] = [];
		message.content.forEach((block, i) => {
			if (skipText && block.type === "text") return;
			if (message.role === "assistant" && (asThinking(block) || asToolCall(block))) {
				if (activityInserted || !ownsActivity) return;
				activityInserted = true;
				nodes.push(
					<ActivityGroup
						key={`${turnActivity?.ownerId ?? message.id}-activity`}
						blocks={turnActivity?.blocks ?? message.content.filter((b) => asThinking(b) || asToolCall(b))}
						startedAt={turnActivity?.startedAt ?? message.timestamp ?? 0}
						toolResults={toolResults}
						liveOutputs={liveOutputs}
						toolStatuses={toolStatuses}
						streaming={turnActivity?.streaming ?? isMessageStreaming}
						stopReason={turnActivity ? turnActivity.stopReason : message.stopReason}
						errorMessage={turnActivity ? turnActivity.errorMessage : message.errorMessage}
						onKillBash={onKillBash}
						toolImages={toolImages}
						thinkingWrap={thinkingWrap}
						toolsWrap={toolsWrap}
						forceOpen={searchActive || exportForceThinking || exportForceTools}
						uiContextToolCall={uiContextToolCall}
						onUiAction={onUiAction}
					/>,
				);
				return;
			}
			nodes.push(
				<Block
					key={`${message.id}-${i}`}
					block={block}
					toolResults={toolResults}
					liveOutputs={liveOutputs}
					toolStatuses={toolStatuses}
					streaming={isMessageStreaming}
					isLast={isLast}
					onKillBash={onKillBash}
					toolsWrap={toolsWrap}
					toolImages={toolImages}
					thinkingWrap={thinkingWrap}
					searchActive={searchActive}
					forceThinking={exportForceThinking}
					forceTools={exportForceTools}
					role={message.role}
					progressiveText={!isMessageStreaming && !searchActive && !exportImage.open}
					showCopy={copyAllowed && !singleBlockCopy}
					uiContextToolCall={uiContextToolCall}
					onUiAction={onUiAction}
				/>,
			);
		});
		return nodes;
	};

	return (
		<div
			ref={cardRef}
			className={`msg msg-${message.role}${isGoalReview ? " msg-goal-review" : ""}${isTurnContinuation ? " msg-turn-continuation" : ""}${isStageMessage ? " msg-stage" : ""}${exportSelected ? " msg-export-selected" : ""}`}
			data-role={message.role}
			data-msg-id={message.id}
			onContextMenu={onMsgContextMenu}
		>
			{showExportCheck && (
				<input
					type="checkbox"
					className="msg-export-check"
					checked={exportSelected}
					title={t("copyImage")}
					aria-label={t("copyImage")}
					onClick={(e) => e.stopPropagation()}
					onChange={() => toggleExportImageSelect(message.id)}
				/>
			)}
			{showMessageMeta && (
				<div className="msg-meta">
					{onCollapse && (
						<button
							type="button"
							className="msg-collapse-btn"
							title={t("collapseMsg")}
							onClick={() => onCollapse(message.id)}
						>
							<FiChevronUp /> {t("collapseMsg")}
						</button>
					)}
					<span className="msg-role">
						{message.role === "custom"
							? isGoalWizard
								? t("goalWizardCard")
								: isGoalReview
									? t("goalBarTitle")
									: message.customType === "file"
										? t("attachment")
										: `${t("plugin")} · ${message.customType ?? t("unknown")}`
							: roleLabel(message.role, t)}
					</span>
					{message.model && <span className="msg-model">{message.model}</span>}
					{message.timestamp && <span className="msg-time">{formatTime(message.timestamp)}</span>}
					{qnIndex !== undefined && onJump && (
						<button
							type="button"
							className={`qn-tag ${qnActive ? "active" : ""}`}
							title={`${qnIndex + 1}. ${questionText}`}
							aria-label={`${qnIndex + 1}. ${questionText}`}
							onClick={() => onJump(message.id)}
						>
							<span className="qn-tag-bar" />
							<span className="qn-tag-idx">{qnIndex + 1}</span>
						</button>
					)}
				</div>
			)}
			<div className="msg-body">
				{editing ? (
					<div
						className={`msg-editor${editDragOver ? " drag-over" : ""}`}
						onDragOver={(e) => {
							e.preventDefault();
							e.stopPropagation();
							setEditDragOver(true);
						}}
						onDragLeave={(e) => {
							if (!e.currentTarget.contains(e.relatedTarget as Node)) setEditDragOver(false);
						}}
						onDrop={(e) => {
							e.preventDefault();
							e.stopPropagation();
							setEditDragOver(false);
							void addEditDropFiles(Array.from(e.dataTransfer?.files ?? []));
						}}
					>
						{editAttachments.length > 0 && (
							<div className="msg-editor-images">
								{editAttachments.map((att, i) => {
									const kind = editAttKind(att);
									return (
										<span
											key={`${att.name ?? att.path ?? "att"}-${i}`}
											className={`msg-editor-img ${kind === "image" ? "" : "file-chip"}`}
											title={editAttLabel(att, t)}
										>
											{kind === "image" ? (
												att.imageData ? (
													<img src={`data:${att.mimeType ?? "image/png"};base64,${att.imageData}`} alt={att.name} />
												) : att.imageRef ? (
													<OnDemandImage
														image={{ type: "image", imageRef: att.imageRef, mimeType: att.mimeType }}
														alt={att.name ?? "image"}
														variant="editor"
														priority="user"
													/>
												) : att.imageUrl ? (
													<img src={appUrl(att.imageUrl)} alt={att.name} />
												) : null
											) : (
												<span className="msg-editor-file">
													<span className="msg-editor-file-icon">
														{kind === "path"
															? att.mode === "page"
																? "🌐"
																: att.mode === "reference"
																	? "🔗"
																	: "📎"
															: "📄"}
													</span>
													<span className="msg-editor-file-name">{att.name ?? att.path?.split("/").pop()}</span>
												</span>
											)}
											<button
												type="button"
												className="msg-editor-img-remove"
												title={t("removeAttachment")}
												onClick={() => setEditAttachments((prev) => prev.filter((_, j) => j !== i))}
											>
												<FiX />
											</button>
										</span>
									);
								})}
							</div>
						)}
						{editNotice && <div className="msg-editor-notice">{editNotice}</div>}
						<textarea
							className="msg-editor-input"
							value={draft}
							autoFocus
							placeholder={t("editPlaceholder")}
							rows={Math.max(2, Math.min(10, draft.split("\n").length + 1))}
							onChange={(e) => setDraft(e.target.value)}
							onPaste={(e) => {
								const images: File[] = [];
								for (const item of e.clipboardData?.items ?? []) {
									if (item.kind === "file" && isRasterImage(item.type)) {
										const f = item.getAsFile();
										if (f) images.push(f);
									}
								}
								if (images.length === 0) return; // plain text paste
								e.preventDefault();
								void addEditImageFiles(images);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
									e.preventDefault();
									submitEdit();
								} else if (e.key === "Escape") {
									cancelEdit();
								}
							}}
						/>
						<div className="msg-editor-actions">
							<span className="msg-editor-hint">
								<FiImage /> {t("editAttachmentHint")}
							</span>
							<button type="button" className="chip" onClick={cancelEdit}>
								{t("cancel")}
							</button>
							<button
								type="button"
								className="chip primary"
								disabled={!draft.trim() || editLocked}
								title={editLocked ? t("actionsBusyHint") : t("reaskFromHere")}
								onClick={submitEdit}
							>
								<FiEdit3 /> {t("reaskFromHere")}
							</button>
						</div>
					</div>
				) : (
					<>
						{message.errorMessage && conclusion !== "stopped" && (
							<div className="msg-error">
								<span className="msg-error-text">{message.errorMessage}</span>
							</div>
						)}
						{isFileAttachment ? (
							<AttachmentCard message={message} forceOpen={searchActive} />
						) : skillBlock ? (
							<>
								<SkillCard block={skillBlock} forceOpen={searchActive} />
								{skillBlock.userMessage && (
									<div className="msg-text">
										<Markdown text={skillBlock.userMessage} hardBreaks />
									</div>
								)}
								{renderContent(true)}
							</>
						) : isCustomWidget ? (
							<PluginWidgetBlock type={message.customType ?? ""} code={widgetPayload}>
								{renderContent()}
							</PluginWidgetBlock>
						) : (
							renderContent()
						)}
						{isEmptyStreaming && (
							<div className="thinking-wait">
								{t("thinkingWait")}
								<span className="dot" />
							</div>
						)}
						{isMessageStreaming && isLast && !isEmptyStreaming && <span className="stream-cursor" />}
					</>
				)}
			</div>
			{!editing && !hideTurnProcessActions && renderMessageActions()}
		</div>
	);
});

/** Collapsible card for an attached file (customType "file"). */
function AttachmentCard({ message, forceOpen = false }: { message: UiMessage; forceOpen?: boolean }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	// 搜索期间 forceOpen 只是“视口展开”：内容进 DOM 让搜索高亮/定位可用
	const shown = open || forceOpen;
	const details = (message.details ?? {}) as {
		name?: string;
		path?: string;
		mode?: "inline" | "reference" | "lines" | "image" | "bridged" | "page" | "conversation";
		size?: number;
		lines?: number;
		startLine?: number;
		endLine?: number;
		type?: "folder";
	};
	const name = details.name ?? details.path ?? t("attachment");
	const isFolder = details.type === "folder";
	const isReference = details.mode === "reference";
	const isBridged = details.mode === "bridged";
	const isPage = details.mode === "page";
	const isConversation = details.mode === "conversation";
	const target =
		details.path && !isFolder && !isPage && !isConversation
			? localFileLink("pi-file://" + encodeURIComponent(details.path))
			: null;
	const preview = () => {
		if (target) openFilePreview({ ...target, line: details.startLine });
	};
	const openReference = isReference && target;
	const activate = () => (openReference ? preview() : setOpen((v) => forceOpen || !v));

	const text = message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
	const clean = stripFileWrapper(text);
	const image = asImage(message.content.find((b) => b.type === "image") ?? { type: "" }) ?? undefined;
	const imageSrcAvailable = !!image && (typeof image.dataUrl === "string" || typeof image.imageRef === "string");
	const lines = clean.split("\n").length;
	const canCopy = !isReference && !isPage && !isConversation && clean.length > 0;

	return (
		<div
			className={`attachcard ${isReference ? "reference" : ""}${isPage ? " page" : ""}${isConversation ? " conversation" : ""}`}
		>
			<div
				className="chead attachcard-head"
				role="button"
				tabIndex={0}
				aria-expanded={openReference ? undefined : shown}
				title={openReference ? t("previewFile") : shown ? t("collapseMsg") : t("expandMsg")}
				onClick={activate}
				onKeyDown={(e) => {
					if (e.target !== e.currentTarget) return;
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						activate();
					}
				}}
			>
				{!isReference && !isPage && !isConversation && (
					<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>
				)}
				<span className="chead-icon attachcard-icon">
					{isFolder ? "📁" : isPage ? "🌐" : isConversation ? "💬" : "📎"}
				</span>
				<span className="chead-title attachcard-name">{name}</span>
				{details.path &&
					(isPage ? (
						<a className="attachcard-path attachcard-link" href={details.path} target="_blank" rel="noreferrer">
							{details.path}
						</a>
					) : openReference ? (
						<span className="attachcard-path attachcard-link">{details.path}</span>
					) : target ? (
						<button
							type="button"
							className="attachcard-path attachcard-link"
							title={target.path}
							onClick={(e) => {
								e.stopPropagation();
								preview();
							}}
						>
							{details.path}
						</button>
					) : (
						<span className="attachcard-path">{details.path}</span>
					))}
				<span
					className={`attachcard-mode ${details.mode === "lines" ? "lines" : isReference ? "ref" : isPage ? "page" : isConversation ? "conversation" : isBridged ? "bridged" : "inline"}`}
				>
					{isPage
						? t("attachPageShort")
						: isConversation
							? t("attachConversationShort")
							: isReference
								? isFolder
									? t("folderRefShort")
									: `${t("refOnlyShort")} · ${formatSize(details.size)}`
								: isBridged
									? t("bridgedVision")
									: image
										? t("image")
										: details.mode === "lines"
											? t("inlineLinesRange", {
													start: details.startLine ?? 1,
													end: details.endLine ?? details.lines ?? 1,
												})
											: t("inlineLines", { n: details.lines ?? lines })}
				</span>
				{canCopy && (
					<button
						type="button"
						className="chead-copy"
						title={copied ? t("copied") : t("copyMessage")}
						aria-label={t("copyMessage")}
						onClick={(e) => {
							e.stopPropagation();
							void navigator.clipboard.writeText(clean);
							setCopied(true);
							window.setTimeout(() => setCopied(false), 1200);
						}}
					>
						{copied ? <FiCheckCircle /> : <FiCopy />}
					</button>
				)}
			</div>
			{!isReference &&
				shown &&
				(isBridged ? (
					<>
						<div className="attachcard-bridgenote">{t("bridgedVisionDetail")}</div>
						{imageSrcAvailable && image && (
							<div className="attachcard-image">
								<OnDemandImage image={image} alt={name} variant="attachment" />
							</div>
						)}
						{clean && <pre className="attachcard-content">{clean}</pre>}
					</>
				) : imageSrcAvailable && image ? (
					<div className="attachcard-image">
						<OnDemandImage image={image} alt={name} variant="attachment" />
					</div>
				) : (
					<pre className="attachcard-content">{clean}</pre>
				))}
			{isReference && (
				<div className="attachcard-refnote">
					{isFolder ? t("folderNotExpanded") : t("fileNotExpanded", { size: formatSize(details.size) })}
				</div>
			)}
		</div>
	);
}

function formatSize(bytes?: number): string {
	if (bytes === undefined) return "";
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}

/** Strip the <file path="..."> ``` ... ``` </file> or <vision-bridge> ...
 * </vision-bridge> wrapper for display. */
function stripFileWrapper(text: string): string {
	const m = text.match(/^\s*<file path="[^"]*"(?:\s+lines="[^"]*")?>\s*```\s*\n?([\s\S]*?)\n?```\s*<\/file>\s*$/);
	if (m) return m[1].trim();
	const vb = text.match(/^\s*<vision-bridge>\s*([\s\S]*?)\s*<\/vision-bridge>\s*$/);
	return vb ? vb[1].trim() : text.trim();
}

/**
 * Collapsible card for a compaction summary — the web counterpart of the
 * CLI's CompactionSummaryMessageComponent. Collapsed shows "compacted from
 * N tokens" + expand affordance; expanded shows the full summary markdown
 * plus a hint that only recent messages stay in context.
 */
function CompactionCard({
	message,
	forceOpen = false,
	autoExpand = false,
}: {
	message: UiMessage;
	forceOpen?: boolean;
	autoExpand?: boolean;
}) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState(false);
	// 新摘要到达自动展开一次：render 期间同步（仅上升沿开一次是受支持的
	// React 模式），之后用户手动收起不再打扰。
	const [prevAuto, setPrevAuto] = useState(autoExpand);
	if (autoExpand !== prevAuto) {
		setPrevAuto(autoExpand);
		if (autoExpand) setExpanded(true);
	}
	const shown = expanded || forceOpen;
	const text = message.content
		.map((b) => asText(b)?.text ?? "")
		.filter(Boolean)
		.join("\n");
	const tokens = typeof message.tokensBefore === "number" ? message.tokensBefore.toLocaleString() : null;
	return (
		<div className="msg msg-compactionSummary" data-role={message.role} data-msg-id={message.id}>
			<div className="msg-meta">
				<span className="msg-role">{t("role.compaction")}</span>
				{message.timestamp && <span className="msg-time">{formatTime(message.timestamp)}</span>}
			</div>
			<div className={`compaction-card${expanded ? " expanded" : ""}`}>
				<div
					className="chead compaction-head"
					role="button"
					tabIndex={0}
					aria-expanded={shown}
					title={shown ? t("collapseMsg") : t("expandMsg")}
					onClick={() => setExpanded((v) => (forceOpen ? true : !v))}
					onKeyDown={(e) => {
						if (e.target !== e.currentTarget) return;
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							setExpanded((v) => (forceOpen ? true : !v));
						}
					}}
				>
					<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>
					<span className="chead-icon compaction-icon">
						<FiArchive />
					</span>
					<span className="chead-title compaction-title">
						{tokens ? t("compactionFrom", { tokens }) : t("role.compaction")}
					</span>
					{text && (
						<button
							type="button"
							className="chead-copy"
							title={copied ? t("copied") : t("copyMessage")}
							aria-label={t("copyMessage")}
							onClick={(e) => {
								e.stopPropagation();
								void navigator.clipboard.writeText(text);
								setCopied(true);
								window.setTimeout(() => setCopied(false), 1200);
							}}
						>
							{copied ? <FiCheckCircle /> : <FiCopy />}
						</button>
					)}
				</div>
				{shown && (
					<div className="compaction-body">
						<Markdown text={text} />
						<div className="compaction-hint">{t("compactionKeptHint")}</div>
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * Compact collapsible card for a skill invocation (the SDK's /skill:name
 * expansion) — the web counterpart of the CLI's SkillInvocationMessageComponent.
 * Collapsed shows a book icon + skill name + file path, expanded shows the
 * full SKILL.md content. The user's own question (args) renders separately.
 */
function SkillCard({ block, forceOpen = false }: { block: SkillBlock; forceOpen?: boolean }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState(false);
	const shown = expanded || forceOpen;
	return (
		<div className={`skillcard${expanded ? " expanded" : ""}`}>
			<div
				className="chead skillcard-head"
				role="button"
				tabIndex={0}
				aria-expanded={shown}
				title={block.location}
				onClick={() => setExpanded((v) => (forceOpen ? true : !v))}
				onKeyDown={(e) => {
					if (e.target !== e.currentTarget) return;
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						setExpanded((v) => (forceOpen ? true : !v));
					}
				}}
			>
				<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>
				<span className="chead-icon skillcard-icon">
					<FiBookOpen />
				</span>
				<span className="chead-title skillcard-name">{block.name}</span>
				<span className="skillcard-path">{block.location}</span>
				<button
					type="button"
					className="chead-copy"
					title={copied ? t("copied") : t("copyMessage")}
					aria-label={t("copyMessage")}
					onClick={(e) => {
						e.stopPropagation();
						void navigator.clipboard.writeText(block.content);
						setCopied(true);
						window.setTimeout(() => setCopied(false), 1200);
					}}
				>
					{copied ? <FiCheckCircle /> : <FiCopy />}
				</button>
			</div>
			{shown && (
				<div className="skillcard-body">
					<Markdown text={block.content} />
				</div>
			)}
		</div>
	);
}

function Block({
	block,
	toolResults,
	liveOutputs,
	toolStatuses,
	streaming,
	isLast,
	onKillBash,
	thinkingWrap,
	toolsWrap,
	toolImages,
	searchActive,
	forceThinking,
	forceTools,
	role,
	progressiveText,
	showCopy,
	uiContextToolCall,
	onUiAction,
}: {
	block: UiContentBlock;
	toolResults: ReadonlyMap<string, UiMessage>;
	liveOutputs: ReadonlyMap<string, LiveOutput>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	streaming: boolean;
	isLast: boolean;
	onKillBash?: () => void;
	/** 思考文本是否换行（false = 不换行横向滚动）。 */
	thinkingWrap?: boolean;
	/** 工具调用是否默认展开（false = 默认折叠）。 */
	toolsWrap?: boolean;
	/** 工具结果图片直接显示（false = 不渲染缩略图）。 */
	toolImages?: boolean;
	/** 会话内搜索打开：强制展开思考/工具卡。 */
	searchActive?: boolean;
	/** 导出图勾了「包含思考」且本条被选中。 */
	forceThinking?: boolean;
	/** 导出图勾了「包含工具」且本条被选中。 */
	forceTools?: boolean;
	/** 消息角色 — assistant/user 的纯文本块显示复制按钮。 */
	role?: UiMessage["role"];
	/** 超长历史正文渐进解析（搜索/导出/流式期间关闭，保证内容完整可查）。 */
	progressiveText?: boolean;
	/** 是否画文本块上的复制键（false = 宿主在布局里隐藏了 `host:msg-copy`）。 */
	showCopy?: boolean;
	/** `contextmenu.toolcall` 槽位的条目（工具卡右键菜单），原样透传给 ToolCallBlock。 */
	uiContextToolCall?: UiSlotEntry[];
	/** 插件条目动作分发（透传给 ToolCallBlock；内置的 host:tool-info 由它自己分派）。 */
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const text = asText(block);
	if (text) {
		const live = streaming && isLast;
		// 单行消息：复制键不再用绝对定位压住文字，改成行内 flex 右键——与各 head
		// 同样的 6px 间距、垂直居中、28px 尺寸。多行仍用右上浮层。
		// showCopy=false：宿主在布局里隐藏了 host:msg-copy（那个条目的落点就是这里）。
		const copyable = (role === "assistant" || role === "user") && showCopy !== false;
		const oneLiner = copyable && !text.text.includes("\n") && !text.truncated;
		const body =
			role === "user" ? (
				// 用户自己的气泡：保留输入/粘贴时的单个换行（CommonMark 软换行会把
				// 多行纯文本折叠成连续文字）。助手消息仍走标准 markdown 段落语义。
				<Markdown text={text.text} hardBreaks progressive={progressiveText} />
			) : live ? (
				<StreamMarkdown text={text.text} />
			) : (
				<Markdown text={text.text} progressive={progressiveText} />
			);
		return (
			<div className={`msg-text${oneLiner ? " single" : ""}`}>
				{oneLiner ? (
					<div className="msg-text-main">{body}</div>
				) : (
					<>
						{body}
						{text.truncated && <div className="trunc-note">{t("truncated")}</div>}
					</>
				)}
				{copyable ? (
					<button
						type="button"
						className="msg-text-copy"
						title={copied ? t("copied") : t("copyMessage")}
						aria-label={t("copyMessage")}
						onClick={() => {
							void navigator.clipboard.writeText(text.text);
							setCopied(true);
							window.setTimeout(() => setCopied(false), 1200);
						}}
					>
						{copied ? <FiCheckCircle /> : <FiCopy />}
					</button>
				) : null}
			</div>
		);
	}

	const thinking = asThinking(block);
	if (thinking) {
		return (
			<ThinkingBlock
				thinking={thinking.thinking}
				streaming={streaming && isLast}
				wrap={thinkingWrap}
				forceOpen={searchActive || forceThinking}
			/>
		);
	}

	const toolCall = asToolCall(block);
	if (toolCall) {
		return (
			<ToolCallBlock
				block={toolCall}
				result={toolResults.get(toolCall.id)}
				liveOutput={liveOutputs.get(toolCall.id)}
				streaming={streaming}
				status={toolStatuses.get(toolCall.id)}
				onKillBash={onKillBash}
				wrap={toolsWrap}
				showImages={toolImages ?? true}
				forceOpen={searchActive || forceTools}
				uiContextToolCall={uiContextToolCall}
				onUiAction={onUiAction}
			/>
		);
	}

	const image = asImage(block);
	if (image) {
		return (
			<div className="msg-image">
				<OnDemandImage image={image} alt="attachment" variant="message" />
			</div>
		);
	}

	const bash = asBash(block);
	if (bash) {
		return (
			<div className="bashblock">
				<div className="bashblock-command">
					<span className="bashblock-prompt">$</span>
					<code>{bash.command}</code>
					{bash.exitCode !== undefined && (
						<span className={`bashblock-exit ${bash.exitCode === 0 ? "ok" : "err"}`}>
							{t("exitCode", { code: bash.exitCode })}
						</span>
					)}
					{bash.cancelled && <span className="bashblock-exit err">{t("cancelled")}</span>}
				</div>
				{bash.output && <pre className="bashblock-output">{bash.output}</pre>}
				{bash.truncated && <div className="trunc-note">{t("outputTruncated")}</div>}
			</div>
		);
	}

	return null;
}

export function roleLabel(role: string, t: Translate): string {
	switch (role) {
		case "user":
			return t("role.user");
		case "assistant":
			return t("role.assistant");
		case "toolResult":
			return t("role.tool");
		case "bashExecution":
			return t("role.bash");
		case "branchSummary":
			return t("role.branch");
		case "compactionSummary":
			return t("role.compaction");
		default:
			return role;
	}
}

function formatTime(ts: number): string {
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

function CollabReportBody({
	text,
	excerpt,
	taskId,
	cwd,
	request,
}: {
	text: string;
	excerpt?: boolean;
	taskId?: string;
	cwd?: string;
	request?: import("../collab-workspace").CollabRequest;
}) {
	const t = useT();
	const ref = useRef<HTMLDivElement>(null);
	const [body, setBody] = useState<string>();
	useEffect(() => {
		const details = ref.current?.closest("details");
		if (!excerpt || !taskId || !cwd || !request || !details) return;
		let disposed = false;
		let loaded = false;
		const load = () => {
			if (!details.open || loaded) return;
			loaded = true;
			void request({ kind: "result", taskId, projectCwd: cwd }).then((r) => {
				if (disposed) return;
				if (r.ok) setBody(r.result?.text || text);
				else {
					setBody(r.error || t("collabTaskDetailUnavailable"));
					loaded = false;
				}
			});
		};
		details.addEventListener("toggle", load);
		load();
		return () => {
			disposed = true;
			details.removeEventListener("toggle", load);
		};
	}, [text, excerpt, taskId, cwd, request, t]);
	return <div ref={ref}>{body ?? text}</div>;
}
