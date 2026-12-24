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

interface MountOptions {
	conversationStreaming?: boolean;
	messageStreaming?: boolean;
	texts?: string[];
	conversationId?: string;
}

function mount(entries?: UiSlotEntry[], opts: MountOptions = {}) {
	const {
		conversationStreaming = false,
		messageStreaming = false,
		texts = ["**Hello**"],
		conversationId = "conv-1",
	} = opts;
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const box = document.createElement("div");
	document.body.append(box);
	const root = createRoot(box);
	const message = { role: "user", id: "u1", content: texts.map((text) => ({ type: "text", text })) };
	setExportMessageCatalog([message]);
	const send = vi.fn(() => true),
		plugin = vi.fn(),
		edit = vi.fn(),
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
	const render = (nextConversationStreaming: boolean, nextMessageStreaming: boolean) =>
		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(Message, {
						message,
						conversationId,
						toolResults: new Map(),
						liveOutputs: new Map(),
						toolStatuses: new Map(),
						isLast: true,
						isConversationStreaming: nextConversationStreaming,
						isMessageStreaming: nextMessageStreaming,
						onEdit: edit,
						uiMessageActions: entries,
						onUiAction: plugin,
					}),
				),
			),
		);
	render(conversationStreaming, messageStreaming);
	const click = (selector: string) => act(() => document.querySelector<HTMLButtonElement>(selector)!.click());
	const more = () => click(".msg-more");
	return {
		box,
		more,
		click,
		send,
		plugin,
		writeText,
		edit,
		rerender: (next: MountOptions = {}) =>
			render(next.conversationStreaming ?? conversationStreaming, next.messageStreaming ?? messageStreaming),
	};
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

it("更多菜单支持键盘操作、外部关闭、插件选择与徽标，并透传消息目标", () => {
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
	const target = { id: "u1", kind: "message", label: "Hello", conversationId: "conv-1" };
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
	expect(plugin).toHaveBeenCalledWith(action, undefined, target);
	more();
	const picker = document.querySelector<HTMLSelectElement>(".msg-action-select")!;
	act(() => {
		picker.value = "b";
		picker.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(plugin).toHaveBeenLastCalledWith(select, "b", target);
	expect(document.querySelector(".msg-action-panel")).toBeNull();
	more();
	act(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
	expect(document.querySelector(".msg-action-panel")).toBeNull();
});

it("多段消息保留逐段复制", () => {
	const { box } = mount(undefined, { texts: ["第一段", "第二段"] });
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
it("会话生成期间历史消息仍可复制，编辑/派生/回滚入口保留但禁用", async () => {
	const { box, more, send, writeText } = mount(
		["copy-text", "edit-reask", "rollback", "fork"].map((k) => item("host:msg-" + k)),
		{ conversationStreaming: true },
	);
	const editBtn = box.querySelector<HTMLButtonElement>('[aria-label="host:msg-edit-reask"]')!;
	expect(editBtn).not.toBeNull();
	expect(editBtn.disabled).toBe(true);
	expect(editBtn.title).toContain("生成");
	act(() => editBtn.click());
	expect(box.querySelector(".msg-editor")).toBeNull();
	const copyBtn = box.querySelector<HTMLButtonElement>('[aria-label="host:msg-copy-text"]')!;
	expect(copyBtn.disabled).toBe(false);
	await act(async () => copyBtn.click());
	expect(writeText).toHaveBeenCalledWith("Hello");
	more();
	const forkBtn = document.querySelector<HTMLButtonElement>('[aria-label="host:msg-fork"]')!;
	const rollbackBtn = document.querySelector<HTMLButtonElement>('[aria-label="host:msg-rollback"]')!;
	expect(forkBtn.disabled).toBe(true);
	expect(rollbackBtn.disabled).toBe(true);
	expect(forkBtn.title).toContain("生成");
	act(() => forkBtn.click());
	act(() => rollbackBtn.click());
	expect(send).not.toHaveBeenCalled();
});
it("当前正在生成的消息隐藏结构操作，块级复制设置独立", () => {
	const { box } = mount(
		[
			item("host:msg-copy"),
			item("host:msg-copy-text"),
			item("host:msg-rollback"),
			item("host:msg-fork"),
			item("demo:hide", { hidden: true }),
			item("sep", { kind: "divider" }),
		],
		{ conversationStreaming: true, messageStreaming: true },
	);
	expect(box.querySelector(".msg-text-copy")).not.toBeNull();
	expect(box.querySelector(".msg-actions")).toBeNull();
});
it("编辑框打开后会话进入生成状态：禁止提交并保留草稿", () => {
	const { box, edit, rerender } = mount(["edit-reask", "copy-text"].map((k) => item("host:msg-" + k)));
	act(() => box.querySelector<HTMLButtonElement>('[aria-label="host:msg-edit-reask"]')!.click());
	expect(box.querySelector(".msg-editor")).not.toBeNull();
	const ta = box.querySelector<HTMLTextAreaElement>(".msg-editor-input")!;
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
	act(() => {
		setter.call(ta, "草稿仍然保留");
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(ta.value).toBe("草稿仍然保留");

	rerender({ conversationStreaming: true });
	const submit = box.querySelector<HTMLButtonElement>(".msg-editor-actions .chip.primary")!;
	expect(submit.disabled).toBe(true);
	expect(submit.title).toContain("生成");
	act(() => submit.click());
	expect(edit).not.toHaveBeenCalled();
	expect(box.querySelector(".msg-editor")).not.toBeNull();
	expect(box.querySelector<HTMLTextAreaElement>(".msg-editor-input")!.value).toBe("草稿仍然保留");

	act(() => {
		box
			.querySelector<HTMLTextAreaElement>(".msg-editor-input")!
			.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
	});
	expect(edit).not.toHaveBeenCalled();
	expect(box.querySelector(".msg-editor")).not.toBeNull();
	expect(box.querySelector<HTMLTextAreaElement>(".msg-editor-input")!.value).toBe("草稿仍然保留");
	expect(box.querySelector(".msg-editor-notice")?.textContent).toContain("生成");

	rerender({ conversationStreaming: false });
	const submit2 = box.querySelector<HTMLButtonElement>(".msg-editor-actions .chip.primary")!;
	expect(submit2.disabled).toBe(false);
	act(() => submit2.click());
	expect(edit).toHaveBeenCalledWith(
		"u1",
		"草稿仍然保留",
		undefined,
		expect.objectContaining({ conversationId: "conv-1" }),
	);
	expect(box.querySelector(".msg-editor")).toBeNull();
});

it("消息菜单首次聚焦与方向键导航跳过 disabled 项", () => {
	const { more } = mount(
		[
			item("host:msg-fork"),
			item("demo:one", { source: "plugin:demo" }),
			item("host:msg-rollback"),
			item("demo:two", { source: "plugin:demo" }),
		],
		{ conversationStreaming: true },
	);
	more();
	const one = document.querySelector<HTMLButtonElement>('[aria-label="demo:one"]')!;
	const two = document.querySelector<HTMLButtonElement>('[aria-label="demo:two"]')!;
	expect(document.activeElement).toBe(one);
	act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
	expect(document.activeElement).toBe(two);
	act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
	expect(document.activeElement).toBe(one);
});
