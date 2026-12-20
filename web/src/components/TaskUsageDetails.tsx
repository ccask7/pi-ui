import { Fragment } from "react";
import type { TaskUsage } from "../types";
import { useT } from "../i18n";
import { formatCost } from "../usage-format";

/**
 * 「本轮用量」详细统计：模型调用/重试、token 流向、思考、额外消耗（审查/压缩/子代理）、
 * 提示词与工具原始输出。原底栏 popover（#task-usage）与输入框用量面板共用同一份内容。
 */
export function TaskUsageDetails({ usage }: { usage: TaskUsage }) {
	const t = useT();
	return (
		<>
			<strong>
				{t("tokenTask")} · ${formatCost(usage.cost)}
			</strong>
			{usage.paused && <p>{t("tokenPaused")}</p>}
			<dl>
				<dt>{t("tokenCalls")}</dt>
				<dd>
					{usage.calls} / {usage.retries}
				</dd>
				<dt>{t("tokenFlow")}</dt>
				<dd>
					{[usage.input, usage.output, usage.cacheRead, usage.cacheWrite].map((n) => n.toLocaleString()).join(" / ")}
				</dd>
				{usage.reasoning ? (
					<>
						<dt>{t("thinking")}</dt>
						<dd>{usage.reasoning.toLocaleString()}</dd>
					</>
				) : null}
				{(
					[
						["review", "settingsReview"],
						["compaction", "role.compaction"],
						["subagent", "subagentBadge"],
					] as const
				).map(([kind, label]) => {
					const extra = usage.extra?.[kind];
					return extra ? (
						<Fragment key={kind}>
							<dt>+ {t(label)}</dt>
							<dd>
								{extra.tokens.toLocaleString()} tokens · ${formatCost(extra.cost)}
							</dd>
						</Fragment>
					) : null;
				})}
				<dt>{t("tokenPrefix")}</dt>
				<dd>
					{usage.promptChars.toLocaleString()} / {usage.schemaChars.toLocaleString()}
				</dd>
				<dt>{t("tokenSaved")}</dt>
				<dd>{usage.savedChars.toLocaleString()}</dd>
			</dl>
			{Object.keys(usage.toolChars).length > 0 && (
				<>
					<strong>{t("tokenOutputs")}</strong>
					<dl>
						{Object.entries(usage.toolChars)
							.sort((a, b) => b[1] - a[1])
							.map(([name, size]) => (
								<Fragment key={name}>
									<dt>{name}</dt>
									<dd>{size.toLocaleString()}</dd>
								</Fragment>
							))}
					</dl>
				</>
			)}
		</>
	);
}
