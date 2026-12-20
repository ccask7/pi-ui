import { useEffect, useRef, useState } from "react";
import { LuChevronRight, LuX } from "react-icons/lu";
import { useT } from "../i18n";
import { cacheMetrics } from "../cache-stats";
import { useClickOutside } from "../use-click-outside";
import { formatCost, formatTokens } from "../usage-format";
import { useUsageStats } from "../usage-stats";
import { useStreamRate } from "../stream-rate";
import { TaskUsageDetails } from "./TaskUsageDetails";

/** 圆环直径 16px、线宽 2px（见 styles.css 的 .usage-ring-*）；半径 6 留出描边。 */
const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** 输入框宽度低于该值时只保留圆环（隐藏百分比，避免挤压其它操作）。 */
const COMPACT_WIDTH = 560;

/**
 * 输入框内的用量指示器（发送按钮左侧）：
 *  - 默认只显示「圆环 + 上下文占用百分比」（无费用/缓存/Token 数量，也无独立速度标签）；
 *  - 悬停显示精简卡片：上下文 / 生成速度 / 累计费用；
 *  - 点击展开约 300px 的详情面板（上下文、会话累计含生成速度、本轮用量入口）；
 *  - 点外部或 Esc 关闭；数据没变时不重渲染（订阅 usage-stats / stream-rate 独立 store）。
 */
export function UsageIndicator() {
	const t = useT();
	const stats = useUsageStats();
	const rate = useStreamRate();
	const [open, setOpen] = useState(false);
	const [showTask, setShowTask] = useState(false);
	const [compact, setCompact] = useState(false);
	const wrapRef = useRef<HTMLDivElement>(null);

	// 输入框变窄时只保留圆环（不挤压模型选择器 / 权限按钮 / 发送按钮）。
	useEffect(() => {
		if (typeof ResizeObserver === "undefined") return;
		const box = wrapRef.current?.closest(".inputbox");
		if (!box) return;
		const ro = new ResizeObserver((entries) => {
			for (const entry of entries) setCompact(entry.contentRect.width < COMPACT_WIDTH);
		});
		ro.observe(box);
		return () => ro.disconnect();
	}, []);

	useClickOutside(wrapRef, () => setOpen(false), { enabled: open });

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				setOpen(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);

	// 每次关闭都收起「本轮用量」，下次打开回到概览。
	useEffect(() => {
		if (!open) setShowTask(false);
	}, [open]);

	const context = stats?.contextUsage;
	const percent = context?.percent ?? null;
	const pctText = percent === null ? "—" : `${percent.toFixed(1)}%`;
	// 0–70% 中性灰 / 70–90% 琥珀 / 90–100% 红色 / 无数据空环
	const tone = percent === null ? "unknown" : percent >= 90 ? "danger" : percent > 70 ? "warn" : "normal";
	const ratio = percent === null ? 0 : Math.max(0, Math.min(100, percent));
	const dashOffset = RING_CIRCUMFERENCE * (1 - ratio / 100);

	const usedTokens = context?.tokens ?? null;
	const contextWindow = context?.contextWindow ?? null;
	const usedText = usedTokens === null ? "—" : `${context?.estimated ? "~" : ""}${formatTokens(usedTokens)}`;
	const windowText = contextWindow ? formatTokens(contextWindow) : "—";
	const exactContext =
		usedTokens !== null && contextWindow
			? `${context?.estimated ? "~" : ""}${usedTokens.toLocaleString()} / ${contextWindow.toLocaleString()}`
			: undefined;
	const approxText = t("usageContextApprox", { used: usedText, total: windowText });
	const rateText = rate > 0 ? `${rate} ${t("tps")}` : "—";
	const costText = `$${formatCost(stats?.cost ?? 0)}`;

	const tokens = stats?.tokens;
	const cache = tokens ? cacheMetrics(tokens) : null;
	const hitRateText = cache && cache.totalInput > 0 ? `${(cache.hitRate * 100).toFixed(1)}%` : "—";
	const task = stats?.task;
	const hasTask = !!task && task.calls > 0;

	const row = (label: string, value: string, titleValue?: string) => (
		<div className="usage-row" key={label}>
			<span className="usage-row-label">{label}</span>
			<span className="usage-row-value" title={titleValue ?? value}>
				{value}
			</span>
		</div>
	);
	const tokenRow = (label: string, n: number) => row(label, formatTokens(n), n.toLocaleString());

	return (
		<div className="usage-wrap" ref={wrapRef}>
			<button
				type="button"
				className={`usage-ring ${tone}${compact ? " compact" : ""}`}
				aria-label={t("contextUsage")}
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
			>
				<svg className="usage-ring-svg" viewBox="0 0 16 16" aria-hidden="true">
					<circle className="usage-ring-track" cx="8" cy="8" r={RING_RADIUS} />
					<circle
						className="usage-ring-fill"
						cx="8"
						cy="8"
						r={RING_RADIUS}
						style={{
							strokeDasharray: RING_CIRCUMFERENCE,
							strokeDashoffset: dashOffset,
						}}
					/>
				</svg>
				<span className="usage-ring-pct">{pctText}</span>
			</button>
			{!open && (
				<div className="usage-hover" role="tooltip">
					<div className="usage-hover-row">
						<span>{t("context")}</span>
						<span title={exactContext}>{percent === null ? t("usageContextUnknown") : approxText}</span>
					</div>
					<div className="usage-hover-row">
						<span>{t("generationSpeed")}</span>
						<span>{rateText}</span>
					</div>
					<div className="usage-hover-row">
						<span>{t("cumulativeCost")}</span>
						<span>{costText}</span>
					</div>
				</div>
			)}
			{open && (
				<div className="usage-panel" role="dialog" aria-label={t("usageStats")}>
					<div className="usage-panel-head">
						<span className="usage-panel-title">{t("usageStats")}</span>
						<button
							type="button"
							className="usage-panel-close"
							title={t("close")}
							aria-label={t("close")}
							onClick={() => setOpen(false)}
						>
							<LuX />
						</button>
					</div>
					<div className="usage-context">
						<div className="usage-context-row">
							<span className="usage-row-label">{t("context")}</span>
							<span className={`usage-context-pct ${tone}`}>{pctText}</span>
						</div>
						<div className="usage-bar" aria-hidden="true">
							<span className={`usage-bar-fill ${tone}`} style={{ width: `${ratio}%` }} />
						</div>
						<div className="usage-context-sub" title={exactContext}>
							{approxText}
						</div>
					</div>
					{stats && tokens && cache ? (
						<div className="usage-section">
							<div className="usage-section-title">{t("sessionTotals")}</div>
							{tokenRow(t("usageInput"), tokens.input)}
							{tokenRow(t("usageOutput"), tokens.output)}
							{tokenRow(t("usageCacheRead"), cache.read)}
							{cache.write > 0 ? tokenRow(t("usageCacheWrite"), cache.write) : null}
							{row(t("usageCacheHitRate"), hitRateText)}
							{row(t("generationSpeed"), rateText)}
							{row(t("cumulativeCost"), costText)}
						</div>
					) : (
						<div className="usage-empty">{t("usageContextUnknown")}</div>
					)}
					{hasTask && task && (
						<>
							<button
								type="button"
								className="usage-more"
								aria-expanded={showTask}
								onClick={() => setShowTask((v) => !v)}
							>
								<span>{t("tokenTask")}</span>
								<LuChevronRight className={showTask ? "expanded" : ""} />
							</button>
							{showTask && (
								<div className="usage-task-detail">
									<TaskUsageDetails usage={task} />
								</div>
							)}
						</>
					)}
				</div>
			)}
		</div>
	);
}
