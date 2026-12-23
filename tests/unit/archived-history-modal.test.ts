// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ArchivedHistoryModal } from "../../web/src/components/ArchivedHistoryModal.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { SessionSummary } from "../../web/src/types.js";

let root: Root | null = null;

function mountModal(props: {
	sessions: SessionSummary[];
	loading?: boolean;
	onClose?: () => void;
	onOpen?: (path: string) => void;
	onRestore?: (path: string) => void;
	onDelete?: (path: string) => void;
}) {
	const store = new Map<string, string>();
	store.set("ccui:lang", "zh");
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
		removeItem: (key: string) => void store.delete(key),
		clear: () => store.clear(),
	} as unknown as Storage);
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(ArchivedHistoryModal, {
					onClose: props.onClose ?? (() => {}),
					onOpen: props.onOpen ?? (() => {}),
					onRestore: props.onRestore ?? (() => {}),
					onDelete: props.onDelete ?? (() => {}),
					sessions: props.sessions,
					loading: props.loading,
				}),
			),
		);
	});
	return container;
}

afterEach(() => {
	vi.unstubAllGlobals();
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

it("首次打开归档列表加载中时不先闪出「暂无已归档会话」", () => {
	mountModal({ sessions: [], loading: true });
	expect(document.body.textContent).toContain("加载中…");
	expect(document.body.textContent).not.toContain("暂无已归档会话");
});

it("恢复按钮在请求在途时禁用并防止重复发送", () => {
	const onRestore = vi.fn();
	const session: SessionSummary = {
		path: "/sessions/archived.jsonl",
		name: "已归档会话",
		firstMessage: "hello",
		messageCount: 1,
		modified: 1000,
	};
	mountModal({ sessions: [session], onRestore });
	const restore = document.querySelector<HTMLButtonElement>(".archived-history-row .btn")!;
	expect(restore.textContent).toContain("恢复");
	act(() => restore.click());
	expect(onRestore).toHaveBeenCalledTimes(1);
	expect(restore.disabled).toBe(true);
	act(() => restore.click());
	expect(onRestore).toHaveBeenCalledTimes(1);
});
