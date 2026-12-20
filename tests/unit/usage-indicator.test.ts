// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { UsageIndicator } from "../../web/src/components/UsageIndicator.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { resetUsageStats, setUsageStats, type UsageStats } from "../../web/src/usage-stats.js";
import { resetStreamRate, updateStreamRate } from "../../web/src/stream-rate.js";

let root: Root | null = null;

/** 内存 localStorage：语言固定为中文。 */
function stubZhStorage() {
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
	} as unknown as Storage);
	localStorage.setItem("ccui:lang", "zh");
}

function makeStats(overrides: Partial<UsageStats> = {}): UsageStats {
	return {
		totalMessages: 4,
		tokens: { input: 20000, output: 13000, cacheRead: 456000, cacheWrite: 0, total: 489000 },
		cost: 0.0245,
		contextUsage: { tokens: 36000, contextWindow: 1000000, percent: 3.6, estimated: false },
		...overrides,
	} as UsageStats;
}

function mount(initial: UsageStats | null = null) {
	stubZhStorage();
	resetUsageStats();
	if (initial) setUsageStats(initial);
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, createElement(UsageIndicator)));
	});
	return { container };
}

afterEach(() => {
	vi.unstubAllGlobals();
	resetUsageStats();
	resetStreamRate();
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

describe("UsageIndicator 输入框用量环", () => {
	it("无数据时显示灰色空环与 —", () => {
		const { container } = mount(null);
		const ring = container.querySelector<HTMLButtonElement>(".usage-ring")!;
		expect(ring.classList.contains("unknown")).toBe(true);
		expect(container.querySelector(".usage-ring-pct")?.textContent).toBe("—");
		expect(container.querySelector(".usage-hover")?.textContent).toContain("上下文用量暂无数据");
		expect(container.querySelector(".usage-panel")).toBeNull();
	});

	it("按上下文占用率切换颜色：中性灰 / 琥珀 / 红色", () => {
		const { container } = mount(makeStats());
		expect(container.querySelector(".usage-ring-pct")?.textContent).toBe("3.6%");
		expect(container.querySelector(".usage-ring")?.classList.contains("normal")).toBe(true);
		// 悬停精简卡片：上下文 / 生成速度 / 累计费用
		const hover = container.querySelector(".usage-hover")!;
		expect(hover.textContent).toContain("约 36k / 1.0M");
		expect(hover.textContent).toContain("生成速度");
		expect(hover.textContent).toContain("$0.0245");

		act(() =>
			setUsageStats(
				makeStats({
					contextUsage: { tokens: 862000, contextWindow: 1000000, percent: 86.2, estimated: false },
				}),
			),
		);
		expect(container.querySelector(".usage-ring-pct")?.textContent).toBe("86.2%");
		expect(container.querySelector(".usage-ring")?.classList.contains("warn")).toBe(true);

		act(() =>
			setUsageStats(
				makeStats({
					contextUsage: { tokens: 950000, contextWindow: 1000000, percent: 95, estimated: false },
				}),
			),
		);
		expect(container.querySelector(".usage-ring")?.classList.contains("danger")).toBe(true);
	});

	it("点击展开详情面板：上下文、会话累计，缓存写入为零时隐藏该行", () => {
		const { container } = mount(makeStats());
		act(() => container.querySelector<HTMLButtonElement>(".usage-ring")!.click());
		const panel = container.querySelector(".usage-panel")!;
		expect(panel).toBeTruthy();
		expect(panel.textContent).toContain("用量统计");
		expect(panel.textContent).toContain("3.6%");
		expect(panel.textContent).toContain("约 36k / 1.0M");
		expect(panel.textContent).toContain("会话累计");
		const labels = Array.from(panel.querySelectorAll(".usage-section .usage-row-label")).map((el) => el.textContent);
		expect(labels).toEqual(["输入", "输出", "缓存读取", "缓存命中率", "生成速度", "累计成本"]);
		expect(panel.textContent).toContain("95.8%");
		expect(panel.textContent).toContain("$0.0245");
		// 精确值保留在 title 里
		expect(panel.querySelector(".usage-context-sub")?.getAttribute("title")).toBe("36,000 / 1,000,000");

		act(() =>
			setUsageStats(
				makeStats({
					tokens: { input: 20000, output: 13000, cacheRead: 456000, cacheWrite: 2000, total: 491000 },
				}),
			),
		);
		const labelsWithWrite = Array.from(panel.querySelectorAll(".usage-section .usage-row-label")).map(
			(el) => el.textContent,
		);
		expect(labelsWithWrite).toContain("缓存写入");
	});

	it("点击「本轮用量」展开详细统计", () => {
		const { container } = mount(
			makeStats({
				task: {
					calls: 2,
					retries: 1,
					input: 32,
					output: 10,
					cacheRead: 90,
					cacheWrite: 0,
					cost: 0.001,
					promptChars: 50,
					schemaChars: 80,
					savedChars: 45,
					toolChars: { bash: 34, read: 12 },
					paused: false,
				},
			}),
		);
		act(() => container.querySelector<HTMLButtonElement>(".usage-ring")!.click());
		expect(container.querySelector(".usage-task-detail")).toBeNull();
		act(() => container.querySelector<HTMLButtonElement>(".usage-more")!.click());
		const detail = container.querySelector(".usage-task-detail")!;
		expect(detail.textContent).toContain("2 / 1");
		expect(detail.textContent).toContain("32 / 10 / 90 / 0");
		expect(detail.textContent).toContain("bash");
		expect(detail.textContent).toContain("34");
	});

	it("Esc、点击外部与关闭按钮都会收起面板", () => {
		const { container } = mount(makeStats());
		const ring = container.querySelector<HTMLButtonElement>(".usage-ring")!;

		act(() => ring.click());
		expect(container.querySelector(".usage-panel")).toBeTruthy();
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		});
		expect(container.querySelector(".usage-panel")).toBeNull();

		act(() => ring.click());
		expect(container.querySelector(".usage-panel")).toBeTruthy();
		act(() => {
			document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		});
		expect(container.querySelector(".usage-panel")).toBeNull();

		act(() => ring.click());
		act(() => container.querySelector<HTMLButtonElement>(".usage-panel-close")!.click());
		expect(container.querySelector(".usage-panel")).toBeNull();
	});

	it("悬停卡片与详情面板显示实时生成速度；打开面板时不再显示悬停卡片", () => {
		const { container } = mount(makeStats());
		expect(container.querySelector(".usage-hover")?.textContent).toContain("生成速度");
		expect(container.querySelector(".usage-hover")?.textContent).toContain("—");
		act(() => {
			updateStreamRate(true, 0, 1000);
			updateStreamRate(true, 52, 2000);
		});
		expect(container.querySelector(".usage-hover")?.textContent).toContain("52 t/s");
		act(() => container.querySelector<HTMLButtonElement>(".usage-ring")!.click());
		expect(container.querySelector(".usage-hover")).toBeNull();
		expect(container.querySelector(".usage-panel")?.textContent).toContain("52 t/s");
		act(() => updateStreamRate(false, 0, 2100));
		expect(container.querySelector(".usage-panel")?.textContent).toContain("—");
	});
});
