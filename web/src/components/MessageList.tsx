import type { LiveOutput } from "../live-output";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { CSSProperties } from "react";
import { FiArrowDown } from "react-icons/fi";
import type { CollabTaskStatus, PromptAttachment, ToolStatus, UiMessage, UiState } from "../types";
import { Message, asText } from "./Message";
import { Markdown } from "./Markdown";

import { collectQuestionAttachments } from "../question-attachments";

import { parseSkillBlock } from "../skill-block";
import { SearchBar } from "./SearchBar";
import { classifyScroll, isNestedWheelScroll } from "./scroll-classify";
import { EmptyTemplateCards } from "./PromptTemplates";
import { renderSlotToolbar } from "../slot-toolbar";
import { useT } from "../i18n";
import { setExportMessageSource, useExportImage } from "../export-image-state";
import { SaveImageDialog } from "./SaveImageDialog";
import { CollabStatusIcon } from "./CollabStatusIcon";
import type { ResolvedSessionStatus } from "../collab-status";
import { asToolCall, collectTurnActivities, currentTurnBoundary, turnPresentation } from "../activity-turns";
import { countUserTurns, ensureMessageInWindow, extendMessageWindowStart } from "../message-window";
import { reconcileStreamingMessage } from "../stream-reconcile";
import { isSwitchPerfEnabled, markSwitchCommitted } from "../switch-perf";

/** Stable shared empty map — passing this (instead of a fresh Map) lets
 *  React.memo skip messages that have no live tool output to show. */
const EMPTY_LIVE = new Map<string, LiveOutput>();

/** Grace window after a programmatic scroll during which onScroll ignores
 *  negative scrollTop jumps from our own snap() re-asserts.
 *
 *  PRIMARY discriminator for layout shifts vs user intent is now the
 *  scrollHeight delta: user wheel-up never changes content height, while a
 *  layout collapse (tool card finalize, message trim)
 *  always does. The grace window remains as a backstop for
 *  jump-while-growing races (scrollToBottom snap() firing during appends),
 *  and is re-stamped by the layout-shift re-assert.
 *
 *  Effective protection window is ~850ms, not 250ms: each snap() re-stamps
 *  progUntilRef to fireTime+250ms, and snaps keep firing through the 600ms
 *  re-assert timer, so the grace runs until ~600+250 = ~850ms. */
const PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/** 首屏同步填充只补满可视区域；额外约 0.75 屏缓冲在首帧绘制后异步补。 */
const FIRST_SCREEN_HEIGHT_RATIO = 1;
const FIRST_SCREEN_BUFFER_RATIO = 1.75;

/** 实际内容高度与扣除上下内边距后的可视高度（scrollHeight 不足一屏时会等于 clientHeight）。 */
function measureScrollLayout(
	root: HTMLElement,
	content: HTMLElement | null,
): { contentHeight: number; visibleHeight: number } {
	const style = getComputedStyle(root);
	const paddingTop = Number.parseFloat(style.paddingTop) || 0;
	const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
	const visibleHeight = Math.max(0, root.clientHeight - paddingTop - paddingBottom);
	const contentHeight = content
		? Math.max(0, content.getBoundingClientRect().height)
		: Math.max(0, root.scrollHeight - paddingTop - paddingBottom);
	return { contentHeight, visibleHeight };
}

/** 压缩进行中的常驻进度条：toast 会自动消失，而摘要 LLM 调用可能持续
 *  数十秒——这里跟随快照 compaction 字段常驻显示，并用 startedAt 滴答
 *  累计耗时，让用户知道压缩正在进行而不是卡死。 */
/** 排队/插队消息：和用户消息同结构（msg-user 气泡 + Markdown），仅多一个
 *  状态 tag + 右上角移除键，待服务端真正下发后变为正式用户消息。 */
function QueuedMessage({
	kind,
	text,
	index,
	onRemoveQueued,
	onRecallQueued,
}: {
	kind: "steer" | "followUp";
	text: string;
	/** Position in queue.steering / queue.followUp — the ✕ removes THIS bubble. */
	index: number;
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
	/** 撤回：把这条排队/插队消息从队列里取回，文字放回输入框（可编辑后重发）。 */
	onRecallQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
}) {
	const t = useT();
	return (
		<div className="msg msg-user msg-queued" data-role="user">
			<div className="msg-meta">
				<span className="msg-role">{t("role.user")}</span>
				<span className={`queued-tag ${kind === "steer" ? "steer" : "follow"}`}>
					{kind === "steer" ? t("queueSteerTag") : t("queueFollowTag")}
				</span>
				<div className="msg-queued-actions">
					{onRecallQueued && (
						<button
							type="button"
							className="msg-queued-recall"
							title={t("queueRecallTip")}
							aria-label={t("queueRecallTip")}
							onClick={() => onRecallQueued(kind, text, index)}
						>
							↩
						</button>
					)}
					{onRemoveQueued && (
						<button
							type="button"
							className="msg-queued-remove"
							title={t("queueRemoveTip")}
							aria-label={t("queueRemoveTip")}
							onClick={() => onRemoveQueued(kind, text, index)}
						>
							✕
						</button>
					)}
				</div>
			</div>
			<div className="msg-body">
				<div className="msg-text">
					<Markdown text={text} hardBreaks />
				</div>
			</div>
		</div>
	);
}

function CompactionBanner({ compaction }: { compaction: NonNullable<UiState["compaction"]> }) {
	const t = useT();
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, []);
	const elapsed = Math.max(0, Math.floor((Date.now() - compaction.startedAt) / 1000));
	const reason =
		compaction.reason === "manual"
			? t("compactingReasonManual")
			: compaction.reason === "overflow"
				? t("compactingReasonOverflow")
				: t("compactingReasonThreshold");
	return (
		<div className="compact-notice" role="status">
			<span className="compact-pulse" />
			<span className="compact-text">
				{t("compactingContext")} · {elapsed}s
			</span>
			<span className="compact-reason">{reason}</span>
		</div>
	);
}

