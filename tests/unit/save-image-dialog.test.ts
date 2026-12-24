// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SaveImageDialog } from "../../web/src/components/SaveImageDialog.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { imageStore } from "../../web/src/image-store.js";
import {
	closeExportImage,
	openExportImage,
	resetExportImage,
	setExportMessageCatalog,
} from "../../web/src/export-image-state.js";

it("图片读取失败后清空预览并禁用复制按钮", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"requestAnimationFrame",
		(cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
	);
	vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
	imageStore.beginConnection();
	imageStore.configureTransport(null, false);
	setExportMessageCatalog([{ id: "m1", role: "user", content: [{ type: "text", text: "hello" }] }]);
	const msg = document.createElement("div");
	msg.className = "msg msg-user";
	msg.setAttribute("data-msg-id", "m1");
	const pending = document.createElement("span");
	pending.setAttribute("data-image-ref", "img_fail_1");
	pending.setAttribute("data-image-pending", "true");
	msg.appendChild(pending);
	document.body.appendChild(msg);
	openExportImage("m1");
	const box = document.createElement("div");
	document.body.appendChild(box);
	const root = createRoot(box);
	try {
		await act(async () => {
			root.render(createElement(LanguageProvider, null, createElement(SaveImageDialog)));
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		expect(box.querySelector(".saveimg-error")).not.toBeNull();
		expect(box.querySelector(".saveimg-card-md")?.children.length ?? 0).toBe(0);
		const copy = box.querySelector<HTMLButtonElement>(".saveimg-copy")!;
		expect(copy.disabled).toBe(true);
	} finally {
		act(() => root.unmount());
		box.remove();
		msg.remove();
		closeExportImage();
		resetExportImage();
		imageStore.beginConnection();
		imageStore.configureTransport(null, false);
		vi.unstubAllGlobals();
	}
});

it("正常消息生成预览后启用复制按钮", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const raf = (cb: FrameRequestCallback) => {
		cb(Date.now());
		return 1;
	};
	window.requestAnimationFrame = raf;
	window.cancelAnimationFrame = () => {};
	vi.stubGlobal("requestAnimationFrame", raf);
	setExportMessageCatalog([{ id: "m2", role: "user", content: [{ type: "text", text: "hello" }] }]);
	const msg = document.createElement("div");
	msg.className = "msg msg-user";
	msg.setAttribute("data-msg-id", "m2");
	msg.innerHTML = '<div class="msg-body"><div class="msg-text">hello</div></div>';
	document.body.appendChild(msg);
	openExportImage("m2");
	const box = document.createElement("div");
	document.body.appendChild(box);
	const root = createRoot(box);
	try {
		await act(async () => {
			root.render(createElement(LanguageProvider, null, createElement(SaveImageDialog)));
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		expect(box.querySelector(".saveimg-copy")?.hasAttribute("disabled")).toBe(false);
		expect(box.querySelector(".saveimg-card-md")?.textContent).toContain("hello");
	} finally {
		act(() => root.unmount());
		box.remove();
		msg.remove();
		closeExportImage();
		resetExportImage();
		vi.unstubAllGlobals();
	}
});
