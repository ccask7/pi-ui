import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import { localFileLink, quoteWindowsLinks } from "../local-file-link";
import { unified, type PluggableList } from "unified";
import { getMarkdownCache, setMarkdownCache } from "./markdown-cache";

/** Bump when remark/rehype plugins or post-processing changes cached output shape. */
export const MARKDOWN_PIPELINE_VERSION = "md-v2";
/** Bump when rehype-highlight configuration changes. */
export const HIGHLIGHT_CONFIG_VERSION = "hljs-detect-ignoreMissing-v1";

export const remarkPlugins: PluggableList = [remarkGfm, remarkMath];
export const remarkPluginsHardBreaks: PluggableList = [remarkGfm, remarkBreaks, remarkMath];
export const rehypePlugins: PluggableList = [
	// KaTeX 在 highlight 之前：两者目标节点不相交（.math vs pre code），
	// 公式解析失败时只显示红色源码（throwOnError: false），不打断整条消息。
	[rehypeKatex, { strict: false, throwOnError: false }],
	[rehypeHighlight, { detect: true, ignoreMissing: true }],
];

type MarkdownOptions = NonNullable<Parameters<typeof ReactMarkdown>[0]>;

export interface RenderMarkdownOptions {
	rawHtml?: boolean;
	hardBreaks?: boolean;
	/** false for streaming/variable content — it must not enter the long-lived cache. */
	cache?: boolean;
	components?: MarkdownOptions["components"];
	urlTransform?: MarkdownOptions["urlTransform"];
}

/**
 * 把正文中的 @file.ext 提及安全转换为 pi-file:// 链接，供 MdLink 渲染为小药丸微标。
 * - 仅在非代码段生效（严格跳过 ``` 代码围栏与 ` 行内代码）；
 * - 排除邮箱 a@b.com 与推特类无扩展名用户名 @alice；
 * - 支持工作区相对路径，如 @src/App.tsx、@package.json。
 */
