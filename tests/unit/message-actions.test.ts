// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { Message } from "../../web/src/components/Message.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { setAppSend } from "../../web/src/app-globals.js";
import { closeRollbackDialog, confirmRollback } from "../../web/src/rollback-state.js";
import { getExportImage, resetExportImage, setExportMessageCatalog } from "../../web/src/export-image-state.js";
import type { UiSlotEntry } from "../../web/src/ui-slots.js";

function item(id: string, extra: Partial<UiSlotEntry> = {}): UiSlotEntry {
	return {
		id,
		slot: "message.actions",
		source: "host",
		kind: "action",
		label: id,
		align: "start",
		order: 0,
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
		...extra,
	};
}

function mount(entries?: UiSlotEntry[], streaming = false, texts = ["**Hello**"]) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const box = document.createElement("div");
	document.body.append(box);
	const root = createRoot(box);
	const message = { role: "user", id: "u1", content: texts.map((text) => ({ type: "text", text })) };
	setExportMessageCatalog([message]);
	const send = vi.fn(() => true),
		plugin = vi.fn(),
		writeText = vi.fn(async (_text: string) => {});
	setAppSend(send);
	vi.stubGlobal("navigator", { languages: ["zh-CN"], clipboard: { writeText } });
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 30, 120, 100));
	onTestFinished(() => {
		act(() => root.unmount());
		box.remove();
		closeRollbackDialog();
		resetExportImage();
		setAppSend(null);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
	act(() =>
		root.render(
			createElement(
				LanguageProvider,
				null,
				createElement(Message, {
					message,
					toolResults: new Map(),
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					isLast: true,
					streaming,
					onEdit: vi.fn(),
					uiMessageActions: entries,
					onUiAction: plugin,
				}),
			),
		),
	);
	const click = (selector: string) => act(() => document.querySelector<HTMLButtonElement>(selector)!.click());
	const more = () => click(".msg-more");
	return { box, more, click, send, plugin, writeText };
}

it("只把编辑和复制纯文本放在快捷栏，分支和回滚保留目标与确认流程", () => {
	const { box, more, click, send } = mount(
		["fork", "edit-reask", "rollback", "copy-text"].map((k) => item("host:msg-" + k)),
	);
	expect(box.querySelectorAll(".msg-actions button")).toHaveLength(3);
	expect(document.querySelector(".msg-action-panel")).toBeNull();
	more();
	click('[aria-label="host:msg-fork"]');
	expect(send).toHaveBeenCalledWith({ type: "fork_session", messageId: "u1", position: "before" });
	expect(document.querySelector(".msg-action-panel")).toBeNull();
	more();
	click('[aria-label="host:msg-rollback"]');
	expect(send).toHaveBeenCalledTimes(1);
	confirmRollback(false);
	expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "rollback_session", messageId: "u1" }));
	click('[aria-label="host:msg-edit-reask"]');
	expect(box.querySelector(".msg-editor")).not.toBeNull();
	expect(box.querySelector(".msg-actions")).toBeNull();
});

it("无槽位回落仍支持复制纯文本、Markdown 和导出长图", async () => {
	const { box, more, writeText, click } = mount();
	expect(box.querySelector(".msg-text-copy")).toBeNull();
	await act(async () => document.querySelectorAll<HTMLButtonElement>(".msg-actions button")[1].click());
	expect(writeText).toHaveBeenCalledWith("Hello");
	more();
	await act(async () => document.querySelector<HTMLButtonElement>(".msg-action-panel button")!.click());
	expect(writeText).toHaveBeenLastCalledWith("**Hello**");
	more();
	click(".msg-action-panel button:last-child");
	expect(getExportImage().selectedIds).toEqual(["u1"]);
});

it("更多菜单支持键盘操作、外部关闭、插件选择与徽标", () => {
	const badge = item("badge", { kind: "badge", badge: "Ready" });
	const action = item("demo:go", { source: "plugin:demo", badge: "3" });
	const select = item("demo:choose", {
		source: "plugin:demo",
		kind: "select",
		options: [
			{ value: "a", label: "A" },
			{ value: "b", label: "B" },
		],
	});
	const { box, more, plugin, click } = mount([badge, action, select]);
	more();
	expect(document.querySelector(".msg-action-badge")?.textContent).toBe("Ready");
	expect(document.activeElement?.getAttribute("aria-label")).toBe(action.id);
	act(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
	expect(document.activeElement?.tagName).toBe("SELECT");
	act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(document.activeElement).toBe(box.querySelector(".msg-more"));
	expect(document.querySelector(".msg-action-panel")).toBeNull();
	more();
	click(".msg-action-panel button");
	expect(plugin).toHaveBeenCalledWith(action);
	more();
	const picker = document.querySelector<HTMLSelectElement>(".msg-action-select")!;
	act(() => {
		picker.value = "b";
		picker.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(plugin).toHaveBeenLastCalledWith(select, "b");
	expect(document.querySelector(".msg-action-panel")).toBeNull();
	more();
	act(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
	expect(document.querySelector(".msg-action-panel")).toBeNull();
});

it("多段消息保留逐段复制", () => {
	const { box } = mount(undefined, false, ["第一段", "第二段"]);
	expect(box.querySelectorAll(".msg-text-copy")).toHaveLength(2);
});
it("隐藏整条 Markdown 时保留单段原文复制，不显示空的更多按钮", () => {
	const { box } = mount([
		item("host:msg-copy"),
		item("host:msg-copy-text"),
		item("host:msg-copy-markdown", { hidden: true }),
	]);
	expect(box.querySelector(".msg-text-copy")).not.toBeNull();
	expect(box.querySelector(".msg-more")).toBeNull();
});
it("流式和隐藏项不会留下空菜单，块级复制设置独立", () => {
	const { box } = mount(
		[
			item("host:msg-copy"),
			item("host:msg-copy-text"),
			item("host:msg-rollback"),
			item("host:msg-fork"),
			item("demo:hide", { hidden: true }),
			item("sep", { kind: "divider" }),
		],
		true,
	);
	expect(box.querySelector(".msg-text-copy")).not.toBeNull();
	expect(box.querySelector(".msg-actions")).toBeNull();
});
