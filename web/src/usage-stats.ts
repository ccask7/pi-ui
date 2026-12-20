/// <reference lib="dom" />
/**
 * 输入框用量环的独立小 store（只给 UsageIndicator 订阅）。
 *
 * 为什么不走 props / app-globals：
 *  - stats 属于快照流数据，按 app-globals.ts 的纪律不能进全局 store（会绕过 ChatInput
 *    的 memo，每条流式增量都重渲染整个输入框）；
 *  - 走 props 也一样会把 stats 的变化传给整个 ChatInput。
 *  这里用模块级 store + useSyncExternalStore，只有圆环自己按需重渲染；
 *  setUsageStats 按字段比对，数值没变就不通知。
 */

import { useSyncExternalStore } from "react";
import type { UiState } from "./types";

export type UsageStats = UiState["stats"];

let cached: UsageStats | null = null;
const listeners = new Set<() => void>();

function sameTask(a: UsageStats["task"], b: UsageStats["task"]): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

function sameStats(a: UsageStats | null, b: UsageStats | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.cost === b.cost &&
		a.totalMessages === b.totalMessages &&
		a.tokens.input === b.tokens.input &&
		a.tokens.output === b.tokens.output &&
		a.tokens.cacheRead === b.tokens.cacheRead &&
		a.tokens.cacheWrite === b.tokens.cacheWrite &&
		a.tokens.total === b.tokens.total &&
		a.contextUsage.tokens === b.contextUsage.tokens &&
		a.contextUsage.contextWindow === b.contextUsage.contextWindow &&
		a.contextUsage.percent === b.contextUsage.percent &&
		!!a.contextUsage.estimated === !!b.contextUsage.estimated &&
		a.contextUsage.softCap === b.contextUsage.softCap &&
		sameTask(a.task, b.task)
	);
}

/** 由 App 在快照更新时喂入；数值没变化不通知订阅者。 */
export function setUsageStats(next: UsageStats | null): void {
	if (sameStats(cached, next)) return;
	cached = next;
	for (const l of listeners) l();
}

/** 仅测试用：回到空值（不通知）。 */
export function resetUsageStats(): void {
	cached = null;
}

function subscribe(onStoreChange: () => void): () => void {
	listeners.add(onStoreChange);
	return () => {
		listeners.delete(onStoreChange);
	};
}

function getSnapshot(): UsageStats | null {
	return cached;
}

export function useUsageStats(): UsageStats | null {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
