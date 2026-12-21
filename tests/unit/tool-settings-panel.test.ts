// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ToolSettingsPanel } from "../../web/src/components/ToolSettingsPanel.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { defaultDisabledAgentTools } from "../../server/tool-manager.js";
import { toggleLspDisabled, type LspSettingInput } from "../../web/src/components/lsp-setting.js";
import type { UiSettingsState } from "../../web/src/types.js";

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

function makeProps(opts: { lsp?: Partial<LspSettingInput>; disabledAgentTools?: string[] } = {}) {
	stubZhStorage();
	const disabledList = opts.disabledAgentTools ?? defaultDisabledAgentTools();
	const settings = {
		disabledAgentTools: disabledList,
		disabledPluginTools: [],
		readDirEnabled: true,
		toolWatchdogTimeoutMs: 1_200_000,
		terminalBash: false,
		terminalBashIdleMs: 15_000,
		terminalBashMaxForegroundMs: 60_000,
		markers: [],
	} as unknown as UiSettingsState;
	const disabledTools = new Set<string>(disabledList);
	const lsp: LspSettingInput = {
		enabled: !disabledTools.has("lsp"),
		presetAllowed: true,
		status: "missing",
		pending: false,
		onToggle: vi.fn(),
		onCheck: vi.fn(),
		...opts.lsp,
	};
	return {
		disabledTools,
		setDisabledAgentTools: vi.fn(),
		toggleAgentTool: vi.fn(),
		isBlockedByPreset: () => false,
		piPresetFiltering: false,
		piPresetName: "",
		blockedPresetCount: 0,
		blockedPluginCount: 0,
		onBackToStandard: vi.fn(),
		settings,
		setPartial: vi.fn(),
		markersEnabled: true,
		markers: [],
		toggleMarker: vi.fn(),
		setMarkersEnabled: vi.fn(),
		pluginsCount: 0,
		pluginToolGroups: [],
		disabledPluginTools: new Set<string>(),
		togglePluginTool: vi.fn(),
		mcpServers: [],
		lsp,
	};
}

function mount(props: ReturnType<typeof makeProps>) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				createElement(ToolSettingsPanel as any, props),
			),
		);
	});
	return container;
}

function findRow(container: HTMLElement, text: string): HTMLElement {
	return Array.from(container.querySelectorAll<HTMLElement>(".set-row")).find((r) => r.textContent?.includes(text))!;
}

