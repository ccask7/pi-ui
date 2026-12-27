/**
 * 输入框拖拽调高时的布局约束。
 *
 * 输入框在 `.conversation-content` 中位于消息区下方，消息区是唯一可压缩的
 * `flex: 1` 子项。若只按固定上限（720px）拉高输入框，在普通视口下消息区会被
 * 压到 0 高，用户看不到任何对话内容。这里按容器高度计算文本框实际可用上限，
 * 始终给消息区（或其他主内容区）保留最小可视高度。
 */

/** 输入框拉到最高时，主内容区（消息列表/新任务空白/启动占位）至少保留的高度。 */
export const COMPOSER_MIN_CONTENT_H = 160;
export const COMPOSER_MIN_TEXTAREA_H = 40;
export const COMPOSER_HARD_MAX_H = 720;

export interface ComposerTextareaCapInput {
	/** `.conversation-content` 的可见高度（clientHeight）。 */
	containerH: number;
	/** 除输入框和主内容区以外，其他固定兄弟元素占用的高度（含上下 margin）。 */
	fixedSiblingsH: number;
	/** 当前 `.inputbar` 总高度。 */
	boxH: number;
	/** 当前 textarea 高度（用于扣掉输入框内工具栏/附件/内边距等固定高度）。 */
	textareaH: number;
	hardMaxH?: number;
	minTextareaH?: number;
	reservedContentH?: number;
}

/**
 * 返回 textarea 允许的最大高度；容器不可见（高度 <= 0）时返回 null，由调用方
 * 回退固定上限。结果永不低于 minTextareaH，也不超过 hardMaxH。
 */
export function composerTextareaCap(input: ComposerTextareaCapInput): number | null {
	if (!Number.isFinite(input.containerH) || input.containerH <= 0) return null;
	const hardMaxH = input.hardMaxH ?? COMPOSER_HARD_MAX_H;
	const minTextareaH = input.minTextareaH ?? COMPOSER_MIN_TEXTAREA_H;
	const reservedContentH = input.reservedContentH ?? COMPOSER_MIN_CONTENT_H;
	const nonTextareaH = Math.max(0, input.boxH - input.textareaH);
	const maxBoxH = input.containerH - Math.max(0, input.fixedSiblingsH) - reservedContentH;
	const cap = Math.floor(maxBoxH - nonTextareaH);
	return Math.max(minTextareaH, Math.min(hardMaxH, cap));
}
