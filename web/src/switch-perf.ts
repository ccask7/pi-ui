import type { ClientMessage, SwitchPerfTrace, UiMessage, UiState } from "./types";
import { getMarkdownCacheStats } from "./markdown/markdown-cache";

/**
 * 会话切换性能追踪（默认关闭）。
 *
 * 开发配置开启方式（任一）：
 *   - localStorage.setItem("ccui:perf-switch", "1")
 *   - 页面 URL 带 ?perf=1
 *   - window.__CCUI_SWITCH_PERF__ = true（在页面脚本之前注入）
 *
 * 前后端各自用自己的 performance.now() 计算耗时：前端只展示服务端随快照下发的
 * 服务端耗时字段，绝不拿客户端时钟去减服务端时间戳。
 */
export interface SwitchPerfLog {
	traceId: string;
	source: string;
	targetPath?: string;
	targetConversationId?: string;
	conversationId?: string;
	t0?: number;
	t1?: number;
	t5?: number;
	t6?: number;
	t7?: number;
	server?: SwitchPerfTrace;
	clientMs: {
		clickToSend?: number;
		sendToReceive?: number;
		receiveToCommit?: number;
		commitToPaint?: number;
		sendToPaint?: number;
		clickToPaint?: number;
		/** Time from click/send to the first screen actually filling the visible content area. */
		clickToScreenFilled?: number;
		sendToScreenFilled?: number;
	};
	metrics: {
		messageCount?: number;
		snapshotBytes?: number;
		markdownChars?: number;
		mountedMessages?: number;
		mountedMarkdownChars?: number;
		firstScreenFilled?: boolean;
		contentHeight?: number;
		visibleHeight?: number;
		firstScreenFillRatio?: number;
		longTaskCount?: number;
		longTaskTotalMs?: number;
		longTaskMaxMs?: number;
		markdownCacheHits?: number;
		markdownCacheMisses?: number;
		markdownCacheHitRate?: number;
		markdownCacheEntries?: number;
		markdownCacheBytes?: number;
		markdownCacheEvictions?: number;
	};
}

interface PendingTrace extends SwitchPerfLog {
	startedAt: number;
}

const STORAGE_KEY = "ccui:perf-switch";
let enabledOverride: boolean | null = null;
let observerStarted = false;
const longTasks: { start: number; duration: number }[] = [];
const traces = new Map<string, PendingTrace>();
const logs: string[] = [];
let pendingTraceId: string | null = null;
let traceSeq = 0;
let perfCount = 0;

