// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Message } from "../../web/src/components/Message.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { imageStore } from "../../web/src/image-store.js";
import type { ClientMessage, UiImageBlock, UiMessage } from "../../web/src/types.js";

const PNG_B64 = "aGVsbG8=";

function mountEditWithRef(
	onEdit: (id: string, text: string, atts?: unknown[], target?: unknown) => boolean | void,
	opts: {
		attachments?: import("../../web/src/question-attachments.js").EditPromptAttachment[];
		sessionId?: string;
		sessionFile?: string;
	} = {},
) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const sent: ClientMessage[] = [];
	imageStore.beginConnection();
	imageStore.configureTransport((msg) => {
		sent.push(msg);
		return true;
	}, true);
	imageStore.setConversation("conv-1");
	const box = document.createElement("div");
	document.body.append(box);
	const root = createRoot(box);
	const message: UiMessage = {
		id: "u1",
		role: "user",
		content: [{ type: "text", text: "请重发" }],
	};
	act(() =>
		root.render(
			createElement(
				LanguageProvider,
				null,
				createElement(Message, {
					message,
					conversationId: "conv-1",
					sessionId: opts.sessionId ?? "sess-1",
					sessionFile: opts.sessionFile ?? "C:/sessions/conv-1.jsonl",
					toolResults: new Map(),
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					isLast: true,
					isConversationStreaming: false,
					isMessageStreaming: false,
					onEdit,
					questionAttachments: opts.attachments ?? [
						{ path: "", imageRef: "img_edit_1", mimeType: "image/png", name: "orig.png" },
					],
					uiMessageActions: [
						{
							id: "host:msg-edit-reask",
							slot: "message.actions",
							source: "host",
							kind: "action",
							label: "edit",
							align: "start",
							order: 0,
							hidden: false,
							userOverrides: [],
							arrangedBy: [],
						},
					],
				}),
			),
		),
	);
	const unmount = () => {
		act(() => root.unmount());
		box.remove();
	};
	const cleanup = () => {
		try {
			unmount();
		} catch {
			/* already unmounted */
		}
		imageStore.beginConnection();
		imageStore.configureTransport(null, false);
		vi.unstubAllGlobals();
	};
	return { box, sent, cleanup, unmount };
}

afterEach(() => {
	imageStore.beginConnection();
	imageStore.configureTransport(null, false);
});

it("编辑重问在提交前按需取回引用原图，按原顺序还原字节与 MIME", async () => {
	const onEdit = vi.fn();
	const { box, sent, cleanup } = mountEditWithRef(onEdit);
	try {
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-actions .msg-action")!.click();
		});
		expect(box.querySelector(".msg-editor")).not.toBeNull();
		// Editor preview is an explicit consumer and should request the ref.
		expect(sent.filter((m) => m.type === "get_image")).toHaveLength(1);
		const req = sent.find((m): m is Extract<ClientMessage, { type: "get_image" }> => m.type === "get_image")!;
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions button.primary")!.click();
			imageStore.receive({
				type: "image_data",
				requestId: req.requestId,
				imageRef: "img_edit_1",
				ok: true,
				mimeType: "image/png",
				dataUrl: `data:image/png;base64,${PNG_B64}`,
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		expect(onEdit).toHaveBeenCalledTimes(1);
		const atts = onEdit.mock.calls[0][2] as Array<Record<string, unknown>>;
		expect(atts).toHaveLength(1);
		expect(atts[0].imageData).toBe(PNG_B64);
		expect(atts[0].mimeType).toBe("image/png");
		expect(atts[0].imageRef).toBeUndefined();
	} finally {
		cleanup();
	}
});

it("任意引用图读取失败时明确提示且不提交编辑、不静默丢图", async () => {
	const onEdit = vi.fn();
	const { box, sent, cleanup } = mountEditWithRef(onEdit);
	try {
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-actions .msg-action")!.click();
		});
		const req = sent.find((m): m is Extract<ClientMessage, { type: "get_image" }> => m.type === "get_image")!;
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions button.primary")!.click();
			imageStore.receive({
				type: "image_error",
				requestId: req.requestId,
				imageRef: "img_edit_1",
				ok: false,
				code: "expired",
				error: "expired",
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(onEdit).not.toHaveBeenCalled();
		expect(box.querySelector(".msg-editor")).not.toBeNull();
		expect(box.querySelector(".msg-editor-notice")?.textContent).toContain("orig.png");
	} finally {
		cleanup();
	}
});

