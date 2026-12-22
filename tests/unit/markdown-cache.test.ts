import { afterEach, describe, expect, it } from "vitest";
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
	it("短文本不切分；长文本按顶层空行切分且不破坏代码围栏", () => {
		expect(splitMarkdownForProgressive("short", 100)).toEqual(["short"]);
		const fence = "```ts\n" + Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n```";
		const text = ["A".repeat(120), "", fence, "", "B".repeat(120), "", "C".repeat(120)].join("\n");
		const chunks = splitMarkdownForProgressive(text, 100);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.join("\n")).toContain(fence);
		expect(chunks.join("\n")).toContain("A".repeat(120));
		expect(chunks.join("\n")).toContain("C".repeat(120));
	});
});
