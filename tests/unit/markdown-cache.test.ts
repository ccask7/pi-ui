import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import {
	clearMarkdownCache,
	configureMarkdownCache,
	getMarkdownCache,
	getMarkdownCacheStats,
	setMarkdownCache,
} from "../../web/src/markdown/markdown-cache.js";
import { renderMarkdownTree, splitMarkdownForProgressive } from "../../web/src/markdown/markdown-processor.js";

afterEach(() => {
	clearMarkdownCache();
	configureMarkdownCache({ maxEntries: 200, maxBytes: 32 * 1024 * 1024 });
});

describe("markdown cache LRU", () => {
	it("复用同内容/同配置解析结果，不同 rawHtml/hardBreaks/内容不混用", () => {
		const text = "# Title\n\n**bold** and `code`";
		const first = renderMarkdownTree(text);
		const second = renderMarkdownTree(text);
		expect(second).toBe(first);
		expect(getMarkdownCacheStats().hits).toBe(1);
		expect(getMarkdownCacheStats().misses).toBe(1);

		const rawHtml = renderMarkdownTree(text, { rawHtml: true });
		expect(rawHtml).not.toBe(first);
		const breaks = renderMarkdownTree(text, { hardBreaks: true });
		expect(breaks).not.toBe(first);
		const changed = renderMarkdownTree(`${text}!`);
		expect(changed).not.toBe(first);
		expect(getMarkdownCacheStats().misses).toBe(4);
	});

	it("哈希冲突的不同原文不会串内容（Ab / BA）", () => {
		const render = (text: string) => renderToStaticMarkup(renderMarkdownTree(text) as ReactElement);
		const ab = render("Ab");
		const ba = render("BA");
		expect(ab).toContain("Ab");
		expect(ab).not.toContain("BA");
		expect(ba).toContain("BA");
		expect(ba).not.toContain("Ab");
		expect(render("Ab")).toContain("Ab");
		expect(getMarkdownCacheStats().misses).toBeGreaterThanOrEqual(2);
	});

	it("缓存条目保存完整原文并纳入容量估算", () => {
		const text = "source-text-".repeat(100);
		renderMarkdownTree(text);
		expect(getMarkdownCacheStats().estimatedBytes).toBeGreaterThanOrEqual(text.length * 5);
		configureMarkdownCache({ maxEntries: 10, maxBytes: 1024 * 1024 });
		setMarkdownCache("k", 1, 12288, "first");
		expect(getMarkdownCache("k", "first").hit).toBe(true);
		expect(getMarkdownCache("k", "second").hit).toBe(false);
	});

	it("cache=false 的流式内容不进入长期缓存", () => {
		const text = "streaming partial";
		renderMarkdownTree(text, { cache: false });
		renderMarkdownTree(text, { cache: false });
		expect(getMarkdownCacheStats().entries).toBe(0);
	});

	it("超过条数/估算字节上限时淘汰最旧条目", () => {
		configureMarkdownCache({ maxEntries: 2, maxBytes: 1024 });
		setMarkdownCache("a", 1, 100);
		setMarkdownCache("b", 2, 100);
		expect(getMarkdownCache("a").hit).toBe(true); // refresh a
		setMarkdownCache("c", 3, 100);
		expect(getMarkdownCache("b").hit).toBe(false);
		expect(getMarkdownCache("a").hit).toBe(true);
		expect(getMarkdownCache("c").hit).toBe(true);
		expect(getMarkdownCacheStats().evictions).toBe(1);

		configureMarkdownCache({ maxEntries: 10, maxBytes: 250 });
		setMarkdownCache("d", 4, 200);
		expect(getMarkdownCacheStats().estimatedBytes).toBeLessThanOrEqual(250);
	});
});

describe("splitMarkdownForProgressive", () => {
	it("短文本不切分；长文本按顶层块切分且不破坏代码围栏/列表/表格", () => {
		expect(splitMarkdownForProgressive("short", 100)).toEqual(["short"]);
		const fence = "```ts\n" + Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n```";
		const list = "1. one\n\n2. two\n\n3. three";
		const table = "| A | B |\n| --- | --- |\n| 1 | 2 |";
		const text = ["A".repeat(120), "", fence, "", list, "", table, "", "C".repeat(120)].join("\n");
		const chunks = splitMarkdownForProgressive(text, 100);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.join("")).toBe(text);
		expect(chunks.some((chunk) => chunk.includes(fence))).toBe(true);
		expect(chunks.some((chunk) => chunk.includes(list))).toBe(true);
		expect(chunks.some((chunk) => chunk.includes(table))).toBe(true);
	});

	it("包含文档级引用链接/脚注定义时回退完整解析，不拆块", () => {
		const ref = [
			"A".repeat(200),
			"",
			"[test][link] and more prose " + "B".repeat(200),
			"",
			"[link]: https://example.com",
		].join("\n");
		expect(splitMarkdownForProgressive(ref, 100)).toEqual([ref]);
		const footnote = ["C".repeat(200), "", "text[^1]", "", "[^1]: footnote body"].join("\n");
		expect(splitMarkdownForProgressive(footnote, 100)).toEqual([footnote]);
	});

	it("分块结果复用有界缓存并计入原文容量，重复挂载不再重跑 AST 分块", () => {
		const text = Array.from(
			{ length: 8 },
			(_, i) => `## Cache ${i}\n\nParagraph ${i} with **bold** and \`code\`.`,
		).join("\n\n");
		const first = splitMarkdownForProgressive(text, 120);
		expect(first.length).toBeGreaterThan(1);
		const hitsBefore = getMarkdownCacheStats().hits;
		const second = splitMarkdownForProgressive(text, 120);
		expect(second).toBe(first);
		expect(getMarkdownCacheStats().hits).toBe(hitsBefore + 1);
		expect(getMarkdownCacheStats().estimatedBytes).toBeGreaterThanOrEqual(text.length * 4);
	});

	it("安全分块的最终渲染结果与完整解析一致", () => {
		const text = Array.from(
			{ length: 8 },
			(_, i) => `## Section ${i}\n\nParagraph ${i} with **bold** and \`code\` and $$x_${i}=1$$.`,
		).join("\n\n");
		const chunks = splitMarkdownForProgressive(text, 120);
		expect(chunks.length).toBeGreaterThan(1);
		const full = renderToStaticMarkup(renderMarkdownTree(text, { cache: false }) as ReactElement);
		const normalize = (html: string) => html.replace(/>\s+</g, "><");
		const piecewise = chunks
			.map((chunk) => renderToStaticMarkup(renderMarkdownTree(chunk, { cache: false }) as ReactElement))
			.join("");
		expect(normalize(piecewise)).toBe(normalize(full));
	});
});