export function linkifyFileMentions(text: string): string {
	if (!text || (!text.includes("@") && !text.includes("]("))) return text;
	const segments = text.split(new RegExp("(```[\\s\\S]*?```|`[^`\\r\\n]+`)", "g"));
	const fileRegex = /(^|[\s(（“"'[])@((?:[\w.-]+\/)*[\w.-]+\.(?:[a-zA-Z0-9]{1,10}))(?=[)\s\],.;:!?，。！？’”"']|$)/g;
	for (let i = 0; i < segments.length; i += 2) {
		if (segments[i]) {
			segments[i] = quoteWindowsLinks(segments[i]).replace(fileRegex, (match, prefix, path) => {
				return prefix + "[" + "@" + path + "](pi-file://" + encodeURIComponent(path) + ")";
			});
		}
	}
	return segments.join("");
}

function hashText(text: string): string {
	let h = 5381;
	for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
	return `${(h >>> 0).toString(36)}-${text.length.toString(36)}`;
}

const objectIds = new WeakMap<object, number>();
let objectSeq = 0;
function identityOf(value: object | undefined): string {
	if (!value) return "none";
	let id = objectIds.get(value);
	if (id === undefined) {
		id = ++objectSeq;
		objectIds.set(value, id);
	}
	return String(id);
}

export function markdownCacheKey(
	text: string,
	options: Pick<RenderMarkdownOptions, "rawHtml" | "hardBreaks" | "components" | "urlTransform">,
): string {
	return [
		MARKDOWN_PIPELINE_VERSION,
		HIGHLIGHT_CONFIG_VERSION,
		hashText(text),
		options.rawHtml ? "html1" : "html0",
		options.hardBreaks ? "br1" : "br0",
		identityOf(options.components as object | undefined),
		identityOf(options.urlTransform as object | undefined),
	].join("|");
}

/**
 * 同步 Markdown 解析 + 生成 React 元素树。使用容量受限 LRU 复用跨会话结果：
 * 缓存的是无状态 React 元素描述（子组件挂载时各自建实例），不是绑定旧会话的组件实例。
 */
export function renderMarkdownTree(text: string, options: RenderMarkdownOptions = {}) {
	const { rawHtml = false, hardBreaks = false, cache = true } = options;
	const key = cache ? markdownCacheKey(text, options) : "";
	if (cache) {
		const hit = getMarkdownCache(key, text);
		if (hit.hit) return hit.value as ReturnType<typeof ReactMarkdown>;
	}
	const processedText = linkifyFileMentions(text);
	const rh: PluggableList = rawHtml ? [rehypeRaw, ...rehypePlugins] : rehypePlugins;
	const urlTransform =
		options.urlTransform ??
		((url, keyName, node) =>
			keyName === "href" && node?.tagName === "a" && localFileLink(url) ? url : defaultUrlTransform(url));
	const tree = ReactMarkdown({
		remarkPlugins: hardBreaks ? remarkPluginsHardBreaks : remarkPlugins,
		rehypePlugins: rh,
		urlTransform,
		components: options.components,
		children: processedText,
	});
	if (cache) {
		// React element trees + retained original text; conservative estimate.
		setMarkdownCache(key, tree, text.length * 5 + 2048, text);
	}
	return tree;
}

interface MarkdownAstNode {
	type?: unknown;
	children?: unknown;
	position?: {
		start?: { offset?: number };
		end?: { offset?: number };
	};
}

const progressiveParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
/** 文档级语义节点：跨块引用/脚注/定义一旦出现，无法保证独立分块等价，整体回退。 */
const DOCUMENT_SCOPED_NODE_TYPES = new Set([
	"definition",
	"footnoteDefinition",
	"footnoteReference",
	"linkReference",
	"imageReference",
]);

function hasDocumentScopedNode(root: unknown): boolean {
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const node = stack.pop() as MarkdownAstNode | null | undefined;
		if (!node || typeof node !== "object") continue;
		if (typeof node.type === "string" && DOCUMENT_SCOPED_NODE_TYPES.has(node.type)) return true;
		if (Array.isArray(node.children)) {
			for (const child of node.children) stack.push(child);
		}
	}
	return false;
}

export const MARKDOWN_SPLIT_CACHE_VERSION = "split-v1";

/**
 * 超长历史正文按 Markdown 顶层 AST 节点边界切成若干块，配合渐进渲染把单次长解析摊开。
 * 边界只落在完整顶层块之间（不会切开列表/表格/围栏/引用/公式块）。文档包含引用链接、
 * 脚注或链接定义等文档级语法时无法安全独立分块，直接回退为完整解析。
 * 分块结果复用有界 LRU 缓存（以完整原文校验命中），跨会话重新挂载不再重复跑 AST 解析。
 */
export function splitMarkdownForProgressive(text: string, targetChars = 6000): string[] {
	if (text.length <= targetChars * 1.5) return [text];
	const cacheKey = `${MARKDOWN_SPLIT_CACHE_VERSION}|${targetChars}|${hashText(text)}`;
	const cached = getMarkdownCache(cacheKey, text);
	if (cached.hit) return cached.value as string[];
	const store = (chunks: string[]) => {
		// 保存的完整原文 + 分块数组里的字符串副本 + 结构开销，一并计入估算容量。
		setMarkdownCache(cacheKey, chunks, text.length * 4 + 1024, text);
		return chunks;
	};
	let root: unknown;
	try {
		root = progressiveParser.parse(text);
	} catch {
		return store([text]);
	}
	const children = (root as { children?: unknown } | null)?.children;
	if (!Array.isArray(children) || children.length <= 1) return store([text]);
	if (hasDocumentScopedNode(root)) return store([text]);
	const chunks: string[] = [];
	let chunkStart = 0;
	for (let i = 0; i < children.length; i++) {
		const node = children[i] as MarkdownAstNode;
		const end = node?.position?.end?.offset;
		const start = node?.position?.start?.offset;
		if (typeof start !== "number" || typeof end !== "number" || end <= start) return store([text]);
		const isLast = i === children.length - 1;
		const span = end - chunkStart;
		if (!isLast && span >= targetChars) {
			chunks.push(text.slice(chunkStart, end));
			chunkStart = end;
		}
	}
	if (chunkStart < text.length) chunks.push(text.slice(chunkStart));
	if (chunks.length <= 1 || chunks.join("") !== text) return store([text]);
	return store(chunks);
}
