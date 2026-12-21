// @vitest-environment jsdom
import { Message } from "../../web/src/components/Message.js";
import { FilePreview } from "../../web/src/components/FilePreview.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MarkdownBody } from "../../web/src/components/Markdown.js";
import { registerFilePreviewHost, resetFilePreviewHost } from "../../web/src/file-preview-bridge.js";
import { localFileLink } from "../../web/src/local-file-link.js";

it("opens real Markdown file links through the preview host", () => {
	const open = vi.fn();
	registerFilePreviewHost({ open });
	const node = document.createElement("div"),
		root = createRoot(node);
	try {
		const links = [
			"[说明](file:///D:/my%20dir/说明.md#L17)",
			"[代码](D:\\src\\demo.ts:25:2)",
			"[文件](/D:/my dir/文档.txt)",
			"[项目](./src/test.ts)",
			"@src/App.tsx",
			"[站点](https://example.org/a.txt)",
			"[unsafe](javascript:alert%281%29)",
			"[目录](#header)",
			"[资源](/api/file?path=a.txt)",
		];
		act(() => root.render(createElement(MarkdownBody, { text: links.join("\n\n") })));
		expect(open).not.toHaveBeenCalled();
		for (const button of node.querySelectorAll("button.file-pill")) (button as HTMLButtonElement).click();
		expect(open.mock.calls.map((c) => c[0])).toEqual([
			{ path: "D:/my dir/说明.md", name: "说明.md", line: 17 },
			{ path: "D:/src/demo.ts", name: "demo.ts", line: 25 },
			{ path: "D:/my dir/文档.txt", name: "文档.txt" },
			{ path: "src/test.ts", name: "test.ts" },
			{ path: "src/App.tsx", name: "App.tsx" },
		]);
		expect(node.querySelector("a[target=_blank]")?.getAttribute("href")).toBe("https://example.org/a.txt");
		expect(node.querySelector("a[href='#header']")).toBeTruthy();
		expect(node.querySelector("a[href^='javascript:']")).toBeNull();
	} finally {
		act(() => root.unmount());
		resetFilePreviewHost();
	}
});
it("rejects network shares, invalid encoding and other protocols", () => {
	for (const href of [
		"file://remote/foo.txt",
		"//server/test.ts",
		"file:////server/file.txt",
		"pi-file://%2F%2Fhost%2Fx.txt",
		"../x.txt",
		"D:/a%00b.txt",
		"data:text/plain,a.ts",
		"%zz.ts",
	])
		expect(localFileLink(href)).toBeNull();
	expect(localFileLink("file:///tmp/a%23b.ts#L12-L19")).toEqual({ path: "/tmp/a#b.ts", name: "a#b.ts", line: 12 });
});

it("opens an attached reference and selects the source line after loading", () => {
	const open = vi.fn();
	registerFilePreviewHost({ open });
	const node = document.createElement("div"),
		root = createRoot(node);
	const path = "src/说明 #1.md";
	const name = "说明 #1.md";
	try {
		const msg = {
			id: "file1",
			role: "custom",
			customType: "file",
			content: [],
			timestamp: 1,
			details: { mode: "reference", path, name },
		};
		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(Message, {
						message: msg,
						toolResults: new Map(),
						liveOutputs: new Map(),
						toolStatuses: new Map(),
						isConversationStreaming: false,
						isMessageStreaming: false,
						isLast: false,
					} as unknown as Parameters<typeof Message>[0]),
				),
			),
		);
		node.querySelector<HTMLElement>(".attachcard-path")!.click();
		expect(open).toHaveBeenCalledWith(expect.objectContaining({ path, name }));
		const props = { file: { path, name, line: 2 }, onAddLines: vi.fn(), onAttach: vi.fn(), onClose: vi.fn() };
		const render = (content: Parameters<typeof FilePreview>[0]["content"]) =>
			act(() => root.render(createElement(LanguageProvider, null, createElement(FilePreview, { ...props, content }))));
		render(null);
		render({ path, text: "one\ntwo\nthree", lines: 3, size: 13 } as Parameters<typeof FilePreview>[0]["content"]);
		expect(node.querySelector(".fp-line.sel")?.textContent).toContain("two");
	} finally {
		act(() => root.unmount());
		resetFilePreviewHost();
	}
});
