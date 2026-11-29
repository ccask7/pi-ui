// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { isNestedWheelScroll } from "../../web/src/components/scroll-classify.js";

function scrollable(element: HTMLElement, scrollTop: number): void {
	element.style.overflowY = "auto";
	Object.defineProperties(element, {
		scrollHeight: { configurable: true, value: 500 },
		clientHeight: { configurable: true, value: 100 },
		scrollTop: { configurable: true, value: scrollTop, writable: true },
	});
}

describe("isNestedWheelScroll", () => {
	it("内部滚动区域仍可向上滚动时，不让主会话退出贴底", () => {
		const root = document.createElement("div");
		const tool = document.createElement("div");
		const content = document.createElement("pre");
		root.append(tool);
		tool.append(content);
		scrollable(tool, 40);
		expect(isNestedWheelScroll(content, root)).toBe(true);
	});

	it("内部区域已到顶部时，向上滚轮交还主会话", () => {
		const root = document.createElement("div");
		const tool = document.createElement("div");
		root.append(tool);
		scrollable(tool, 0);
		expect(isNestedWheelScroll(tool, root)).toBe(false);
	});

	it("普通消息文本和不可滚动容器不拦截主会话滚轮", () => {
		const root = document.createElement("div");
		const text = document.createElement("p");
		root.append(text);
		expect(isNestedWheelScroll(text, root)).toBe(false);
		expect(isNestedWheelScroll(root, root)).toBe(false);
	});
});
