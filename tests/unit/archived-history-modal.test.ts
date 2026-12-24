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
	onDeleteMany?: (paths: string[]) => void;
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
					onDeleteMany: props.onDeleteMany ?? (() => {}),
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

it("勾选会话后可批量删除，未选中时按钮禁用且不会触发打开", () => {
	const onDeleteMany = vi.fn();
	const onOpen = vi.fn();
	const sessions: SessionSummary[] = [
		{ path: "/sessions/s1.jsonl", name: "一", firstMessage: "", messageCount: 1, modified: 3 },
		{ path: "/sessions/s2.jsonl", name: "二", firstMessage: "", messageCount: 1, modified: 2 },
		{ path: "/sessions/s3.jsonl", name: "三", firstMessage: "", messageCount: 1, modified: 1 },
	];
	mountModal({ sessions, onDeleteMany, onOpen });
	const batchBtn = document.querySelector<HTMLButtonElement>(".archived-history-toolbar .btn")!;
	expect(batchBtn.disabled).toBe(true);
	expect(batchBtn.textContent).toContain("删除所选");
	const checks = [...document.querySelectorAll<HTMLInputElement>(".archived-history-check")];
	expect(checks).toHaveLength(3);
	act(() => checks[0].click());
	act(() => checks[2].click());
	expect(onOpen).not.toHaveBeenCalled();
	expect(batchBtn.disabled).toBe(false);
	expect(batchBtn.textContent).toContain("2");
	// 全选框在部分选中时为半选态。
	const selectAll = document.querySelector<HTMLInputElement>(".archived-history-select-all input")!;
	expect(selectAll.indeterminate).toBe(true);
	act(() => batchBtn.click());
	expect(onDeleteMany).not.toHaveBeenCalled();
	expect(document.querySelector(".confirm-dialog")?.textContent).toContain("2");
	const confirm = [...document.querySelectorAll<HTMLButtonElement>(".confirm-dialog .btn")].find(
		(btn) => btn.textContent === "删除",
	)!;
	act(() => confirm.click());
	expect(onDeleteMany).toHaveBeenCalledWith(["/sessions/s1.jsonl", "/sessions/s3.jsonl"]);
	expect(batchBtn.disabled).toBe(true);
});

it("全选与取消全选覆盖全部已归档会话", () => {
	const sessions: SessionSummary[] = [
		{ path: "/sessions/s1.jsonl", name: "一", firstMessage: "", messageCount: 1, modified: 2 },
		{ path: "/sessions/s2.jsonl", name: "二", firstMessage: "", messageCount: 1, modified: 1 },
	];
	mountModal({ sessions });
	const selectAll = document.querySelector<HTMLInputElement>(".archived-history-select-all input")!;
	const checks = () => [...document.querySelectorAll<HTMLInputElement>(".archived-history-check")];
	act(() => selectAll.click());
	expect(checks().every((box) => box.checked)).toBe(true);
	expect(selectAll.indeterminate).toBe(false);
	act(() => selectAll.click());
	expect(checks().some((box) => box.checked)).toBe(false);
});