function now(): number {
	return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

export function isSwitchPerfEnabled(): boolean {
	if (enabledOverride !== null) return enabledOverride;
	if (typeof window === "undefined") return false;
	try {
		if ((window as unknown as { __CCUI_SWITCH_PERF__?: unknown }).__CCUI_SWITCH_PERF__ === true) return true;
		const q = window.location?.search ?? "";
		if (/[?&]perf=1(?:&|$)/.test(q)) return true;
		return window.localStorage?.getItem(STORAGE_KEY) === "1";
	} catch {
		return false;
	}
}

/** 测试用：显式开/关（null = 恢复按 localStorage/URL 配置判断）。 */
export function setSwitchPerfEnabled(value: boolean | null): void {
	enabledOverride = value;
	if (value) ensureObserver();
}

function perfMark(name: string): void {
	if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
	try {
		performance.mark(name);
	} catch {
		/* ignore */
	}
}

function perfMeasure(name: string, startMark: string, endMark: string): void {
	if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
	try {
		performance.measure(name, startMark, endMark);
	} catch {
		/* ignore */
	}
}

/** Drop this trace's timeline entries so long runs do not accumulate marks/measures. */
function cleanupTraceTimeline(traceId: string): void {
	if (typeof performance === "undefined") return;
	const prefix = `ccui:switch:${traceId}:`;
	const marks = ["t0", "t1", "t5", "t6", "t7"];
	const measures = ["click-send", "send-receive", "receive-commit", "commit-paint", "click-paint"];
	try {
		for (const suffix of marks) performance.clearMarks?.(prefix + suffix);
		for (const suffix of measures) performance.clearMeasures?.(prefix + suffix);
	} catch {
		/* ignore */
	}
}

function ensureObserver(): void {
	if (observerStarted || typeof window === "undefined") return;
	observerStarted = true;
	try {
		const Ctor = window.PerformanceObserver;
		if (!Ctor) return;
		const supported = (Ctor as unknown as { supportedEntryTypes?: string[] }).supportedEntryTypes;
		if (supported && !supported.includes("longtask")) return;
		const observer = new Ctor((list) => {
			for (const entry of list.getEntries()) {
				if (entry.duration > 50) longTasks.push({ start: entry.startTime, duration: entry.duration });
			}
			if (longTasks.length > 500) longTasks.splice(0, longTasks.length - 500);
		});
		try {
			observer.observe({ type: "longtask", buffered: true });
		} catch {
			observer.observe({ entryTypes: ["longtask"] });
		}
	} catch {
		/* 浏览器不支持 longtask：保持核心时间点可用 */
	}
}

function newTrace(source: string, target: Partial<SwitchPerfLog> = {}): PendingTrace {
	const traceId = `sw-${Date.now().toString(36)}-${++traceSeq}`;
	const trace: PendingTrace = {
		traceId,
		source,
		...target,
		startedAt: now(),
		clientMs: {},
		metrics: {},
	};
	traces.set(traceId, trace);
	return trace;
}

/** T0：用户点击目标会话（在发送 switch 请求之前调用）。 */
export function beginSwitchTrace(target: {
	source?: string;
	targetPath?: string;
	targetConversationId?: string;
}): string | null {
	if (!isSwitchPerfEnabled()) return null;
	ensureObserver();
	const trace = newTrace(target.source ?? "click", {
		targetPath: target.targetPath,
		targetConversationId: target.targetConversationId,
	});
	trace.t0 = trace.startedAt;
	pendingTraceId = trace.traceId;
	perfMark(`ccui:switch:${trace.traceId}:t0`);
	return trace.traceId;
}

/**
 * T1：WebSocket 发送前调用。若调用方没有先做 click 埋点（比如插件/搜索触发），
 * 则以发送时刻作为 T0 兜底。返回带 traceId 的消息副本。
 */
export function instrumentSwitchMessage<T extends ClientMessage>(msg: T): T {
	if (!isSwitchPerfEnabled()) return msg;
	if (msg.type !== "switch_session" && msg.type !== "switch_conversation") return msg;
	ensureObserver();
	let trace = pendingTraceId ? traces.get(pendingTraceId) : undefined;
	if (!trace) {
		trace = newTrace("send", {
			targetPath: msg.type === "switch_session" ? msg.path : undefined,
			targetConversationId: msg.type === "switch_conversation" ? msg.id : undefined,
		});
		trace.t0 = trace.startedAt;
		perfMark(`ccui:switch:${trace.traceId}:t0`);
	}
	trace.t1 = now();
	trace.clientMs.clickToSend = trace.t0 !== undefined ? trace.t1 - trace.t0 : undefined;
	perfMark(`ccui:switch:${trace.traceId}:t1`);
	if (trace.t0 !== undefined) {
		perfMeasure(
			`ccui:switch:${trace.traceId}:click-send`,
			`ccui:switch:${trace.traceId}:t0`,
			`ccui:switch:${trace.traceId}:t1`,
		);
	}
	pendingTraceId = null;
	return { ...msg, traceId: trace.traceId };
}

function countMarkdownChars(messages: readonly UiMessage[]): number {
	let total = 0;
	for (const m of messages) {
		for (const b of m.content) {
			if (b?.type === "text" && typeof (b as { text?: unknown }).text === "string") {
				total += (b as { text: string }).text.length;
			}
		}
	}
	return total;
}

/** T5：浏览器收到本次切换的权威快照（在 dispatch 之前调用）。 */
export function markSwitchSnapshotReceived(perf: SwitchPerfTrace | undefined, rawLength: number, state: UiState): void {
	if (!isSwitchPerfEnabled() || !perf) return;
	const trace = traces.get(perf.id);
	if (!trace) return;
	const t5 = now();
	trace.t5 = t5;
	trace.conversationId = state.conversationId;
	trace.server = perf;
	trace.metrics.messageCount = state.messages.length;
	trace.metrics.snapshotBytes = rawLength;
	trace.metrics.markdownChars = countMarkdownChars(state.messages);
	perfMark(`ccui:switch:${trace.traceId}:t5`);
	if (trace.t1 !== undefined) {
		trace.clientMs.sendToReceive = t5 - trace.t1;
		perfMeasure(
			`ccui:switch:${trace.traceId}:send-receive`,
			`ccui:switch:${trace.traceId}:t1`,
			`ccui:switch:${trace.traceId}:t5`,
		);
	}
}

/** T6：React 完成目标会话首屏提交（useLayoutEffect 内调用）；随后等两帧记录 T7。 */
export function markSwitchCommitted(
	conversationId: string | undefined,
	mountedMessages: number,
	mountedMarkdownChars = 0,
	layout?: { contentHeight: number; visibleHeight: number; filled: boolean },
): void {
	if (!isSwitchPerfEnabled() || !conversationId) return;
	let pick: PendingTrace | null = null;
	for (const trace of traces.values()) {
		if (trace.t5 === undefined || trace.t6 !== undefined) continue;
		if (trace.conversationId !== conversationId) continue;
		if (!pick || trace.t5 > (pick.t5 ?? 0)) pick = trace;
	}
	if (!pick) return;
	pick.t6 = now();
	pick.metrics.mountedMessages = mountedMessages;
	pick.metrics.mountedMarkdownChars = mountedMarkdownChars;
	if (layout) {
		pick.metrics.contentHeight = Math.round(layout.contentHeight);
		pick.metrics.visibleHeight = Math.round(layout.visibleHeight);
		pick.metrics.firstScreenFillRatio =
			layout.visibleHeight > 0 ? Number((layout.contentHeight / layout.visibleHeight).toFixed(3)) : 1;
		pick.metrics.firstScreenFilled = layout.filled;
		if (pick.t0 !== undefined) pick.clientMs.clickToScreenFilled = pick.t6 - pick.t0;
		if (pick.t1 !== undefined) pick.clientMs.sendToScreenFilled = pick.t6 - pick.t1;
	}
	perfMark(`ccui:switch:${pick.traceId}:t6`);
	if (pick.t5 !== undefined) {
		pick.clientMs.receiveToCommit = pick.t6 - pick.t5;
		perfMeasure(
			`ccui:switch:${pick.traceId}:receive-commit`,
			`ccui:switch:${pick.traceId}:t5`,
			`ccui:switch:${pick.traceId}:t6`,
		);
	}
	const id = pick.traceId;
	if (typeof requestAnimationFrame === "function") {
		// rAF 回调在下一帧绘制前执行；再排一个宏任务，记录首屏已经获得绘制机会之后的时间点。
		requestAnimationFrame(() => setTimeout(() => finishTrace(id), 0));
	} else {
		finishTrace(id);
	}
}

function finishTrace(traceId: string): void {
	const trace = traces.get(traceId);
	if (!trace || trace.t7 !== undefined) return;
	const t7 = now();
	trace.t7 = t7;
	perfMark(`ccui:switch:${traceId}:t7`);
	if (trace.t6 !== undefined) {
		trace.clientMs.commitToPaint = t7 - trace.t6;
		perfMeasure(`ccui:switch:${traceId}:commit-paint`, `ccui:switch:${traceId}:t6`, `ccui:switch:${traceId}:t7`);
	}
	if (trace.t1 !== undefined) trace.clientMs.sendToPaint = t7 - trace.t1;
	if (trace.t0 !== undefined) {
		trace.clientMs.clickToPaint = t7 - trace.t0;
		perfMeasure(`ccui:switch:${traceId}:click-paint`, `ccui:switch:${traceId}:t0`, `ccui:switch:${traceId}:t7`);
	}
	const start = trace.t0 ?? trace.t1 ?? 0;
	const overlapping = longTasks.filter((t) => t.start + t.duration >= start && t.start <= t7);
	trace.metrics.longTaskCount = overlapping.length;
	trace.metrics.longTaskTotalMs = overlapping.reduce((sum, t) => sum + t.duration, 0);
	trace.metrics.longTaskMaxMs = overlapping.reduce((max, t) => Math.max(max, t.duration), 0);
	const cache = getMarkdownCacheStats();
	trace.metrics.markdownCacheHits = cache.hits;
	trace.metrics.markdownCacheMisses = cache.misses;
	trace.metrics.markdownCacheHitRate = Number(cache.hitRate.toFixed(4));
	trace.metrics.markdownCacheEntries = cache.entries;
	trace.metrics.markdownCacheBytes = cache.estimatedBytes;
	trace.metrics.markdownCacheEvictions = cache.evictions;
	const output = {
		traceId: trace.traceId,
		source: trace.source,
		targetPath: trace.targetPath,
		targetConversationId: trace.targetConversationId,
		conversationId: trace.conversationId,
		t0: trace.t0,
		t1: trace.t1,
		t5: trace.t5,
		t6: trace.t6,
		t7: trace.t7,
		server: trace.server,
		clientMs: trace.clientMs,
		metrics: trace.metrics,
	};
	const serialized = JSON.stringify(output);
	perfCount++;
	logs.push(serialized);
	if (logs.length > 200) logs.shift();
	try {
		const w = window as unknown as {
			__ccuiPerfLogs?: string[];
			__ccuiPerfCount?: number;
			__ccuiLastSwitchPerf?: unknown;
			__ccuiMarkdownCacheStats?: unknown;
		};
		w.__ccuiPerfLogs = logs;
		w.__ccuiPerfCount = perfCount;
		w.__ccuiLastSwitchPerf = output;
		w.__ccuiMarkdownCacheStats = cache;
	} catch {
		/* ignore */
	}
	console.log(`[switch-perf] ${serialized}`);
	cleanupTraceTimeline(traceId);
	traces.delete(traceId);
}

/** 测试/诊断辅助：清空内存状态（不关闭配置开关）。 */
export function resetSwitchPerf(): void {
	traces.clear();
	pendingTraceId = null;
	perfCount = 0;
	longTasks.length = 0;
	logs.length = 0;
	try {
		const w = window as unknown as {
			__ccuiPerfLogs?: string[];
			__ccuiPerfCount?: number;
			__ccuiLastSwitchPerf?: unknown;
		};
		w.__ccuiPerfLogs = logs;
		w.__ccuiPerfCount = 0;
		w.__ccuiLastSwitchPerf = undefined;
	} catch {
		/* ignore */
	}
}