interface MessageListProps {
	collabRequest?: import("../collab-workspace").CollabRequest;
	collabReplyJump?: { id: string; nonce: number };
	/** 消息工具条条目（message.actions 槽位：内置 + 插件的最终结果）。 */
	uiMessageActions?: import("../ui-slots").UiSlotEntry[];
	/** 消息右键菜单条目（contextmenu.message 槽位）。 */
	uiContextMessage?: import("../ui-slots").UiSlotEntry[];
	/** 工具卡的工具名右键菜单条目（contextmenu.toolcall 槽位）。 */
	uiContextToolCall?: import("../ui-slots").UiSlotEntry[];
	/** 空对话占位区条目（chat.empty 槽位：纯插件新增位，无条目时不渲染）。 */
	uiChatEmpty?: import("../ui-slots").UiSlotEntry[];
	/** 条目的动作分发（view 切视图 / action 交给插件）；第三参数是触发动作的消息目标。 */
	onUiAction?: (
		item: import("../ui-slots").UiSlotEntry,
		value?: string,
		target?: { id: string; kind?: string; label?: string },
	) => void;
	state: UiState;
	liveOutputs: ReadonlyMap<string, LiveOutput>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	/** Edit-and-re-ask handler (forwarded to user message bubbles). */
	onEdit?: (
		messageId: string,
		text: string,
		attachments?: PromptAttachment[],
		target?: { conversationId?: string; sessionId?: string; sessionFile?: string },
	) => boolean | void;
	/** Kill the running bash command from its tool card (agent run continues). */
	onKillBash?: () => void;
	/** Manually retry the last failed model call (forwarded to the red error
	 *  on the last message; sends the server `retry_last` message). */
	onRetry?: () => void;
	/** Remove one queued prompt (the ✕ on a pending bubble). `index` = bubble position. */
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
	/** 撤回一条排队/插队消息（取回队列 + 文字回到输入框）。 */
	onRecallQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
	/** 思考文本是否换行（设置面板开关；false = 不换行横向滚动）。 */
	thinkingWrap?: boolean;
	/** 工具调用是否默认展开（设置面板开关；false = 默认折叠）。 */
	toolsWrap?: boolean;
	/** 工具结果图片直接显示（设置面板开关；false = 不渲染缩略图）。 */
	toolImages?: boolean;
	/** 全局搜索「会话」结果的跳转请求：目标会话 path + 命中消息锚点。
	 *  消息载入后定位到对应消息并滚动高亮，完成后回调 onJumpDone。 */
	jumpTarget?: { path: string; role: string; timestamp: number } | null;
	onJumpDone?: () => void;
	/** Temporary dispatch card for the active member's current task (shown until
	 *  the formal task input message lands; never written to the transcript). */
	collabTaskOverlay?: {
		taskId: string;
		title?: string;
		status: CollabTaskStatus;
		pending?: "approval" | "question" | "retry";
		createdAt: number;
		inputEntryId?: string;
		errorCode?: string;
		errorMessage?: string;
		instruction?: string;
		loading?: boolean;
		detailError?: string;
	} | null;
}

