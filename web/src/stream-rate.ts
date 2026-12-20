/// <reference lib="dom" />
/**
 * 实时生成速度（tokens/sec）的独立小 store：App 按快照喂入，输入框速度标签与
 * 传统底栏各自订阅。放模块级（同 usage-stats.ts）避免流式增量穿过 ChatInput / FooterBar
 * 的 props 引发整块重渲染。
 */

import { useSyncExternalStore } from "react";
import { streamRate, trimRateSamples, type RateSample } from "./cache-stats";

const SAMPLE_INTERVAL_MS = 250;

let samples: RateSample[] = [];
let cached = 0;
const listeners = new Set<() => void>();

function publish(next: number): void {
	if (next === cached) return;
	cached = next;
	for (const l of listeners) l();
}

/** 喂入当前流式状态与在途消息的估算输出 token 数（节流采样；停止时清零）。 */
export function updateStreamRate(streaming: boolean, estTokens: number, now = Date.now()): void {
	if (!streaming) {
		samples = [];
		publish(0);
		return;
	}
	const last = samples[samples.length - 1];
	if (last && now - last.t < SAMPLE_INTERVAL_MS) return;
	samples = trimRateSamples([...samples, { t: now, out: estTokens }], now);
	publish(Math.round(streamRate(samples)));
}

/** 仅测试用：回到空值（不通知）。 */
export function resetStreamRate(): void {
	samples = [];
	cached = 0;
}

function subscribe(onStoreChange: () => void): () => void {
	listeners.add(onStoreChange);
	return () => {
		listeners.delete(onStoreChange);
	};
}

function getSnapshot(): number {
	return cached;
}

/** 非 React 读取当前值（测试用）。 */
export function getStreamRate(): number {
	return cached;
}

/** 当前生成速度（已取整；未生成或样本不足时为 0）。 */
export function useStreamRate(): number {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
