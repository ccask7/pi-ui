/**
 * 会话标题生成与手动命名保护（纯逻辑，便于单测）。
 *
 * 规则（本次迭代）：
 *  - 默认 titleSource = "first"：只用本地首条消息生成标题，AI 重命名标记不生效；
 *  - titleSource = "ai"：仅首次回复（助手消息数 ≤ 1）允许 AI 自动命名一次；
 *  - 用户手动命名过（meta source = user）、AI 已命名过（meta source = ai）、
 *    或会话已有自定义名称（历史会话/其他客户端命名，无 meta）一律不覆盖；
 *  - meta 以 custom entry 写入 transcript，重启 / 重新加载 / 恢复历史会话后仍有效。
 */

export const TITLE_SOURCE_CUSTOM_TYPE = "ccui:title-source";

export interface TitleSourceMeta {
	source: "user" | "ai";
	title: string;
	at: number;
}

export type TitleMetaMgr =
	| {
			getBranch?: () => unknown[];
			appendCustomEntry?: (type: string, data: unknown) => unknown;
			getSessionName?: () => string | undefined;
	  }
	| null
	| undefined;

/** 读取会话的命名来源标记（latest wins）。 */
export function readTitleSourceMeta(mgr: TitleMetaMgr): TitleSourceMeta | undefined {
	try {
		const branch = mgr?.getBranch?.() ?? [];
		let latest: TitleSourceMeta | undefined;
		for (const entry of branch as Array<{ type?: string; customType?: string; data?: unknown }>) {
			if (entry.type !== "custom" || entry.customType !== TITLE_SOURCE_CUSTOM_TYPE) continue;
			const meta = entry.data as TitleSourceMeta | undefined;
			if (!meta || (meta.source !== "user" && meta.source !== "ai")) continue;
			if (!latest || (meta.at ?? 0) >= (latest.at ?? 0)) latest = meta;
		}
		return latest;
	} catch {
		return undefined;
	}
}

/** 记录命名来源：user = 手动命名（禁止 AI 覆盖）；ai = 首次回复自动命名（每会话仅一次）。 */
export function writeTitleSourceMeta(mgr: TitleMetaMgr, source: "user" | "ai", title: string): void {
	try {
		mgr?.appendCustomEntry?.(TITLE_SOURCE_CUSTOM_TYPE, {
			source,
			title,
			at: Date.now(),
		} satisfies TitleSourceMeta);
	} catch {
		// best-effort：写入失败不阻断重命名本身
	}
}

/** 服务端判定：AI 是否允许自动重命名当前会话。 */
export function canAiAutoRename(input: {
	titleSource?: "first" | "ai";
	assistantCount: number;
	meta?: TitleSourceMeta;
	existingName?: string;
}): boolean {
	if ((input.titleSource ?? "first") !== "ai") return false;
	if (input.assistantCount > 1) return false;
	if (input.meta) return false;
	if ((input.existingName ?? "").trim()) return false;
	return true;
}
