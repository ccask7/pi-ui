// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { lspRowState, useLspSetting, type UseLspSettingOptions } from "../../web/src/components/lsp-setting.js";

let root: Root | null = null;

function mount(opts: UseLspSettingOptions) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	const api: {
		status: string | null;
		pending: boolean;
		requestCheck: (() => void) | null;
		invalidate: (() => void) | null;
	} = { status: null, pending: false, requestCheck: null, invalidate: null };
	function Harness(props: UseLspSettingOptions) {
		const state = useLspSetting(props);
		api.status = state.status;
		api.pending = state.pending;
		api.requestCheck = state.requestCheck;
		api.invalidate = state.invalidate;
		return createElement(
			"div",
			{ "data-status": state.status ?? "", "data-pending": String(state.pending) },
			createElement("button", { className: "lsp-manual-check", onClick: state.requestCheck }),
		);
	}
	const render = (next: UseLspSettingOptions) => {
		act(() => {
			root!.render(createElement(Harness, next));
		});
	};
	render(opts);
	return { container, api, render };
}

afterEach(() => {
	vi.useRealTimers();
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

const base = (over: Partial<UseLspSettingOptions> = {}): UseLspSettingOptions => ({
	visible: true,
	cwd: "/project/a",
	connected: true,
	enabled: true,
	presetAllowed: true,
	response: null,
	send: vi.fn((_reqId: number) => true),
	...over,
});

describe("useLspSetting 按需检测控制器", () => {
	it("仅在工具页可见、连接就绪、已启用且预设允许时自动请求", () => {
		const send = vi.fn((_reqId: number) => true);
		const { render } = mount(base({ visible: false, send }));
		expect(send).not.toHaveBeenCalled();
		render(base({ visible: true, enabled: false, send }));
		expect(send).not.toHaveBeenCalled();
		render(base({ visible: true, enabled: true, presetAllowed: false, send }));
		expect(send).not.toHaveBeenCalled();
		render(base({ visible: true, enabled: true, presetAllowed: true, connected: false, send }));
		expect(send).not.toHaveBeenCalled();
		render(base({ visible: true, enabled: true, presetAllowed: true, connected: true, send }));
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0]).toBeTypeOf("number");
	});

	it("同一项目不因重渲染/设置推送重复请求；切项目发新请求且忽略旧响应", () => {
		const send = vi.fn((_reqId: number) => true);
		const { api, render } = mount(base({ send }));
		expect(send).toHaveBeenCalledTimes(1);
		const reqA = send.mock.calls[0][0] as number;
		// 同项目重渲染（新对象、同字段）→ 不重复请求
		render(base({ send }));
		render(base({ send, response: { reqId: reqA + 99, cwd: "/project/a", status: "missing" } }));
		expect(send).toHaveBeenCalledTimes(1);
		expect(api.status).toBeNull();
		// 匹配响应到达
		render(base({ send, response: { reqId: reqA, cwd: "/project/a", status: "available" } }));
		expect(api.status).toBe("available");
		// 切项目：发新请求，旧响应不再匹配
		render(base({ send, cwd: "/project/b", response: { reqId: reqA, cwd: "/project/a", status: "available" } }));
		expect(send).toHaveBeenCalledTimes(2);
		const reqB = send.mock.calls[1][0] as number;
		expect(reqB).not.toBe(reqA);
		expect(api.status).toBeNull();
		expect(api.pending).toBe(true);
		render(base({ send, cwd: "/project/b", response: { reqId: reqB, cwd: "/project/b", status: "missing" } }));
		expect(api.status).toBe("missing");
	});

	it("关闭开关使进行中的请求失效，晚到响应被忽略且不复活开关", () => {
		const send = vi.fn((_reqId: number) => true);
		const { api, render } = mount(base({ send }));
		const req = send.mock.calls[0][0] as number;
		expect(api.pending).toBe(true);
		render(base({ send, enabled: false }));
		expect(api.pending).toBe(false);
		expect(api.status).toBeNull();
		render(base({ send, enabled: false, response: { reqId: req, cwd: "/project/a", status: "available" } }));
		expect(api.status).toBeNull();
		expect(send).toHaveBeenCalledTimes(1);
		// 再次开启 → 自动重新检测
		render(base({ send, enabled: true, response: { reqId: req, cwd: "/project/a", status: "available" } }));
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("关闭状态下手动检查可发一次请求，但检测成功不自动开启（enabled 仍由配置决定）", () => {
		const send = vi.fn((_reqId: number) => true);
		const { api, render } = mount(base({ send, enabled: false }));
		expect(send).not.toHaveBeenCalled();
		act(() => api.requestCheck!());
		expect(send).toHaveBeenCalledTimes(1);
		const req = send.mock.calls[0][0] as number;
		render(base({ send, enabled: false, response: { reqId: req, cwd: "/project/a", status: "available" } }));
		expect(api.status).toBe("available");
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("断线使旧请求失效，重连后可重新请求", () => {
		const send = vi.fn((_reqId: number) => true);
		const { api, render } = mount(base({ send }));
		const req1 = send.mock.calls[0][0] as number;
		render(base({ send, connected: false, response: { reqId: req1, cwd: "/project/a", status: "available" } }));
		expect(api.status).toBeNull();
		render(base({ send, connected: true }));
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("超时按失败处理并可重试；超时后晚到的旧响应不再更新状态", () => {
		vi.useFakeTimers();
		const send = vi.fn((_reqId: number) => true);
		const { api, render } = mount(base({ send }));
		const req1 = send.mock.calls[0][0] as number;
		expect(api.pending).toBe(true);
		act(() => {
			vi.advanceTimersByTime(3000);
		});
		expect(api.status).toBe("error");
		expect(api.pending).toBe(false);
		// 晚到响应被忽略
		render(base({ send, response: { reqId: req1, cwd: "/project/a", status: "available" } }));
		expect(api.status).toBe("error");
		// 手动重试
		act(() => api.requestCheck!());
		expect(send).toHaveBeenCalledTimes(2);
		const req2 = send.mock.calls[1][0] as number;
		render(base({ send, response: { reqId: req2, cwd: "/project/a", status: "available" } }));
		expect(api.status).toBe("available");
	});

	it("关闭状态下手动检查期间组件重渲染（每次新建内联 send）不会清空请求", () => {
		const send1 = vi.fn((_reqId: number) => true);
		const opts = base({ enabled: false, send: send1 });
		const { api, render } = mount(opts);
		expect(send1).not.toHaveBeenCalled();
		act(() => api.requestCheck!());
		expect(send1).toHaveBeenCalledTimes(1);
		const req = send1.mock.calls[0][0] as number;
		render({ ...opts, send: vi.fn((_reqId: number) => true) });
		expect(api.pending).toBe(true);
		render({
			...opts,
			send: vi.fn((_reqId: number) => true),
			response: { reqId: req, cwd: "/project/a", status: "available" },
		});
		expect(api.status).toBe("available");
		expect(api.pending).toBe(false);
	});

	it("关闭操作立即失效旧请求；服务端确认前重渲染不会再触发额外自动检测", () => {
		const send1 = vi.fn((_reqId: number) => true);
		const opts = base({ send: send1 });
		const { api, render } = mount(opts);
		expect(send1).toHaveBeenCalledTimes(1);
		act(() => api.invalidate!());
		expect(api.pending).toBe(false);
		render({ ...opts, send: vi.fn((_reqId: number) => true) });
		expect(send1).toHaveBeenCalledTimes(1);
		render({ ...opts, enabled: false, send: vi.fn((_reqId: number) => true) });
		expect(api.status).toBeNull();
		const send2 = vi.fn((_reqId: number) => true);
		render({ ...opts, enabled: false, send: send2 });
		act(() => api.requestCheck!());
		expect(send2).toHaveBeenCalledTimes(1);
	});

	it("乱序旧响应不覆盖已匹配的结果（项目 B 成功结果不被旧项目 A 响应冲掉）", () => {
		const send = vi.fn((_reqId: number) => true);
		const opts = base({ cwd: "/project/b", send });
		const { api, render } = mount(opts);
		const reqB = send.mock.calls[0][0] as number;
		render({ ...opts, response: { reqId: reqB, cwd: "/project/b", status: "available" } });
		expect(api.status).toBe("available");
		render({ ...opts, response: { reqId: reqB - 1, cwd: "/project/a", status: "missing" } });
		expect(api.status).toBe("available");
		expect(api.pending).toBe(false);
	});

	it("请求编号跨挂载生命周期唯一（重新打开设置页不复用旧编号）", () => {
		const send1 = vi.fn((_reqId: number) => true);
		mount(base({ send: send1 }));
		const first = send1.mock.calls[0][0] as number;
		act(() => {
			root!.unmount();
		});
		root = null;
		document.body.innerHTML = "";
		const send2 = vi.fn((_reqId: number) => true);
		mount(base({ send: send2 }));
		const second = send2.mock.calls[0][0] as number;
		expect(second).toBeGreaterThan(first);
	});

	it("离开工具页使请求失效；预设禁止时手动检查也不发送", () => {
		const send = vi.fn((_reqId: number) => true);
		const { api, render } = mount(base({ send }));
		render(base({ send, visible: false }));
		expect(api.pending).toBe(false);
		render(base({ send, visible: true, presetAllowed: false }));
		expect(send).toHaveBeenCalledTimes(1);
		act(() => api.requestCheck!());
		expect(send).toHaveBeenCalledTimes(1);
	});
});

describe("lspRowState 两个面板共用的 LSP 行规则", () => {
	const zhMap = {
		lspStateOn: "已启用",
		lspStateOff: "已关闭",
		lspCheck: "检查依赖",
		lspRecheck: "重新检查",
		lspChecking: "正在检测…",
		lspNotChecked: "未检测",
		lspAvailable: "已发现语言服务器",
		lspMissing: "缺少运行依赖",
		lspCheckFailed: "检测失败",
		lspAvailableCanEnable: "已发现语言服务器，可开启",
		lspAvailableHint: "tip-available",
		lspCheckHint: "tip-check",
		lspSaveFailed: "保存失败，请重试",
		lspPresetBlocked: "当前预设不可用",
	} as Record<string, string>;
	const t = (key: string) => zhMap[key] ?? key;
	const baseLsp = {
		enabled: true,
		presetAllowed: true,
		status: null as "available" | "missing" | "error" | null,
		pending: false,
		onToggle: () => {},
		onCheck: () => {},
	};

	it("开 + 缺少依赖：checked 仍为 true（不回写开关），可关闭，提供重新检查", () => {
		const row = lspRowState({ ...baseLsp, enabled: true, status: "missing" }, t);
		expect(row.checked).toBe(true);
		expect(row.disabled).toBe(false);
		expect(row.subtitle).toBe("已启用 · 缺少运行依赖");
		expect(row.showCheck).toBe(true);
		expect(row.checkLabel).toBe("重新检查");
	});

	it("开 + 未检测/检测中/失败：保持开且可关闭；失败可重试", () => {
		const pending = lspRowState({ ...baseLsp, enabled: true, pending: true }, t);
		expect(pending.checked).toBe(true);
		expect(pending.disabled).toBe(false);
		expect(pending.subtitle).toContain("正在检测…");
		expect(pending.showCheck).toBe(false);
		const failed = lspRowState({ ...baseLsp, enabled: true, status: "error" }, t);
		expect(failed.checked).toBe(true);
		expect(failed.disabled).toBe(false);
		expect(failed.subtitle).toBe("已启用 · 检测失败");
		expect(failed.showCheck).toBe(true);
	});

	it("关 + 未检测：保持关、暂不允许开启，提供检查依赖", () => {
		const row = lspRowState({ ...baseLsp, enabled: false, status: null }, t);
		expect(row.checked).toBe(false);
		expect(row.disabled).toBe(true);
		expect(row.subtitle).toBe("已关闭 · 未检测");
		expect(row.showCheck).toBe(true);
		expect(row.checkLabel).toBe("检查依赖");
	});

	it("关 + 检测中/缺失/失败：暂不允许开启；失败可重试", () => {
		const pending = lspRowState({ ...baseLsp, enabled: false, pending: true }, t);
		expect(pending.disabled).toBe(true);
		expect(pending.showCheck).toBe(false);
		const missing = lspRowState({ ...baseLsp, enabled: false, status: "missing" }, t);
		expect(missing.checked).toBe(false);
		expect(missing.disabled).toBe(true);
		expect(missing.showCheck).toBe(true);
		expect(missing.checkLabel).toBe("重新检查");
	});

	it("关 + 手动检查已发现：保持关但允许主动开启", () => {
		const row = lspRowState({ ...baseLsp, enabled: false, status: "available" }, t);
		expect(row.checked).toBe(false);
		expect(row.disabled).toBe(false);
		expect(row.subtitle).toBe("已关闭 · 已发现语言服务器，可开启");
	});

	it("预设禁止：显示保存值 + 当前预设不可用；已开启仍可关闭，不提供检查", () => {
		const on = lspRowState({ ...baseLsp, enabled: true, presetAllowed: false, status: "missing" }, t);
		expect(on.checked).toBe(true);
		expect(on.disabled).toBe(false);
		expect(on.subtitle).toBe("已启用 · 当前预设不可用");
		expect(on.showCheck).toBe(false);
		const off = lspRowState({ ...baseLsp, enabled: false, presetAllowed: false, status: null }, t);
		expect(off.checked).toBe(false);
		expect(off.disabled).toBe(true);
		expect(off.showCheck).toBe(false);
	});

	it("保存失败提示追加在说明里", () => {
		const row = lspRowState({ ...baseLsp, enabled: true, status: "available", saveError: true }, t);
		expect(row.subtitle).toContain("保存失败，请重试");
	});
});
