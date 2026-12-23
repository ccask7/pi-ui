// @vitest-environment jsdom
/**
 * 目录选择器行为回归（jsdom，假定时器，零端口）：
 * - FooterBar（底栏）仍通过 set_cwd / make_dir / complete_path 与宿主交互；
 * - ProjectPicker（顶栏/左栏）仍只通过 onSelectDirectory / onCreateProject 回调，
 *   新建目录与新建项目不混用；
 * - 补全请求去抖且不重复，取消/关闭后不触发过期请求；
 * - 底栏当前目录重复选择（含 Windows 反斜杠/正斜杠/末尾斜杠差异）不产生切换请求；
 * - ProjectPicker 保留原有回调契约（由宿主决定是否切换）；
 * - 「此电脑」@root 下禁止新建项目/新建文件夹，切换目录取消旧刷新任务；
 * - 覆盖 @root、盘符根、中文与空格、末尾斜杠等路径导航。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { FooterBar } from "../../web/src/components/FooterBar.js";
import { ProjectPicker } from "../../web/src/components/ProjectPicker.js";
import { LanguageProvider, zh } from "../../web/src/i18n.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { buildUiSlots } from "../../web/src/ui-slots.js";
import type { ChatState } from "../../web/src/use-chat.js";

let root: Root | null = null;

function stubZhStorage() {
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
	} as unknown as Storage);
	localStorage.setItem("ccui:lang", "zh");
}

function unmount() {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	resetAppGlobals();
	setAppSend(null);
	unmount();
});

function setInputValue(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
	act(() => {
		setter.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function pressKey(el: Element, key: string) {
	act(() => {
		el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
	});
}

function mountFooter(cwd: string, pathCompletions: ChatState["pathCompletions"], send: (msg: unknown) => boolean) {
	stubZhStorage();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	setAppGlobals({ ready: true, status: "open", workspaceRoots: [] });
	setAppSend(send as never);
	const items = buildUiSlots([], {
		locale: "zh",
		t: (key) => (zh as Record<string, string>)[key] ?? key,
		layout: { shown: ["host:cwd"] },
	})["bottombar"];
	const chat = {
		status: "open",
		ready: true,
		pathCompletions,
		state: {
			cwd,
			conversationId: "conv-1",
			queue: { steering: [], followUp: [] },
			isStreaming: false,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				contextUsage: { tokens: 0, contextWindow: 8000, percent: 0, estimated: false },
				cost: 0,
				totalMessages: 0,
			},
		},
		statuses: [],
	} as unknown as ChatState;
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, createElement(FooterBar, { chat, bottombarItems: items })));
	});
	return container;
}

function mountPicker(opts: {
	currentCwd?: string;
	pathCompletions?: { name: string; path: string; type: "dir" | "file" }[];
	workspaceRoots?: string[];
	send: (msg: unknown) => boolean;
	onSelectDirectory?: (path: string) => void;
	onCreateProject?: (path: string) => void;
	onClose?: () => void;
}) {
	stubZhStorage();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	setAppSend(opts.send as never);
	const currentCwd = opts.currentCwd ?? "/tmp/work";
	const pathCompletions = opts.pathCompletions ?? [
		{ name: "中文 目录", path: "/tmp/work/中文 目录", type: "dir" },
		{ name: "a.txt", path: "/tmp/work/a.txt", type: "file" },
	];
	const onSelectDirectory = opts.onSelectDirectory ?? vi.fn();
	const onCreateProject = opts.onCreateProject ?? vi.fn();
	const onClose = opts.onClose ?? vi.fn();
	function Harness() {
		const [open, setOpen] = useState(true);
		return createElement(ProjectPicker, {
			open,
			currentCwd,
			pathCompletions,
			workspaceRoots: opts.workspaceRoots ?? [],
			onClose: () => {
				onClose();
				setOpen(false);
			},
			onSelectDirectory,
			onCreateProject,
		});
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, createElement(Harness)));
	});
	return { container, onSelectDirectory, onCreateProject, onClose };
}

describe("FooterBar 底栏目录选择器", () => {
	it("补全去抖：快速输入只发最终一次；Escape/背景关闭后不再发过期请求", () => {
		const sent: unknown[] = [];
		const c = mountFooter("/tmp/work", [], (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		expect(c.querySelector(".cwd-picker")).toBeTruthy();
		expect(sent).toHaveLength(0);
		act(() => vi.advanceTimersByTime(60));
		expect(sent).toEqual([{ type: "complete_path", path: "/tmp/work/" }]);
		sent.length = 0;

		const input = c.querySelector<HTMLInputElement>(".cwd-picker-input")!;
		setInputValue(input, "/tmp/中");
		act(() => vi.advanceTimersByTime(50));
		setInputValue(input, "/tmp/中文 目录");
		act(() => vi.advanceTimersByTime(100));
		expect(sent).toEqual([]);
		act(() => vi.advanceTimersByTime(50));
		expect(sent).toEqual([{ type: "complete_path", path: "/tmp/中文 目录" }]);
		sent.length = 0;

		// 快速输入后在 150ms 内关闭：草稿补全定时器必须被取消
		setInputValue(input, "/tmp/中文 目录/子");
		act(() => vi.advanceTimersByTime(100));
		pressKey(input, "Escape");
		expect(c.querySelector(".cwd-picker")).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);

		// 打开后在初始 60ms 浏览请求前点背景关闭：也不能发出过期请求
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(30));
		act(() => c.querySelector<HTMLElement>(".status-cwd-backdrop")!.click());
		expect(c.querySelector(".cwd-picker")).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);
	});

	it("路径边界：盘符/中文空格/末尾斜杠/@root 逐级向上，补全查询只发一次", () => {
		const sent: unknown[] = [];
		const c = mountFooter("C:/中文 目录/子 目录", [], (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		expect(sent.at(-1)).toEqual({ type: "complete_path", path: "C:/中文 目录/子 目录/" });
		sent.length = 0;

		const up = () => c.querySelector<HTMLButtonElement>('.cwd-up[title="上级目录"]')!;
		act(() => up().click());
		act(() => vi.advanceTimersByTime(60));
		expect(sent).toEqual([{ type: "complete_path", path: "C:/中文 目录/" }]);
		sent.length = 0;

		act(() => up().click());
		act(() => vi.advanceTimersByTime(60));
		expect(sent).toEqual([{ type: "complete_path", path: "C:/" }]);
		sent.length = 0;

		act(() => up().click());
		act(() => vi.advanceTimersByTime(60));
		expect(sent).toEqual([{ type: "complete_path", path: "@root/" }]);
		expect(c.querySelector<HTMLButtonElement>(".cwd-up")?.disabled).toBe(true);
		expect(c.querySelector<HTMLButtonElement>(".cwd-picker-row .cwd-choose-btn.primary")?.disabled).toBe(true);
	});

	it("当前目录重复选择不发 set_cwd；选择其它目录发且仅发一次 set_cwd", () => {
		const sent: unknown[] = [];
		const completions = [{ name: "中文 目录", path: "/tmp/work/中文 目录", type: "dir" as const }];
		const c = mountFooter("/tmp/work", completions, (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		const pickCurrent = c.querySelector<HTMLButtonElement>(".cwd-picker-row .cwd-choose-btn.primary")!;
		act(() => pickCurrent.click());
		expect(c.querySelector(".cwd-picker")).toBeNull();
		expect(sent).toEqual([]);
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);

		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		const chooseDir = c.querySelector<HTMLButtonElement>(".cwd-item .cwd-choose-btn")!;
		act(() => chooseDir.click());
		expect(c.querySelector(".cwd-picker")).toBeNull();
		expect(sent).toEqual([{ type: "set_cwd", path: "/tmp/work/中文 目录" }]);
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([{ type: "set_cwd", path: "/tmp/work/中文 目录" }]);
	});

	it("Windows 原生反斜杠 cwd 与正斜杠/末尾斜杠选择视为同一目录，不发重复 set_cwd", () => {
		const sent: unknown[] = [];
		const c = mountFooter("D:\\AIagent\\PI-WEB", [], (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		act(() => c.querySelector<HTMLButtonElement>(".cwd-picker-row .cwd-choose-btn.primary")!.click());
		expect(c.querySelector(".cwd-picker")).toBeNull();
		expect(sent).toEqual([]);
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);

		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		const input = c.querySelector<HTMLInputElement>(".cwd-picker-input")!;
		setInputValue(input, "D:/AIagent/PI-WEB/");
		pressKey(input, "Enter");
		expect(c.querySelector(".cwd-picker")).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);
	});

	it("切到 @root 禁用新建文件夹；已有新建行切换后收起且不创建", () => {
		const sent: unknown[] = [];
		const c = mountFooter("/tmp/work", [], (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		act(() => c.querySelector<HTMLButtonElement>(".cwd-newbtn")!.click());
		expect(c.querySelector(".cwd-newrow")).toBeTruthy();
		act(() => c.querySelector<HTMLButtonElement>('.cwd-up[title="此电脑"]')!.click());
		expect(c.querySelector(".cwd-newrow")).toBeNull();
		const newButton = c.querySelector<HTMLButtonElement>(".cwd-newbtn")!;
		expect(newButton.disabled).toBe(true);
		newButton.removeAttribute("disabled");
		act(() => newButton.click());
		expect(c.querySelector(".cwd-newrow")).toBeNull();
		act(() => vi.advanceTimersByTime(200));
		const afterRoot = sent.slice();
		expect(afterRoot).toEqual([{ type: "complete_path", path: "@root/" }]);
	});

	it("新建文件夹后立即切换目录：取消旧目录的 80ms 刷新请求", () => {
		const sent: unknown[] = [];
		const completions = [{ name: "中文 目录", path: "/tmp/work/中文 目录", type: "dir" as const }];
		const c = mountFooter("/tmp/work", completions, (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		act(() => c.querySelector<HTMLButtonElement>(".cwd-newbtn")!.click());
		const newInput = c.querySelector<HTMLInputElement>(".cwd-newrow input")!;
		setInputValue(newInput, "快速 目录");
		act(() => c.querySelector<HTMLButtonElement>(".cwd-newrow .cwd-choose-btn.primary")!.click());
		expect(sent).toEqual([{ type: "make_dir", path: "/tmp/work/快速 目录" }]);
		act(() => vi.advanceTimersByTime(20));
		act(() => c.querySelector<HTMLButtonElement>(".cwd-item .cwd-enter")!.click());
		act(() => vi.advanceTimersByTime(200));
		expect(sent).toEqual([
			{ type: "make_dir", path: "/tmp/work/快速 目录" },
			{ type: "complete_path", path: "/tmp/work/中文 目录/" },
		]);
	});

	it("新建文件夹：make_dir 后刷新一次；关闭时取消刷新定时器且不变成新建项目", () => {
		const sent: unknown[] = [];
		const c = mountFooter("/tmp/work", [], (m) => {
			sent.push(m);
			return true;
		});
		act(() => c.querySelector<HTMLButtonElement>(".status-cwd")!.click());
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;

		act(() => c.querySelector<HTMLButtonElement>(".cwd-newbtn")!.click());
		const newInput = c.querySelector<HTMLInputElement>(".cwd-newrow input")!;
		setInputValue(newInput, "  新建 文件夹  ");
		act(() => c.querySelector<HTMLButtonElement>(".cwd-newrow .cwd-choose-btn.primary")!.click());
		expect(sent).toEqual([{ type: "make_dir", path: "/tmp/work/新建 文件夹" }]);
		expect(sent.some((m: any) => m?.setAsCwd)).toBe(false);
		act(() => vi.advanceTimersByTime(80));
		expect(sent).toEqual([
			{ type: "make_dir", path: "/tmp/work/新建 文件夹" },
			{ type: "complete_path", path: "/tmp/work/" },
		]);
		sent.length = 0;

		// 第二次：make_dir 后立刻 Escape 关闭，80ms 的刷新定时器必须取消
		act(() => c.querySelector<HTMLButtonElement>(".cwd-newbtn")!.click());
		const newInput2 = c.querySelector<HTMLInputElement>(".cwd-newrow input")!;
		setInputValue(newInput2, "另一个 目录");
		act(() => c.querySelector<HTMLButtonElement>(".cwd-newrow .cwd-choose-btn.primary")!.click());
		expect(sent).toEqual([{ type: "make_dir", path: "/tmp/work/另一个 目录" }]);
		pressKey(c.querySelector<HTMLInputElement>(".cwd-picker-input")!, "Escape");
		expect(c.querySelector(".cwd-picker")).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([{ type: "make_dir", path: "/tmp/work/另一个 目录" }]);
	});
});

describe("ProjectPicker 目录选择器", () => {
	it("补全去抖且不重复；取消/关闭后不触发过期请求", () => {
		const sent: unknown[] = [];
		const { container, onClose } = mountPicker({
			send: (m) => {
				sent.push(m);
				return true;
			},
		});
		expect(container.querySelector(".project-picker")).toBeTruthy();
		act(() => vi.advanceTimersByTime(60));
		expect(sent).toEqual([{ type: "complete_path", path: "/tmp/work/" }]);
		sent.length = 0;

		const input = container.querySelector<HTMLInputElement>(".project-picker .cwd-picker-input")!;
		setInputValue(input, "/tmp/中");
		act(() => vi.advanceTimersByTime(50));
		setInputValue(input, "/tmp/中文 目录");
		act(() => vi.advanceTimersByTime(100));
		expect(sent).toEqual([]);
		act(() => vi.advanceTimersByTime(50));
		expect(sent).toEqual([{ type: "complete_path", path: "/tmp/中文 目录" }]);
		sent.length = 0;

		setInputValue(input, "/tmp/中文 目录/子");
		act(() => vi.advanceTimersByTime(100));
		pressKey(input, "Escape");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(container.querySelector(".project-picker")).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);
	});

	it("当前目录重复选择保持 ProjectPicker 原回调契约（不直接发 set_cwd）", () => {
		const sent: unknown[] = [];
		const onSelectDirectory = vi.fn();
		const { container, onClose } = mountPicker({
			send: (m) => {
				sent.push(m);
				return true;
			},
			onSelectDirectory,
		});
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		const pickCurrent = container.querySelector<HTMLButtonElement>('.project-picker button[title="选择当前目录"]')!;
		act(() => pickCurrent.click());
		expect(onSelectDirectory).toHaveBeenCalledTimes(1);
		expect(onSelectDirectory).toHaveBeenCalledWith("/tmp/work");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(container.querySelector(".project-picker")).toBeNull();
		expect(sent).toEqual([]);
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);
	});

	it("切到 @root 禁用新建项目；已有新建行切换后收起且不创建", () => {
		const sent: unknown[] = [];
		const onCreateProject = vi.fn();
		const { container, onClose } = mountPicker({
			send: (m) => {
				sent.push(m);
				return true;
			},
			onCreateProject,
		});
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		act(() => container.querySelector<HTMLButtonElement>(".project-picker .cwd-newbtn")!.click());
		expect(container.querySelector(".project-picker .cwd-newrow")).toBeTruthy();
		act(() => container.querySelector<HTMLButtonElement>('.project-picker .cwd-up[title="此电脑"]')!.click());
		expect(container.querySelector(".project-picker .cwd-newrow")).toBeNull();
		const newButton = container.querySelector<HTMLButtonElement>(".project-picker .cwd-newbtn")!;
		expect(newButton.disabled).toBe(true);
		newButton.removeAttribute("disabled");
		act(() => newButton.click());
		expect(container.querySelector(".project-picker .cwd-newrow")).toBeNull();
		act(() => vi.advanceTimersByTime(200));
		expect(onCreateProject).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		expect(sent).toEqual([{ type: "complete_path", path: "@root/" }]);
	});

	it("新建项目：路径合法校验 + 只走 onCreateProject，关闭后不发补全请求", () => {
		const sent: unknown[] = [];
		const onCreateProject = vi.fn();
		const onClose = vi.fn();
		const { container } = mountPicker({
			send: (m) => {
				sent.push(m);
				return true;
			},
			onCreateProject,
			onClose,
		});
		act(() => vi.advanceTimersByTime(60));
		sent.length = 0;
		act(() => container.querySelector<HTMLButtonElement>(".project-picker .cwd-newbtn")!.click());
		const input = container.querySelector<HTMLInputElement>(".project-picker .cwd-newrow input")!;
		setInputValue(input, "../bad");
		act(() =>
			container.querySelector<HTMLButtonElement>(".project-picker .cwd-newrow .cwd-choose-btn.primary")!.click(),
		);
		expect(container.querySelector(".project-picker-error")).toBeTruthy();
		expect(onCreateProject).not.toHaveBeenCalled();

		setInputValue(input, "  新 项目  ");
		act(() =>
			container.querySelector<HTMLButtonElement>(".project-picker .cwd-newrow .cwd-choose-btn.primary")!.click(),
		);
		expect(onCreateProject).toHaveBeenCalledTimes(1);
		expect(onCreateProject).toHaveBeenCalledWith("/tmp/work/新 项目");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(sent).toEqual([]);
		expect(container.querySelector(".project-picker")).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		expect(sent).toEqual([]);
	});

	it("选择子目录只触发 onSelectDirectory；新建目录不调用 onCreateProject", () => {
		const onSelectDirectory = vi.fn();
		const onCreateProject = vi.fn();
		const { container } = mountPicker({
			send: () => true,
			onSelectDirectory,
			onCreateProject,
		});
		act(() => vi.advanceTimersByTime(60));
		act(() => container.querySelector<HTMLButtonElement>(".project-picker .cwd-item .cwd-choose-btn")!.click());
		expect(onSelectDirectory).toHaveBeenCalledTimes(1);
		expect(onSelectDirectory).toHaveBeenCalledWith("/tmp/work/中文 目录");
		expect(onCreateProject).not.toHaveBeenCalled();
	});
});
