/**
 * 会话标题本地清洗：只影响左栏展示，不改写原始消息 / 会话文件，也不额外调用 AI。
 *
 * 手动命名的会话（SessionSummary.name 非空）不走这里，保持原文。
 * 自动标题取首条用户消息，常见毛病：客套/请求前缀（"请帮我…"）、口语填充
 * （"一下""这个""的"）、口语尾句（"…是否存在""…点击并…"）和换行空白。
 * 规则是纯字符串处理，零成本（额外 Token 消耗为 0）。
 */

/** 开头的客套 / 请求前缀（可连续命中，如"请帮我看看"→"看看"）。 */
const PREFIX_RE =
	/^(?:(?:请|麻烦)?(?:你)?(?:帮我|帮忙)|请|麻烦|能否|能不能|可以帮我|可以|我想|我要|我需要|你好)[\s,,:：、]*/u;

/** "bug：…" / "问题：…" 这类前缀当作修复需求处理。 */
const BUG_PREFIX_RE = /^(?:bug|问题|错误|缺陷)\s*[:：\-—]\s*/iu;

/** 第一个分句边界（含中英文标点与省略号）。 */
const CLAUSE_BOUNDARY_RE = /[，,。；;！!？?]|\.{3,}|…/u;

/** 句尾的口语疑问尾巴：如"检查这个项目的代码是否存在"。 */
const QUESTION_TAIL_RE = /(?:是否|有没有|能否|能不能|怎么|如何|为什么|哪些|什么)[\u4e00-\u9fa5A-Za-z]*$/u;

/** 口语填充词。 */
const FILLER_RE = /(?:一下|这个|那个|这些|那些|一些|发送的|相关的|里面的)/gu;

/** 清理多余的"的"。 */
const DE_RE = /的/gu;

/** 去掉首尾引号 / 空白 / 标点。 */
const TRIM_EDGE_RE = /^[\s"'""''`~、,，:：]+|[\s"'""''`~、,，:：;；.。]+$/gu;

export function cleanSessionTitle(raw: string): string {
	const trimmed = (raw ?? "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!trimmed) return "";

	let title = trimmed.replace(BUG_PREFIX_RE, "修复");
	while (PREFIX_RE.test(title)) title = title.replace(PREFIX_RE, "");

	const boundary = title.search(CLAUSE_BOUNDARY_RE);
	if (boundary > 0) title = title.slice(0, boundary);

	title = title.replace(QUESTION_TAIL_RE, "");
	title = title.replace(FILLER_RE, "");
	title = title.replace(DE_RE, "");
	// 填充词删掉后可能留下中文之间的空格（原来的换行）：去掉。
	title = title.replace(/\s+(?=[\u4e00-\u9fff])|(?<=[\u4e00-\u9fff])\s+/gu, "");
	title = title.replace(/\s+/g, " ").replace(TRIM_EDGE_RE, "");

	return title.length > 0 ? title : trimmed;
}