it("Message 渲染图片引用时先输出占位并可重试", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const sent: ClientMessage[] = [];
	imageStore.beginConnection();
	imageStore.configureTransport((msg) => {
		sent.push(msg);
		return true;
	}, true);
	imageStore.setConversation("conv-2");
	const box = document.createElement("div");
	document.body.append(box);
	const root = createRoot(box);
	const block: UiImageBlock = { type: "image", imageRef: "img_msg_1", mimeType: "image/jpeg", width: 40, height: 20 };
	const message: UiMessage = { id: "u2", role: "user", content: [block] };
	try {
		await act(async () => {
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
						isConversationStreaming: false,
						isMessageStreaming: false,
					}),
				),
			);
		});
		expect(box.querySelector('[data-image-ref="img_msg_1"]')).not.toBeNull();
		expect(box.querySelector("img")).toBeNull();
		const req = sent.find((m): m is Extract<ClientMessage, { type: "get_image" }> => m.type === "get_image")!;
		expect(req).toBeTruthy();
		await act(async () => {
			imageStore.receive({
				type: "image_error",
				requestId: req.requestId,
				imageRef: "img_msg_1",
				ok: false,
				code: "expired",
				error: "expired",
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(box.querySelector(".img-ondemand-retry")).not.toBeNull();
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".img-ondemand-retry")!.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const retryReq = sent.filter((m) => m.type === "get_image").at(-1) as Extract<ClientMessage, { type: "get_image" }>;
		expect(retryReq.imageRef).toBe("img_msg_1");
		await act(async () => {
			imageStore.receive({
				type: "image_data",
				requestId: retryReq.requestId,
				imageRef: "img_msg_1",
				ok: true,
				mimeType: "image/jpeg",
				dataUrl: "data:image/jpeg;base64,aGVsbG8=",
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(box.querySelector('[data-image-ref="img_msg_1"] img')).not.toBeNull();
		expect(box.querySelector('[data-image-pending="true"]')).toBeNull();
	} finally {
		act(() => root.unmount());
		box.remove();
		imageStore.beginConnection();
		imageStore.configureTransport(null, false);
		vi.unstubAllGlobals();
	}
});

it("提交等待取图期间取消，旧提交不会发送；迟到的图片响应被忽略", async () => {
	const onEdit = vi.fn();
	const { box, sent, cleanup } = mountEditWithRef(onEdit);
	try {
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-actions .msg-action")!.click();
		});
		const req = sent.find((m): m is Extract<ClientMessage, { type: "get_image" }> => m.type === "get_image")!;
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions button.primary")!.click();
		});
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions .chip")!.click();
		});
		expect(box.querySelector(".msg-editor")).toBeNull();
		await act(async () => {
			imageStore.receive({
				type: "image_data",
				requestId: req.requestId,
				imageRef: "img_edit_1",
				ok: true,
				mimeType: "image/png",
				dataUrl: `data:image/png;base64,${PNG_B64}`,
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		expect(onEdit).not.toHaveBeenCalled();
	} finally {
		cleanup();
	}
});

it("提交等待取图期间卸载（切换会话），迟到的图片响应不会发送旧 edit_message", async () => {
	const onEdit = vi.fn();
	const { box, sent, cleanup, unmount } = mountEditWithRef(onEdit);
	try {
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-actions .msg-action")!.click();
		});
		const req = sent.find((m): m is Extract<ClientMessage, { type: "get_image" }> => m.type === "get_image")!;
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions button.primary")!.click();
		});
		unmount();
		await act(async () => {
			imageStore.receive({
				type: "image_data",
				requestId: req.requestId,
				imageRef: "img_edit_1",
				ok: true,
				mimeType: "image/png",
				dataUrl: `data:image/png;base64,${PNG_B64}`,
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		expect(onEdit).not.toHaveBeenCalled();
	} finally {
		cleanup();
	}
});

it("发送失败时保留编辑内容，并随请求携带目标会话标识", async () => {
	const onEdit = vi.fn((_id: string, _text: string, _atts?: unknown[], _target?: unknown) => false);
	const { box, cleanup } = mountEditWithRef(onEdit, {
		attachments: [{ path: "", imageData: PNG_B64, mimeType: "image/png", name: "a.png" }],
		sessionId: "sess-9",
		sessionFile: "C:/sessions/conv-9.jsonl",
	});
	try {
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-actions .msg-action")!.click();
		});
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions button.primary")!.click();
		});
		expect(onEdit).toHaveBeenCalledTimes(1);
		expect(onEdit.mock.calls[0][3]).toEqual({
			conversationId: "conv-1",
			sessionId: "sess-9",
			sessionFile: "C:/sessions/conv-9.jsonl",
		});
		expect(box.querySelector(".msg-editor")).not.toBeNull();
		expect(box.querySelector(".msg-editor-notice")).not.toBeNull();
	} finally {
		cleanup();
	}
});

it("本地 CAS 图片 URL 在提交时同源取回原字节并转回 imageData", async () => {
	const onEdit = vi.fn();
	const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
	const fetchMock = vi.fn(async (url: string) => {
		if (url !== "/api/attachment/0123456789abcdef0123456789abcdef") throw new Error(`unexpected fetch ${url}`);
		return { ok: true, status: 200, blob: async () => new Blob([bytes], { type: "image/png" }) };
	});
	vi.stubGlobal("fetch", fetchMock);
	const { box, cleanup } = mountEditWithRef(onEdit, {
		attachments: [
			{
				path: "",
				imageUrl: "/api/attachment/0123456789abcdef0123456789abcdef",
				mimeType: "image/png",
				name: "local.png",
			},
		],
	});
	try {
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-actions .msg-action")!.click();
		});
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".msg-editor-actions button.primary")!.click();
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		expect(fetchMock).toHaveBeenCalledWith(
			"/api/attachment/0123456789abcdef0123456789abcdef",
			expect.objectContaining({ credentials: "same-origin" }),
		);
		expect(onEdit).toHaveBeenCalledTimes(1);
		const atts = onEdit.mock.calls[0][2] as Array<Record<string, unknown>>;
		expect(atts[0].imageData).toBe(Buffer.from(bytes).toString("base64"));
		expect(atts[0].mimeType).toBe("image/png");
		expect(atts[0].imageUrl).toBeUndefined();
	} finally {
		cleanup();
	}
});
