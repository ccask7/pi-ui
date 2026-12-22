import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import { localFileLink, quoteWindowsLinks } from "../local-file-link";
import type { PluggableList } from "unified";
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
		const hit = getMarkdownCache(key);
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
		// React element trees are much larger than source text; conservative estimate.
		setMarkdownCache(key, tree, text.length * 4 + 2048);
	}
	return tree;
}

/**
 * 超长历史正文按顶层空行/围栏边界切成若干块，配合渐进渲染把单次长解析摊开。
 * 围栏代码块内部不会切分，避免破坏代码高亮。
 */
export function splitMarkdownForProgressive(text: string, targetChars = 6000): string[] {
	if (text.length <= targetChars * 1.5) return [text];
	const lines = text.split("\n");
	const chunks: string[] = [];
	let current: string[] = [];
	let currentLen = 0;
	let inFence = false;
	let fenceMarker = "";
	const flush = () => {
		if (current.length === 0) return;
		chunks.push(current.join("\n"));
		current = [];
		currentLen = 0;
	};
	for (const line of lines) {
		const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1][0];
			if (!inFence) {
				inFence = true;
				fenceMarker = marker;
			} else if (line.trim().startsWith(fenceMarker.repeat(3))) {
				inFence = false;
			}
		}
		const wouldSplit = !inFence && currentLen >= targetChars && line.trim() === "" && current.length > 0;
		if (wouldSplit) {
			flush();
			continue;
		}
		current.push(line);
		currentLen += line.length + 1;
	}
	flush();
	return chunks.length > 0 ? chunks : [text];
}
