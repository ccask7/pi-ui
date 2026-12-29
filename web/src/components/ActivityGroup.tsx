import { asToolCall, asThinking, turnConclusion } from "../activity-turns";
import type { LiveOutput } from "../live-output";
import { memo, useEffect, useRef, useState } from "react";
import { FiCheck, FiChevronDown, FiChevronRight, FiLoader, FiMinus, FiX } from "react-icons/fi";
import type { ToolStatus, UiContentBlock, UiMessage } from "../types";
import { useT } from "../i18n";
import type { UiSlotEntry } from "../ui-slots";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallBlock } from "./ToolCallBlock";

/** Codex 风格的短耗时：汇总行只承担定位，不展示拥挤的长文本。 */
export function formatActivityDuration(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

interface ActivityGroupProps {
	blocks: UiContentBlock[];
	startedAt: number;
	toolResults: ReadonlyMap<string, UiMessage>;
	liveOutputs: ReadonlyMap<string, LiveOutput>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	streaming: boolean;
	/** 整个回合的终止原因（本轮最后一条助手消息）：仅用于收纳栏整体状态，
	 *  单次工具失败只留在展开后的行内红色标识里。 */
	stopReason?: string;
	errorMessage?: string;
	onKillBash?: () => void;
	toolImages?: boolean;
	thinkingWrap?: boolean;
	toolsWrap?: boolean;
	forceOpen?: boolean;
	uiContextToolCall?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}

/** 一次助手回复里的思考与工具调用共用一个大收纳。内部仍使用原组件，
 * 因而工具结果、停止命令、子代理入口和插件右键菜单都保持原行为。 */
export const ActivityGroup = memo(function ActivityGroup({
	blocks,
	startedAt,
	toolResults,
	liveOutputs,
	toolStatuses,
	streaming,
	stopReason,
	errorMessage,
	onKillBash,
	toolImages,
	thinkingWrap,
	toolsWrap,
	forceOpen = false,
	uiContextToolCall,
	onUiAction,
}: ActivityGroupProps) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [, setTick] = useState(0);
	const liveDurationRef = useRef(0);
	const observedStartedAt = useRef<number | null>(null);
	useEffect(() => {
		if (!streaming) return;
		const timer = window.setInterval(() => setTick((n) => n + 1), 1000);
		return () => window.clearInterval(timer);
	}, [streaming]);
	const shown = open || forceOpen;
	let liveSeconds = liveDurationRef.current;
	if (streaming) {
		const now = Date.now();
		observedStartedAt.current ??= now;
		liveSeconds = Math.max(0, (now - (startedAt > 0 ? startedAt : observedStartedAt.current)) / 1000);
		liveDurationRef.current = liveSeconds;
	}
	// 历史消息没有独立的 turn 结束时间：最后一条工具结果是最可靠的结束点；
	// 纯思考的历史没有该时间，回退为 0，而不能拿“现在”算出几天前的假耗时。
	const lastToolResultAt = blocks.reduce((latest, block) => {
		const tool = asToolCall(block);
		return Math.max(latest, tool ? (toolResults.get(tool.id)?.timestamp ?? 0) : 0);
	}, 0);
	const completedSeconds =
		startedAt > 0 && lastToolResultAt > startedAt ? (lastToolResultAt - startedAt) / 1000 : liveDurationRef.current;
	const elapsed = formatActivityDuration(streaming ? liveSeconds : completedSeconds);
	const latest = blocks.at(-1);
	const latestTool = latest ? asToolCall(latest) : null;
	const currentAction = latestTool ? latestTool.name : t("thinkingNow");
	// 收纳栏只反映整轮结局：运行中保持正常状态（工具试错不算异常），
	// 只有整轮明确异常终止才标红，用户主动停止显示中性已停止。
	const conclusion = turnConclusion(stopReason, errorMessage);
	const failed = !streaming && conclusion === "failed";
	const stopped = !streaming && conclusion === "stopped";

	return (
		<div
			className={`activity-group${shown ? " open" : ""}${streaming ? " live" : ""}${failed ? " failed" : ""}${stopped ? " stopped" : ""}`}
		>
			<button
				type="button"
				className="activity-head"
				aria-expanded={shown}
				title={shown ? t("collapseMsg") : t("expandMsg")}
				onClick={() => setOpen((value) => !value)}
			>
				<span className="activity-chevron">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>
				<span className={`activity-state${streaming ? " running" : failed ? " error" : ""}`}>
					{streaming ? <FiLoader /> : failed ? <FiX /> : stopped ? <FiMinus /> : <FiCheck />}
				</span>
				<span className="activity-title">
					{streaming
						? t("activityWorking", { action: currentAction })
						: failed
							? t("activityFailed")
							: stopped
								? t("activityStopped")
								: t("activityWorked", { duration: elapsed })}
				</span>
			</button>
			{shown && (
				<div className="activity-timeline">
					{blocks.map((block, index) => {
						const thinking = asThinking(block);
						if (thinking) {
							return (
								<ThinkingBlock
									key={`thinking-${index}`}
									thinking={thinking.thinking}
									streaming={streaming && index === blocks.length - 1}
									wrap={thinkingWrap}
									forceOpen={forceOpen}
								/>
							);
						}
						const tool = asToolCall(block);
						if (!tool) return null;
						return (
							<ToolCallBlock
								key={tool.id}
								block={tool}
								result={toolResults.get(tool.id)}
								liveOutput={liveOutputs.get(tool.id)}
								streaming={streaming}
								status={toolStatuses.get(tool.id)}
								onKillBash={onKillBash}
								wrap={toolsWrap}
								showImages={toolImages ?? true}
								forceOpen={forceOpen}
								uiContextToolCall={uiContextToolCall}
								onUiAction={onUiAction}
							/>
						);
					})}
				</div>
			)}
		</div>
	);
});