afterEach(() => {
	vi.unstubAllGlobals();
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

describe("ToolSettingsPanel（精简工具设置页）", () => {
	it("主页面按功能分组展示中文名称与一行说明，不直接暴露底层英文工具名", () => {
		const props = makeProps();
		const container = mount(props);
		const text = container.textContent ?? "";
		for (const title of [
			"基础能力",
			"开发增强",
			"交互功能",
			"扩展能力",
			"文件读写与命令执行",
			"增强代码编辑",
			"代码智能分析",
			"多代理协作",
			"持久终端",
			"定时任务",
		]) {
			expect(text).toContain(title);
		}
		expect(text).toContain("始终启用");
		expect(text).not.toContain("subagent_spawn");
		expect(text).not.toContain("delegate_task");
		expect(text).not.toContain("terminal_create");
		// 高级管理与执行设置默认折叠
		expect(container.querySelector(".adv-tools")).toBeNull();
	});

	it("配置开、依赖缺失：开关显示开（aria-checked=true）且可以立即关闭", () => {
		const props = makeProps({ lsp: { enabled: true, status: "missing" } });
		const container = mount(props);
		const row = findRow(container, "代码智能分析");
		expect(row.textContent).toContain("已启用 · 缺少运行依赖");
		const sw = row.querySelector<HTMLButtonElement>(".set-switch")!;
		expect(sw.getAttribute("aria-checked")).toBe("true");
		expect(sw.disabled).toBe(false);
		act(() => sw.click());
		expect(props.lsp.onToggle).toHaveBeenCalledTimes(1);
		expect(props.lsp.onToggle).toHaveBeenCalledWith(false);
	});

	it("关闭 + 未检测：保持关、暂不允许开启，提供「检查依赖」按钮", () => {
		const props = makeProps({ lsp: { enabled: false, status: null, pending: false } });
		const container = mount(props);
		const row = findRow(container, "代码智能分析");
		expect(row.textContent).toContain("已关闭 · 未检测");
		const sw = row.querySelector<HTMLButtonElement>(".set-switch")!;
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(sw.disabled).toBe(true);
		const check = row.querySelector<HTMLButtonElement>(".lsp-check-btn")!;
		expect(check.textContent).toBe("检查依赖");
		act(() => check.click());
		expect(props.lsp.onCheck).toHaveBeenCalledTimes(1);
		expect(props.lsp.onToggle).not.toHaveBeenCalled();
	});

	it("关闭 + 手动检查已发现：保持关但允许用户主动开启", () => {
		const props = makeProps({ lsp: { enabled: false, status: "available" } });
		const container = mount(props);
		const row = findRow(container, "代码智能分析");
		expect(row.textContent).toContain("已关闭 · 已发现语言服务器，可开启");
		const sw = row.querySelector<HTMLButtonElement>(".set-switch")!;
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(sw.disabled).toBe(false);
		act(() => sw.click());
		expect(props.lsp.onToggle).toHaveBeenCalledWith(true);
	});

	it("被预设限制：显示保存值并提示当前预设不可用；已开启仍可关闭，不提供检查", () => {
		const props = makeProps({ lsp: { enabled: true, presetAllowed: false, status: null } });
		const container = mount(props);
		const row = findRow(container, "代码智能分析");
		expect(row.textContent).toContain("当前预设不可用");
		const sw = row.querySelector<HTMLButtonElement>(".set-switch")!;
		expect(sw.getAttribute("aria-checked")).toBe("true");
		expect(sw.disabled).toBe(false);
		expect(row.querySelector(".lsp-check-btn")).toBeNull();
		act(() => sw.click());
		expect(props.lsp.onToggle).toHaveBeenCalledWith(false);
	});

	it("主面板与高级管理的 LSP 行使用同一份状态（aria-checked / disabled / 说明一致）", () => {
		const props = makeProps({ lsp: { enabled: true, status: "missing" } });
		const container = mount(props);
		const mainRow = findRow(container, "代码智能分析");
		const mainSwitch = mainRow.querySelector<HTMLButtonElement>(".set-switch")!;
		const mainState = {
			checked: mainSwitch.getAttribute("aria-checked"),
			disabled: mainSwitch.disabled,
			text: mainRow.querySelector(".set-row-desc")?.textContent,
		};
		// 打开高级工具管理 → 代码编辑分组
		const advBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".tool-disclosure")).find((b) =>
			b.textContent?.includes("高级工具管理"),
		)!;
		act(() => advBtn.click());
		const groupHead = Array.from(container.querySelectorAll<HTMLButtonElement>(".adv-tool-group-head")).find((b) =>
			b.textContent?.includes("代码编辑"),
		)!;
		act(() => groupHead.click());
		const list = groupHead.parentElement!.querySelector(".adv-tool-list")!;
		const advRow = Array.from(list.querySelectorAll<HTMLElement>(".set-row")).find((r) =>
			r.textContent?.includes("代码智能分析"),
		)!;
		const advSwitch = advRow.querySelector<HTMLButtonElement>(".set-switch")!;
		expect(advSwitch.getAttribute("aria-checked")).toBe(mainState.checked);
		expect(advSwitch.disabled).toBe(mainState.disabled);
		expect(advRow.querySelector(".set-row-desc")?.textContent).toContain("已启用 · 缺少运行依赖");
		act(() => advSwitch.click());
		expect(props.lsp.onToggle).toHaveBeenCalledTimes(1);
		expect(props.lsp.onToggle).toHaveBeenCalledWith(false);
	});

	it("切换 LSP 只增删 lsp 一项，保留其他工具配置且不产生重复", () => {
		expect(toggleLspDisabled(["patch", "skill"], false)).toEqual(["patch", "skill", "lsp"]);
		expect(toggleLspDisabled(["patch", "lsp"], false)).toEqual(["patch", "lsp"]);
		expect(toggleLspDisabled(["patch", "lsp", "skill"], true)).toEqual(["patch", "skill"]);
		expect(toggleLspDisabled([], true)).toEqual([]);
	});

	it("点击功能开关整组切换底层工具（写入同一份 disabledAgentTools）", () => {
		const props = makeProps();
		const container = mount(props);
		const subagentRow = findRow(container, "多代理协作");
		const sw = subagentRow.querySelector<HTMLButtonElement>(".set-switch")!;
		expect(sw.getAttribute("aria-checked")).toBe("false");
		act(() => sw.click());
		const next = (props.setDisabledAgentTools as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[];
		expect(next).not.toContain("subagent_spawn");
		expect(next).not.toContain("delegate_task");
		expect(next).not.toContain("claim_files");
	});

	it("展开高级工具管理：分组计数、中文工具名 + 英文工具名，可单项开关", () => {
		const props = makeProps();
		const container = mount(props);
		const advBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".tool-disclosure")).find((b) =>
			b.textContent?.includes("高级工具管理"),
		)!;
		act(() => advBtn.click());
		expect(container.querySelector(".adv-tools")).toBeTruthy();
		const head = Array.from(container.querySelectorAll<HTMLButtonElement>(".adv-tool-group-head")).find((b) =>
			b.textContent?.includes("多代理协作"),
		)!;
		expect(head.textContent).toContain("0/10");
		act(() => head.click());
		const list = head.parentElement!.querySelector(".adv-tool-list")!;
		expect(list.textContent).toContain("创建子代理");
		expect(list.textContent).toContain("subagent_spawn");
		expect(list.textContent).toContain("文件认领");
		expect(list.textContent).toContain("claim_files");
		const firstSwitch = list.querySelector<HTMLButtonElement>(".set-switch")!;
		act(() => firstSwitch.click());
		expect(props.toggleAgentTool).toHaveBeenCalledWith("subagent_spawn");
	});

	it("恢复默认设置需要二次确认，确认后应用精简默认名单", () => {
		const props = makeProps();
		const container = mount(props);
		act(() => container.querySelector<HTMLButtonElement>(".tool-reset-btn")!.click());
		expect(document.querySelector(".confirm-dialog")).toBeTruthy();
		expect(props.setDisabledAgentTools).not.toHaveBeenCalled();
		act(() => document.querySelector<HTMLButtonElement>(".confirm-dialog .btn.primary")!.click());
		expect(props.setDisabledAgentTools).toHaveBeenCalledWith(defaultDisabledAgentTools());
	});

	it("工具执行设置与持久终端详细设置收进折叠区", () => {
		const props = makeProps();
		const container = mount(props);
		const execBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".tool-disclosure")).find((b) =>
			b.textContent?.includes("工具执行设置"),
		)!;
		expect(container.querySelector("#tool-watchdog-timeout")).toBeNull();
		act(() => execBtn.click());
		expect(container.querySelector("#tool-watchdog-timeout")).toBeTruthy();
		expect(container.textContent).toContain("读目录");
	});
});