export function MessageList({
	state,
	collabRequest,
	collabReplyJump,
	liveOutputs,
	toolStatuses,
	onEdit,
	onKillBash,
	onRetry,
	onRemoveQueued,
	onRecallQueued,
	thinkingWrap,
	toolsWrap,
	toolImages,
	jumpTarget,
	onJumpDone,
	collabTaskOverlay,
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	uiChatEmpty,
	onUiAction,
}: MessageListProps) {
	const t = useT();
	const exportImage = useExportImage();
	const scrollRef = useRef<HTMLDivElement>(null);
	const loadEarlierRef = useRef<HTMLButtonElement>(null);
	const [stickBottom, setStickBottom] = useState(true);
	const stickRef = useRef(true);
	/** 上一帧 scrollTop —— 判定滚动方向（向上 = 用户要离开底部）。 */
	const prevStRef = useRef(0);
	/** 上一帧 scrollHeight —— 布局塌缩/增长的判据（用户滚轮不会改变内容高度）。 */
	const prevScrollHeightRef = useRef(0);
	/** 用户已主动离开底部：流式结束 / finalize 塌缩时不再自动吸回。 */
	const escapedRef = useRef(false);
	const pagingRef = useRef(false);
	const [paging, setPaging] = useState(false);
	/** 向上加载/高度变化期间保持视口锚点（消息 ID + 相对容器顶部偏移）。 */
	const anchorRef = useRef<{ id: string; offset: number } | null>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const resizeRafRef = useRef(0);
	const scrollFollowupRafRef = useRef(0);
	/** 同步首屏填充是否还在本帧排队：T6 等填充稳定后再记提交。 */
	const syncFillPendingRef = useRef(false);
	/** Timestamp until which scroll events are treated as programmatic. */
	const progUntilRef = useRef(0);
	/** 会话内搜索栏（Ctrl+F / Cmd+F）。 */
	const [searchOpen, setSearchOpen] = useState(false);
	// A formal user identity (rather than text or timestamps) scopes retry display.
	const boundary = useMemo(() => currentTurnBoundary(state.messages), [state.messages]);
	const retrying = !!state.retry && !!state.isStreaming;
	const compacting = !!state.compaction;
	/** Persisted messages + the live assistant message, without the finalize overlap. */
	const currentStreamingMessage = useMemo(
		() => reconcileStreamingMessage(state.messages, state.streamingMessage, boundary.userIndex),
		[state.messages, state.streamingMessage, boundary.userIndex],
	);
	/** 自动重试会先从权威快照撤掉失败 attempt；保留最后一份流式内容作为
	 *  重试等待期间的视觉占位（不带错误态），避免长回复瞬间塌缩成 scrollTop=0。
	 *  新 attempt 到达或重试结算后立即回到权威消息，不影响转录与最终错误。 */
	const lastStreamingRef = useRef<{
		conversationId: string;
		sessionId: string;
		userId: string;
		checkpointId: string | undefined;
		message: UiMessage;
	} | null>(null);
	const cache = lastStreamingRef.current;
	const sessionId = state.sessionId || "";
	const checkpointId = boundary.lastAssistant?.id;
	const sameTurn =
		!!cache &&
		!!state.conversationId &&
		!!boundary.userId &&
		cache.conversationId === state.conversationId &&
		cache.sessionId === sessionId &&
		cache.userId === boundary.userId &&
		cache.checkpointId === checkpointId;
	const formalHandoff = !!state.streamingMessage && !currentStreamingMessage;
	const actual = turnPresentation(boundary, state.isStreaming, currentStreamingMessage, retrying, compacting);
	const cachedStreamingMessage =
		retrying && sameTurn && !formalHandoff && !currentStreamingMessage
			? reconcileStreamingMessage(state.messages, cache.message, boundary.userIndex)
			: null;
	const visibleStreamingMessage = currentStreamingMessage ?? cachedStreamingMessage;
	const presentation = cachedStreamingMessage
		? turnPresentation(boundary, state.isStreaming, cachedStreamingMessage, retrying, compacting)
		: actual;
	// Keep only a frame which actually belongs to this formal user turn. Do not
	// retain a previous user's frame, finalized overlap, or unowned early frame.
	useLayoutEffect(() => {
		if (currentStreamingMessage && state.conversationId && boundary.userId && !actual.unownedLive && !compacting) {
			lastStreamingRef.current = {
				conversationId: state.conversationId,
				sessionId,
				userId: boundary.userId,
				checkpointId,
				message: currentStreamingMessage,
			};
		} else if (!sameTurn || formalHandoff || !state.isStreaming || compacting || actual.unownedLive) {
			lastStreamingRef.current = null;
		}
	}, [
		currentStreamingMessage,
		state.conversationId,
		sessionId,
		boundary.userId,
		checkpointId,
		actual.unownedLive,
		compacting,
		sameTurn,
		formalHandoff,
		state.isStreaming,
	]);
	// Collaboration dispatch overlay: show the task instruction from the moment
	// dispatch is accepted until the task's own formal user message appears.
	const collabOverlay = useMemo(() => {
		const o = collabTaskOverlay;
		if (!o) return null;
		const active = o.status === "starting" || o.status === "running";
		const failed = o.status === "failed" || o.status === "interrupted";
		if (!active && !failed) return null;
		// Replace the temporary card ONLY when the task's own persisted input
		// entry is present among visible messages (never infer from timestamps).
		const hasFormalInput =
			!!o.inputEntryId && state.messages.some((m) => m.role === "user" && m.entryId === o.inputEntryId);
		if (hasFormalInput) return null;
		// After the formal message exists (or for a task that already ran) the
		// transcript itself is authoritative — only show while waiting for input
		// or when a task failed/interrupted before producing any input.
		if (!active && o.inputEntryId) return null;
		const iconStatus: ResolvedSessionStatus = active
			? { kind: "waiting", labelKey: "collabTaskStarting" }
			: { kind: "failure", labelKey: o.status === "interrupted" ? "collabTaskInterrupted" : "collabTaskFailed" };
		let reason = o.errorMessage ?? "";
		if (!reason && failed) {
			if (o.errorCode === "DISPATCH_FAILED") reason = t("collabErrorDispatchFailed");
			else if (o.errorCode === "NOT_STARTED" || o.errorCode === "INPUT_NOT_STARTED") {
				reason = t("collabErrorNotStarted");
			} else if (o.errorCode) reason = o.errorCode;
		}
		return { o, active, failed, iconStatus, reason };
	}, [collabTaskOverlay, state.messages, t]);
	// 仅搜索需要拼接完整历史。正常流式更新只复制已加载的消息。
	const searchMessages = useMemo(
		() => (searchOpen && visibleStreamingMessage ? [...state.messages, visibleStreamingMessage] : state.messages),
		[searchOpen, state.messages, visibleStreamingMessage],
	);
	/** 动态首屏窗口：先只挂载最新回合，再按容器实际高度分批向前补齐（DOM 高度决定工作量）。 */
	const defaultWindowStart = Math.max(0, boundary.userIndex);
	const [windowStartId, setWindowStartId] = useState<string | null>(
		() => state.messages[defaultWindowStart]?.id ?? null,
	);
	const anchoredWindowStart = useMemo(
		() => (windowStartId ? state.messages.findIndex((message) => message.id === windowStartId) : -1),
		[state.messages, windowStartId],
	);
	const startIndex = anchoredWindowStart >= 0 ? anchoredWindowStart : defaultWindowStart;
	const windowMessages = useMemo(() => {
		const page = state.messages.slice(startIndex);
		if (visibleStreamingMessage) page.push(visibleStreamingMessage);
		return page;
	}, [state.messages, startIndex, visibleStreamingMessage]);
	const hasEarlierMessages = startIndex > 0;
	useEffect(() => {
		if (windowStartId && anchoredWindowStart >= 0) return;
		const nextId = state.messages[defaultWindowStart]?.id ?? null;
		if (nextId !== windowStartId) setWindowStartId(nextId);
	}, [windowStartId, anchoredWindowStart, defaultWindowStart, state.messages]);

	// 只有最后一问之后的回复会继续增长。之前回合的对象保持稳定，让 Message 跳过重复渲染。
	const latestStart = Math.max(startIndex, boundary.userIndex + 1);
	const activityStart = presentation.unownedLive ? state.messages.length : latestStart;
	// 增量可能早于标记 isStreaming 的快照到达。
	const latestStreaming = presentation.conversationBusy;
	const turnActivities = useMemo(
		() =>
			collectTurnActivities(
				windowMessages.slice(activityStart - startIndex),
				presentation.unownedLive || presentation.turnStreaming,
			),
		[windowMessages, activityStart, startIndex, presentation.unownedLive, presentation.turnStreaming],
	);
	// 历史回合从不受当前会话忙碌状态影响。
	const earlierActivities = useMemo(
		() => collectTurnActivities(state.messages.slice(startIndex, activityStart), false),
		[state.messages, startIndex, activityStart],
	);
	/**
	 * toolResult lookup, memoized on the messages array. The server keeps the
	 * array reference stable while the message set is unchanged, so this Map is
	 * rebuilt only when a new tool result actually arrives — not every snapshot.
	 */
	const toolResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of state.messages) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [state.messages]);
	/**
	 * Original attachments per user question (memoized on the stable messages
	 * array) — restored in the edit composer because the fork drops the
	 * attachment asides that follow the question. Pure logic lives in
	 * question-attachments.ts (unit-tested).
	 */
	const questionAttachments = useMemo(
		() => collectQuestionAttachments(state.messages.slice(startIndex)),
		[state.messages, startIndex],
	);
	// 末尾的 system 消息不参与渲染。
	const lastId = useMemo(() => {
		if (visibleStreamingMessage && visibleStreamingMessage.role !== "system") return visibleStreamingMessage.id;
		for (let i = state.messages.length - 1; i >= 0; i--) {
			if (state.messages[i].role !== "system") return state.messages[i].id;
		}
		return null;
	}, [state.messages, visibleStreamingMessage]);

	// All user questions of the current conversation — the source for the
	// floating question-nav rail (memoized on the stable messages array).
	const { questions, qnIndex } = useMemo(() => {
		const questions: { id: string; text: string }[] = [];
		const qnIndex = new Map<string, number>();
		for (const m of state.messages) {
			if (m.role !== "user") continue;
			const joined = m.content
				.map((b) => asText(b)?.text ?? "")
				.filter(Boolean)
				.join(" ");
			// Skill invocations show the user's own args (or the skill name),
			// never the expanded SKILL.md dump.
			const sb = parseSkillBlock(joined);
			const text = sb ? (sb.userMessage ?? `skill:${sb.name}`) : joined.trim();
			if (!text) continue;
			qnIndex.set(m.id, questions.length);
			questions.push({ id: m.id, text });
		}
		return { questions, qnIndex };
	}, [state.messages]);

	// -- floating question-nav rail --------------------------------------------
	/** Index of the question currently on screen (or last jumped to); -1 = none. */
	const [activeIdx, setActiveIdx] = useState(-1);
	const activeIdxRef = useRef(-1);
	// 未加载的问题仍参与全局编号与跳转，但滚动时无需在 DOM 中查找它们。
	const firstLoadedQuestion = useMemo(() => {
		for (let i = startIndex; i < state.messages.length; i++) {
			const index = qnIndex.get(state.messages[i].id);
			if (index !== undefined) return index;
		}
		return -1;
	}, [qnIndex, state.messages, startIndex]);

	// Which question is currently on screen (drives the bar highlight).
	const updateActiveFromScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el || !questions.length) return;
		const containerTop = el.getBoundingClientRect().top;
		const margin = 140;
		let best = -1;
		for (let i = firstLoadedQuestion; i >= 0 && i < questions.length; i++) {
			const node = el.querySelector<HTMLElement>(`[data-msg-id="${questions[i].id}"]`);
			if (!node) continue;
			if (node.getBoundingClientRect().top <= containerTop + margin) best = i;
			else break;
		}
		if (best !== activeIdxRef.current) {
			activeIdxRef.current = best;
			setActiveIdx(best);
		}
	}, [questions, firstLoadedQuestion]);

	// Pick the initial active question when the message set changes.
	useEffect(updateActiveFromScroll, [updateActiveFromScroll]);

	const ensureMessageVisible = useCallback(
		(id: string) => {
			const next = ensureMessageInWindow(state.messages, startIndex, id);
			if (next === startIndex) return;
			const nextId = state.messages[next]?.id;
			if (nextId) setWindowStartId(nextId);
		},
		[state.messages, startIndex],
	);

	// 导出目录改为按需构建：这里只保存消息数组引用（O(1)），不扫描全文/不复制文本。
	useEffect(() => {
		setExportMessageSource(state.messages);
	}, [state.messages]);

	// Ctrl+F / Cmd+F 打开搜索（可编辑元素内不抢占）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			e.preventDefault();
			setSearchOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
	/** Reveal the target page before locating its message in the DOM. */
	const jumpTo = useCallback(
		(id: string) => {
			flushSync(() => ensureMessageVisible(id));
			const qIdx = qnIndex.get(id) ?? -1;
			activeIdxRef.current = qIdx;
			setActiveIdx(qIdx);
			requestAnimationFrame(() => {
				const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`);
				if (el) {
					// Clear the flash from any previously jumped-to message, then
					// restart the highlight animation on the target.
					scrollRef.current?.querySelectorAll(".msg-flash").forEach((n) => n.classList.remove("msg-flash"));
					el.scrollIntoView({ block: "start" });
					el.classList.remove("msg-flash");
					void el.offsetWidth; // restart the highlight animation
					el.classList.add("msg-flash");
					// 问题跳转 = 主动离开底部；流结束时不要被吸回去
					if (el !== scrollRef.current?.lastElementChild) escapedRef.current = true;
				}
			});
		},
		[ensureMessageVisible, qnIndex],
	);
	const completedCollabJump = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (
			collabReplyJump &&
			completedCollabJump.current !== collabReplyJump.nonce &&
			state.messages.some((m) => m.role === "assistant" && m.id === collabReplyJump.id)
		) {
			completedCollabJump.current = collabReplyJump.nonce;
			requestAnimationFrame(() => jumpTo(collabReplyJump.id));
		}
	}, [collabReplyJump, jumpTo, state.messages]);

	// ---- 新压缩摘要到达：自动展开 + 滚动定位 ------------------------------
	// 压缩动辄数十秒，用户很可能已上滚回看；完成 toast 出现时新摘要卡在下方
	// 看不见。检测到同对话新增 compactionSummary → 展开该卡 + jumpTo 定位闪光。
	// 首载 / 切换对话时静默记住现有 id（历史摘要不跳转）。
	const [freshCompactionId, setFreshCompactionId] = useState<string | null>(null);
	const compactionSeenRef = useRef<{ convId: string; ids: Set<string> } | null>(null);
	const jumpedCompactionRef = useRef<string | null>(null);
	useEffect(() => {
		const cur = compactionSeenRef.current;
		if (!cur || cur.convId !== state.conversationId) {
			compactionSeenRef.current = {
				convId: state.conversationId,
				ids: new Set(state.messages.filter((m) => m.role === "compactionSummary").map((m) => m.id)),
			};
			jumpedCompactionRef.current = null;
			setFreshCompactionId(null);
			return;
		}
		for (const m of state.messages) {
			if (m.role === "compactionSummary" && !cur.ids.has(m.id)) {
				cur.ids.add(m.id);
				setFreshCompactionId(m.id);
				break;
			}
		}
	}, [state.messages, state.conversationId]);
	useEffect(() => {
		// jumpTo 身份随 messages 变化，守卫保证每个新摘要只跳一次
		if (!freshCompactionId || jumpedCompactionRef.current === freshCompactionId) return;
		jumpedCompactionRef.current = freshCompactionId;
		jumpTo(freshCompactionId);
	}, [freshCompactionId, jumpTo]);

	// ---- 全局搜索「会话」结果跳转 ----------------------------------------
	// 锚点 = role + timestamp；会话载入后从 UiMessage[] 解析出 message id。
	const jumpMsgId = useMemo(() => {
		if (!jumpTarget) return null;
		return state.messages.find((m) => m.role === jumpTarget.role && m.timestamp === jumpTarget.timestamp)?.id ?? null;
	}, [state.messages, jumpTarget]);

	useEffect(() => {
		if (!jumpTarget) return;
		if (jumpMsgId) {
			// 目标消息已就位：展开（如折叠）→ 滚动定位 → 高亮，再告诉上层结束
			jumpTo(jumpMsgId);
			onJumpDone?.();
			return;
		}
		// 目标会话已载入但找不到该消息（转录被压缩 / 锚点过期）→ 放弃
		if (state.sessionFile === jumpTarget.path && state.messages.length > 0) {
			onJumpDone?.();
		}
		// 会话还在切换中（快照未到）→ 保持等待，消息数组更新后再试
	}, [jumpMsgId, jumpTo, onJumpDone, jumpTarget, state.sessionFile, state.messages.length]);

	/** Only an actual upward input may disarm stick-to-bottom. Scroll events alone
	 *  are ambiguous during streaming growth and layout shifts. */
	const escapeBottom = useCallback(() => {
		escapedRef.current = true;
		stickRef.current = false;
		setStickBottom(false);
	}, []);

	/** 触屏：手指往下拖 = 内容往上走。滚轮/滚动条已由 onWheel / onPointerDown 覆盖，
	 *  不补这条手机上一路贴底、读不了历史。 */
	const touchStartYRef = useRef<number | null>(null);
	const onTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
		touchStartYRef.current = e.touches[0]?.clientY ?? null;
	}, []);
	const onTouchMove = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			const startY = touchStartYRef.current;
			const y = e.touches[0]?.clientY;
			if (startY === null || y === undefined) return;
			// 内部还能向上滚的容器（工具输出/代码块）自己消费这段手势。
			if (y - startY > 8 && !isNestedWheelScroll(e.target, e.currentTarget)) escapeBottom();
		},
		[escapeBottom],
	);
	const onListKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") escapeBottom();
		},
		[escapeBottom],
	);

	const loadEarlierMessages = useCallback(() => {
		const root = scrollRef.current;
		if (!root || pagingRef.current || startIndex <= 0) return;
		const nextStart = extendMessageWindowStart(state.messages, startIndex, 2);
		const nextId = state.messages[nextStart]?.id;
		if (nextStart >= startIndex || !nextId) return;
		const rootTop = root.getBoundingClientRect().top;
		const candidates = [...root.querySelectorAll<HTMLElement>("[data-lazy-id]")];
		const anchor = candidates.find((element) => element.getBoundingClientRect().bottom > rootTop) ?? candidates[0];
		const anchorId = anchor?.dataset.lazyId;
		const anchorOffset = anchor ? anchor.getBoundingClientRect().top - rootTop : 0;
		anchorRef.current = anchorId ? { id: anchorId, offset: anchorOffset } : null;
		pagingRef.current = true;
		setPaging(true);
		escapedRef.current = true;
		stickRef.current = false;
		setStickBottom(false);
		progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		flushSync(() => {
			setWindowStartId(nextId);
		});
		const align = () => {
			if (!anchorId) return;
			const currentRoot = scrollRef.current;
			const currentAnchor = currentRoot?.querySelector<HTMLElement>(`[data-lazy-id="${anchorId}"]`);
			if (!currentRoot || !currentAnchor) return;
			const delta = currentAnchor.getBoundingClientRect().top - currentRoot.getBoundingClientRect().top - anchorOffset;
			if (Math.abs(delta) > 0.5) currentRoot.scrollTop += delta;
			progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		};
		align();
		requestAnimationFrame(() => {
			align();
			requestAnimationFrame(() => {
				align();
				pagingRef.current = false;
				setPaging(false);
			});
		});
	}, [state.messages, startIndex]);

	useEffect(() => {
		const root = scrollRef.current;
		const target = loadEarlierRef.current;
		if (!root || !target || !hasEarlierMessages || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			(entries) => {
				// 初始贴底自动填充/缓冲期间不把顶部哨兵当成用户上翻意图。
				if (entries.some((entry) => entry.isIntersecting) && !stickRef.current) loadEarlierMessages();
			},
			{ root, rootMargin: "240px 0px 0px", threshold: 0 },
		);
		observer.observe(target);
		return () => observer.disconnect();
	}, [hasEarlierMessages, loadEarlierMessages]);

	// 同步首屏填充：只补满可视区域，避免 useLayoutEffect 阻塞首帧绘制。
	useLayoutEffect(() => {
		syncFillPendingRef.current = false;
		const el = scrollRef.current;
		if (!el || startIndex <= 0 || pagingRef.current || escapedRef.current || !stickRef.current) return;
		const { contentHeight, visibleHeight } = measureScrollLayout(el, contentRef.current);
		if (visibleHeight <= 0) return;
		const targetHeight = visibleHeight * FIRST_SCREEN_HEIGHT_RATIO;
		if (contentHeight >= targetHeight) return;
		const loadedTurns = Math.max(1, countUserTurns(state.messages, startIndex));
		const perTurn = Math.max(120, contentHeight / loadedTurns);
		const addTurns = Math.max(1, Math.min(4, Math.ceil((targetHeight - contentHeight) / perTurn)));
		const nextStart = extendMessageWindowStart(state.messages, startIndex, addTurns);
		if (nextStart >= startIndex) return;
		const nextId = state.messages[nextStart]?.id;
		if (!nextId) return;
		syncFillPendingRef.current = true;
		setWindowStartId(nextId);
	}, [startIndex, state.messages, state.conversationId, visibleStreamingMessage?.id]);

	// T6：React 完成目标会话首屏提交（仅开发性能配置开启时测量；默认零开销）。
	// 动态填充会在同一帧内追加几批历史；等填充稳定后再记提交时间，避免只量到第一轮。
	useLayoutEffect(() => {
		if (!isSwitchPerfEnabled() || syncFillPendingRef.current) return;
		const root = scrollRef.current;
		const layout = root ? measureScrollLayout(root, contentRef.current) : { contentHeight: 0, visibleHeight: 0 };
		if (root && contentRef.current && startIndex > 0 && stickRef.current && !escapedRef.current) {
			if (layout.visibleHeight > 0 && layout.contentHeight < layout.visibleHeight - 1) return;
		}
		const mounted = root?.querySelectorAll("[data-msg-id]").length ?? 0;
		let chars = 0;
		for (const m of windowMessages) {
			for (const b of m.content) {
				if (b?.type === "text" && typeof (b as { text?: unknown }).text === "string") {
					chars += (b as { text: string }).text.length;
				}
			}
		}
		markSwitchCommitted(state.conversationId, mounted, chars, {
			contentHeight: layout.contentHeight,
			visibleHeight: layout.visibleHeight,
			filled: startIndex <= 0 || (layout.visibleHeight > 0 && layout.contentHeight >= layout.visibleHeight - 1),
		});
	}, [state.conversationId, state.messages, visibleStreamingMessage, windowMessages, startIndex]);

	useEffect(() => {
		if (!exportImage.open) return;
		// 导出目录已按会话顺序排列，最早一条可见时，其后的选中消息也都已加载。
		const earliest = exportImage.selectedIds[0];
		if (earliest) ensureMessageVisible(earliest);
	}, [exportImage.open, exportImage.selectedIds, ensureMessageVisible]);

	// 首屏绘制后的异步缓冲填充：再补约 0.75 屏额外历史；卸载/切换会话/用户上滚立即取消。
	useEffect(() => {
		if (startIndex <= 0) return;
		let cancelled = false;
		let raf1 = 0;
		let raf2 = 0;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const run = () => {
			if (cancelled) return;
			const el = scrollRef.current;
			if (!el || pagingRef.current || escapedRef.current || !stickRef.current) return;
			const { contentHeight, visibleHeight } = measureScrollLayout(el, contentRef.current);
			if (visibleHeight <= 0) return;
			const targetHeight = visibleHeight * FIRST_SCREEN_BUFFER_RATIO;
			if (contentHeight >= targetHeight) return;
			const loadedTurns = Math.max(1, countUserTurns(state.messages, startIndex));
			const perTurn = Math.max(120, contentHeight / loadedTurns);
			const addTurns = Math.max(1, Math.min(2, Math.ceil((targetHeight - contentHeight) / perTurn)));
			const nextStart = extendMessageWindowStart(state.messages, startIndex, addTurns);
			if (nextStart >= startIndex) return;
			const nextId = state.messages[nextStart]?.id;
			if (!nextId) return;
			setWindowStartId(nextId);
		};
		// 双 rAF + setTimeout：确保首屏已获得绘制机会后再补缓冲，不挤占首帧提交。
		raf1 = requestAnimationFrame(() => {
			if (cancelled) return;
			raf2 = requestAnimationFrame(() => {
				if (cancelled) return;
				timer = setTimeout(run, 0);
			});
		});
		return () => {
			cancelled = true;
			if (raf1) cancelAnimationFrame(raf1);
			if (raf2) cancelAnimationFrame(raf2);
			if (timer !== null) clearTimeout(timer);
		};
	}, [startIndex, state.messages, state.conversationId, visibleStreamingMessage?.id]);

	// 内容高度变化（图片/代码块/公式/折叠展开）修正滚动位置：同帧合并，最多一次校正。
	useEffect(() => {
		const el = scrollRef.current;
		const content = contentRef.current;
		if (!el || !content || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			if (resizeRafRef.current) return;
			resizeRafRef.current = requestAnimationFrame(() => {
				resizeRafRef.current = 0;
				const root = scrollRef.current;
				if (!root || pagingRef.current) return;
				if (stickRef.current && !escapedRef.current) {
					root.scrollTop = root.scrollHeight;
					return;
				}
				const anchor = anchorRef.current;
				if (!anchor) return;
				const nodes = root.querySelectorAll<HTMLElement>("[data-lazy-id]");
				let target: HTMLElement | undefined;
				for (const node of nodes) {
					if (node.dataset.lazyId === anchor.id) {
						target = node;
						break;
					}
				}
				if (!target) return;
				const delta = target.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset;
				if (Math.abs(delta) > 0.5) root.scrollTop += delta;
			});
		});
		ro.observe(content);
		return () => {
			ro.disconnect();
			if (resizeRafRef.current) {
				cancelAnimationFrame(resizeRafRef.current);
				resizeRafRef.current = 0;
			}
		};
	}, []);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const dSt = el.scrollTop - prevStRef.current;
		const dSh = el.scrollHeight - prevScrollHeightRef.current;
		prevStRef.current = el.scrollTop;
		prevScrollHeightRef.current = el.scrollHeight;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
		// Programmatic jumps (scrollToBottom re-asserts) land here too — never
		// treat them as upward user intent, or the stick gets undone instantly.
		const programmatic = Date.now() < progUntilRef.current;
		const decision = classifyScroll({
			dSt,
			dSh,
			escaped: escapedRef.current,
			graceActive: programmatic,
			stuck: stickRef.current,
		});
		if (decision.reassert) {
			progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
			el.scrollTop = el.scrollHeight;
		}
		if (decision.flipEscape) escapedRef.current = true;
		if (nearBottom && dSt >= 0) {
			escapedRef.current = false; // 滚回了底部
		}
		// A programmatic jump's echo scroll event can fire after the bottom moved
		// slightly (height corrections between assignment and event dispatch),
		// making nearBottom false at echo time — clearing stickRef here kills the
		// RO / MutationObserver / effect re-pin gates and the bottom drifts away
		// forever after (Back-to-bottom lands short, chip lingers). Within the
		// grace window the jump owns the stick: never clear it from its own echo.
		if (!programmatic) {
			// Streaming and changes to message height can also produce negative dSt.
			// Real upward input calls escapeBottom().
			if (dSt >= 0 && nearBottom) {
				// Reached the bottom going down: re-arm.
				stickRef.current = true;
			}
			// dSt >= 0 && !nearBottom: NOT leaving intent — the user is moving
			// TOWARD the bottom while coalesced growth opens a gap under the
			// wheel (live dump: dSh=187 vs dSt=+93.6 → gap≈94 → disarmed stick,
			// unreachable bottom). Keep the current stick state so the RO/MO
			// re-pins can close the gap.
		}
		setStickBottom(stickRef.current);
		// 合并同一帧里重复的滚动事件：问题导航高亮 + 阅读锚点捕获只做一次。
		if (!scrollFollowupRafRef.current) {
			scrollFollowupRafRef.current = requestAnimationFrame(() => {
				scrollFollowupRafRef.current = 0;
				const root = scrollRef.current;
				if (!root) return;
				updateActiveFromScroll();
				if (!stickRef.current) {
					const rootTop = root.getBoundingClientRect().top;
					const candidates = root.querySelectorAll<HTMLElement>("[data-lazy-id]");
					let anchor: HTMLElement | undefined;
					for (const node of candidates) {
						if (node.getBoundingClientRect().bottom > rootTop) {
							anchor = node;
							break;
						}
					}
					anchorRef.current = anchor?.dataset.lazyId
						? { id: anchor.dataset.lazyId, offset: anchor.getBoundingClientRect().top - rootTop }
						: null;
				}
			});
		}
		if (el.scrollTop < 400 && hasEarlierMessages && !stickRef.current) loadEarlierMessages();
	}, [updateActiveFromScroll, hasEarlierMessages, loadEarlierMessages]);

	useEffect(
		() => () => {
			if (scrollFollowupRafRef.current) cancelAnimationFrame(scrollFollowupRafRef.current);
		},
		[],
	);

	// 流结束兜底：finalize 瞬间 streaming→persisted 切换可能让内容高度塌缩一帧，
	// 浏览器把视口 clamp 到半路；若用户并未主动离开（!escaped），等布局稳定后吸回底部。
	const wasStreamingRef = useRef(false);
	useEffect(() => {
		const was = wasStreamingRef.current;
		wasStreamingRef.current = !!state.isStreaming;
		if (was && !state.isStreaming && !escapedRef.current && !pagingRef.current) {
			const snap = () => {
				const el = scrollRef.current;
				if (el && !escapedRef.current && !pagingRef.current) {
					el.scrollTop = el.scrollHeight;
					stickRef.current = true;
					setStickBottom(true);
				}
			};
			requestAnimationFrame(() => requestAnimationFrame(snap));
			const t = setTimeout(snap, 180);
			return () => clearTimeout(t);
		}
	}, [state.isStreaming]);

	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickRef.current && !pagingRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [state.messages, visibleStreamingMessage, state.isStreaming, liveOutputs, startIndex]);

	// Queued prompts (插队/排队) render as pending bubbles at the list bottom —
	// include them in the stick-to-bottom deps so a newly queued message is
	// scrolled into view when the user hasn't left the bottom.
	const queueSig = state.queue.steering.join("\u0000") + "\u0001" + state.queue.followUp.join("\u0000");
	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [queueSig]);

	// The composer sits BELOW this scroll container in a flex column. Its
	// growth shrinks this box from the bottom; ChatInput sets scrollTop =
	// pre-transient position + net growth, so the anchor row stays stationary.
	// Only box GROWTH (composer shrink) needs a nudge — clamp the stranded
	// scrollTop back so no dead gap lingers at the bottom. Content-height
	// growth (streaming appends, image loads) doesn't change the box and stays
	// covered by the messages/liveOutputs snap effects.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let prevH = el.clientHeight;
		const ro = new ResizeObserver(() => {
			const h = el.clientHeight;
			const grew = h - prevH;
			prevH = h;
			if (grew > 0 && !pagingRef.current) el.scrollTop = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	// Content-level growth watch: the RO above only sees the BOX of .messages.
	// Content growing INSIDE the container without a React state change —
	// extension / liveOutputs / tool cards mutating via DOM, post-jump height
	// corrections in tool cards — is invisible to the RO AND to the
	// messages/liveOutputs snap effects: the bottom drifts away silently with
	// zero scroll events. A MutationObserver on the scroll content closes that
	// gap: any content mutation while stuck && !escaped re-pins the bottom,
	// coalesced to at most one snap per frame. No feedback loop: snap mutates
	// scrollTop only — no DOM mutation, so the observer never re-triggers.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof MutationObserver === "undefined") return;
		let queued = false;
		const mo = new MutationObserver(() => {
			if (queued) return;
			queued = true;
			requestAnimationFrame(() => {
				queued = false;
				const el2 = scrollRef.current;
				if (el2 && stickRef.current && !escapedRef.current && !pagingRef.current) {
					el2.scrollTop = el2.scrollHeight;
					// keep the chip's state source in sync (same as RO re-pin)
					setStickBottom(true);
				}
			});
		});
		mo.observe(el, { childList: true, subtree: true, characterData: true });
		return () => mo.disconnect();
	}, []);

	const scrollToBottom = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		stickRef.current = true;
		escapedRef.current = false;
		setStickBottom(true);
		// Mark programmatic scrolling so onScroll won't misread our own jumps
		// (or stream re-render layout shifts in the same window) as upward
		// user intent — that used to flip escapedRef and undo the stick.
		progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		const snap = () => {
			const el2 = scrollRef.current;
			if (!el2 || !stickRef.current || escapedRef.current) return;
			progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
			el2.scrollTop = el2.scrollHeight;
		};
		snap();
		// Re-assert while live content keeps inflating the bottom: streaming
		// deltas / attach trickle append after the jump, and a one-shot
		// scrollTop=scrollHeight lands short of the moving bottom.
		requestAnimationFrame(() => requestAnimationFrame(snap));
		setTimeout(snap, 120);
		setTimeout(snap, 300);
		setTimeout(snap, 600);
	}, []);

	// The rail is a pointer-event target so it can expand on hover; forward
	// wheel over it (collapsed strip or expanded panel) to the message list.
	const railRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const rail = railRef.current;
		const el = scrollRef.current;
		if (!rail || !el) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			// In "many questions" mode the hover panel is a scrollable list —
			// wheel over it scrolls the list itself (when it overflows),
			// otherwise it falls through to the message list.
			const list = rail.querySelector<HTMLElement>(".qn-list");
			if (list && list.contains(e.target as Node) && list.scrollHeight > list.clientHeight) {
				list.scrollTop += e.deltaY;
				return;
			}
			if (e.deltaY < 0) escapeBottom();
			el.scrollTop += e.deltaY;
		};
		rail.addEventListener("wheel", onWheel, { passive: false });
		return () => rail.removeEventListener("wheel", onWheel);
	}, [escapeBottom]);

	// Visible height of the scroll area — drives the adaptive row gap so the
	// centered tick cluster always fits (no top/bottom clipping).
	const [railH, setRailH] = useState(0);
	useEffect(() => {
		const update = () => {
			setRailH(scrollRef.current?.clientHeight ?? 0);
		};
		update();
		window.addEventListener("resize", update);
		return () => window.removeEventListener("resize", update);
	}, []);
	const n = questions.length;
	const railGap = useMemo(() => {
		if (n === 0) return 27;
		const h = railH || 600;
		return Math.max(4, Math.min(27, Math.floor((h - 16) / n) - 3));
	}, [n, railH]);
	/** Many questions: per-tick chips would overlap (pitch < ~24px), so the
	 *  hover panel becomes a scrollable list instead. */
	const many = railGap < 20;

	// 流式增量只改变消息正文时，复用问题导航的两组按钮。
	const questionRail = useMemo(
		() =>
			questions.length > 0 && (
				<div
					className={`qn-rail ${many ? "many" : ""}`}
					ref={railRef}
					aria-label={t("questionNavTitle")}
					style={{ "--rail-gap": `${railGap}px` } as CSSProperties}
				>
					{questions.map((q, i) => (
						<button
							type="button"
							key={q.id}
							className={`qn-bar ${i === activeIdx ? "active" : ""}`}
							aria-label={`${i + 1}. ${q.text}`}
							onClick={() => jumpTo(q.id)}
						>
							<span className="qn-bar-text">
								{i + 1}. {q.text}
							</span>
						</button>
					))}
					{many && (
						<div className="qn-list">
							{questions.map((q, i) => (
								<button
									type="button"
									key={q.id}
									className={`qn-list-item ${i === activeIdx ? "active" : ""}`}
									aria-label={`${i + 1}. ${q.text}`}
									onClick={() => jumpTo(q.id)}
								>
									<span className="qn-list-idx">{i + 1}</span>
									<span className="qn-list-text">{q.text}</span>
								</button>
							))}
						</div>
					)}
				</div>
			),
		[questions, many, railGap, t, activeIdx, jumpTo],
	);

	return (
		<div className={`messages-wrap${exportImage.open ? " messages-exporting" : ""}`}>
			<div
				// 阅读历史时允许原生滚动锚定，贴底和上翻加载时由列表控制位置。
				className={`messages${searchOpen ? "" : stickBottom ? "" : " anchor-live"}${paging ? " anchor-paging" : ""}`}
				ref={scrollRef}
				onScroll={onScroll}
				onWheel={(e) => {
					if (e.deltaY < 0 && !isNestedWheelScroll(e.target, e.currentTarget)) escapeBottom();
				}}
				onPointerDown={(e) => {
					const el = scrollRef.current;
					if (!el) return;
					const scrollbarWidth = el.offsetWidth - el.clientWidth;
					if (scrollbarWidth > 0 && e.clientX >= el.getBoundingClientRect().right - scrollbarWidth) escapeBottom();
				}}
				onTouchStart={onTouchStart}
				onTouchMove={onTouchMove}
				onKeyDown={onListKeyDown}
			>
				<div className="messages-content" ref={contentRef}>
					{hasEarlierMessages && (
						<button
							ref={loadEarlierRef}
							type="button"
							className="msg-load-earlier"
							disabled={paging}
							onClick={loadEarlierMessages}
						>
							{paging ? t("loadingEarlierSessions") : t("loadEarlierSessions")}
						</button>
					)}
					{state.messages.length === 0 && !visibleStreamingMessage && !collabOverlay && (
						<div className="empty-state">
							<EmptyTemplateCards />
							{uiChatEmpty && uiChatEmpty.length > 0 && (
								<div className="chat-empty-slots">{renderSlotToolbar(uiChatEmpty, onUiAction)}</div>
							)}
						</div>
					)}
					{windowMessages.map((m) => {
						if (m.role === "system") return null;
						const isLive = m === visibleStreamingMessage;
						const turn = turnActivities.get(m.id) ?? earlierActivities.get(m.id);
						// 纯过程消息并入工作记录。流式首帧尚无内容时保留等待提示。
						if (
							m.role === "assistant" &&
							turn &&
							turn.ownerId !== m.id &&
							!m.errorMessage &&
							(!isLive || m.content.some((block) => block.type === "thinking" || block.type === "toolCall")) &&
							!m.content.some((block) => !!asText(block)?.text.trim())
						) {
							return null;
						}
						// A turn can display tools from several assistant messages on one owner.
						const blocks = turn ? (turn.ownerId === m.id ? turn.blocks : undefined) : m.content;
						const hasLive =
							liveOutputs.size > 0 &&
							blocks?.some((block) => {
								const tool = asToolCall(block);
								return tool && liveOutputs.has(tool.id);
							});
						const qIdx = m.role === "user" ? qnIndex.get(m.id) : undefined;
						return (
							<div key={m.id} data-lazy-id={m.id}>
								<div>
									<Message
										uiMessageActions={uiMessageActions}
										uiContextMessage={uiContextMessage}
										uiContextToolCall={uiContextToolCall}
										onUiAction={onUiAction}
										message={m}
										collabRequest={collabRequest}
										projectCwd={state.cwd}
										conversationId={state.conversationId}
										sessionId={state.sessionId}
										sessionFile={state.sessionFile}
										turnActivity={turn}
										qnIndex={qIdx}
										qnActive={qIdx !== undefined ? qIdx === activeIdx : undefined}
										onJump={jumpTo}
										toolResults={toolResults}
										liveOutputs={hasLive ? liveOutputs : EMPTY_LIVE}
										toolStatuses={toolStatuses}
										isConversationStreaming={latestStreaming}
										isMessageStreaming={isLive}
										onKillBash={onKillBash}
										onRetry={m.id === lastId ? onRetry : undefined}
										toolsWrap={toolsWrap}
										toolImages={toolImages}
										thinkingWrap={thinkingWrap}
										isLast={m.id === lastId}
										onEdit={onEdit}
										questionAttachments={questionAttachments.get(m.id)}
										searchActive={searchOpen}
										autoExpand={m.id === freshCompactionId}
									/>
								</div>
							</div>
						);
					})}
					{collabOverlay && (
						<div
							className={`msg collab-task-temp ${collabOverlay.active ? "is-starting" : "is-failed"}`}
							data-collab-task-id={collabOverlay.o.taskId}
						>
							<div className="collab-task-temp-head">
								<CollabStatusIcon status={collabOverlay.iconStatus} />
								<span className="collab-task-temp-origin">{t("collabDispatchedFromParent")}</span>
								{collabOverlay.o.title && <span className="collab-task-temp-title">{collabOverlay.o.title}</span>}
								{collabOverlay.failed && <span className="collab-task-temp-badge">{t("collabTaskNotStarted")}</span>}
							</div>
							{collabOverlay.failed && collabOverlay.reason && (
								<div className="collab-task-temp-error">{t("collabTaskReason", { reason: collabOverlay.reason })}</div>
							)}
							{collabOverlay.o.instruction ? (
								<div className="collab-task-temp-body">
									<Markdown text={collabOverlay.o.instruction} hardBreaks />
								</div>
							) : collabOverlay.o.detailError ? (
								<div className="collab-task-temp-error">{collabOverlay.o.detailError}</div>
							) : (
								<div className="collab-task-temp-loading">{t("loading")}</div>
							)}
						</div>
					)}
					{/* 仅流式中显示：isStreaming 为 false 说明运行已结算，此时若 retry
					残留必是过期 flag（结束信号丢失），不显示，后续成功消息/agent_end
					会把它清掉 */}
					{state.retry && state.isStreaming && (
						<div className="retry-notice" role="status" title={state.retry.errorMessage || undefined}>
							<span className="retry-pulse" />
							<span className="retry-text">
								{state.retry.maxAttempts > 0
									? t("retryingApi", {
											attempt: Math.max(1, state.retry.attempt),
											max: state.retry.maxAttempts,
											error: state.retry.errorMessage,
										})
									: t("retryingApiSoon", { error: state.retry.errorMessage })}
							</span>
						</div>
					)}
					{/* 压缩中常驻进度：不依赖 isStreaming（压缩本身也算 streaming，
					但即使结束信号丢失也要凭 compaction 字段显示，直到 compaction_end） */}
					{state.compaction && <CompactionBanner compaction={state.compaction} />}
					{presentation.waiting && !collabOverlay?.active && (
						<div className="streaming-wait">{t("waitingResponse")}</div>
					)}
					{state.queue.steering.map((text, i) => (
						<QueuedMessage
							key={`q-steer-${i}`}
							kind="steer"
							text={text}
							index={i}
							onRemoveQueued={onRemoveQueued}
							onRecallQueued={onRecallQueued}
						/>
					))}
					{state.queue.followUp.map((text, i) => (
						<QueuedMessage
							key={`q-fu-${i}`}
							kind="followUp"
							text={text}
							index={i}
							onRemoveQueued={onRemoveQueued}
							onRecallQueued={onRecallQueued}
						/>
					))}
				</div>
			</div>
			{!stickBottom && (
				<button type="button" className="scroll-bottom" onClick={scrollToBottom}>
					<FiArrowDown /> {t("backToBottom")}
				</button>
			)}
			<SearchBar
				containerRef={scrollRef}
				messages={searchMessages}
				startIndex={startIndex}
				toolResults={toolResults}
				onExpand={ensureMessageVisible}
				onProgrammaticScroll={escapeBottom}
				open={searchOpen}
				onClose={() => setSearchOpen(false)}
			/>
			{questionRail}
			<SaveImageDialog />
		</div>
	);
}
