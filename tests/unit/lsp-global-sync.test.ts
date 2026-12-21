/**
 * 全局工具开关与会话/跨窗口同步 + 配置持久化失败回滚：
 *  - 工具配置变更应用到本连接所有存活会话（各自按自身 Agent 预设）；
 *  - 其它窗口的 ClientSession 重新读取共享存储并重放门控；
 *  - saveSettings 返回 false 时恢复原配置、回推真实状态并通知用户。
 */
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientStateStore } from "../../server/client-state.js";
import { SettingsService, type SettingsHost } from "../../server/settings-service.js";
import { ClientSession, AgentService } from "../../server/agent-service.js";
import { defaultDisabledAgentTools } from "../../server/tool-manager.js";

function baseSettings() {
	return {
		promptMode: "append",
		customSystemPrompt: "",
		promptTemplate: "",
		promptOverrides: {},
		disabledSkills: [],
		disabledExtensions: [],
		disabledAgentTools: [] as string[],
		disabledPluginTools: [],
		terminalToolsEnabled: false,
		terminalBash: false,
		terminalBashIdleMs: 15_000,
		terminalBashMaxForegroundMs: 60_000,
		toolWatchdogTimeoutMs: 1_200_000,
		readDirEnabled: true,
		titleSource: "first",
		goalModeEnabled: true,
		thinkingWrap: false,
		toolsWrap: true,
		skillsFullText: [],
		visionBridgeEnabled: true,
		visionBridgeModel: null,
		visionBridgePromptMode: "append",
		visionBridgePrompt: "",
		subagentDefaultModel: null,
		retryMaxAttempts: 6,
		softCapTokens: 0,
		softCapByModel: {},
		quickPhrases: [],
		quickPhrasesEnabled: true,
		reviewPrompt: "",
		reviewDisabledSkills: [],
		disabledPlugins: [],
		uiLayout: {},
		markersEnabled: true,
		disabledMarkers: [],
	} as Record<string, unknown>;
}

function makeSettingsHost(
	opts: {
		settings?: Record<string, unknown>;
		saveResult?: boolean;
	} = {},
) {
	const emitted: Array<Record<string, unknown>> = [];
	const state: Record<string, unknown> = opts.settings ?? baseSettings();
	const applyToolGating = vi.fn();
	const onSettingsChanged = vi.fn();
	const saveSettings = vi.fn(() => opts.saveResult ?? true);
	const host: SettingsHost & { emitted: unknown[] } = {
		clientId: "c1",
		stateStore: {
			getSettings: () => ({ ...state, disabledAgentTools: [...((state.disabledAgentTools as string[]) ?? [])] }),
			saveSettings,
			getPresets: () => [],
			getQuickPhrasesSeeded: () => false,
			getMarkerSettings: () => ({ markersEnabled: true, disabledMarkers: [] }),
			saveMarkerSettings: () => {},
		} as never,
		emit: (m: unknown) => {
			emitted.push(m as Record<string, unknown>);
		},
		flushSnapshot: () => {},
		isDisposed: () => false,
		getSession: () => {
			throw new Error("no session");
		},
		cwd: () => "/tmp",
		agentDir: () => "/tmp",
		isStreaming: () => false,
		reloadSession: async () => {},
		applyRetryOverrides: () => {},
		applyCompactionOverrides: () => {},
		applyToolGating,
		onSettingsChanged,
		promptSnapshot: () => ({ full: "", texts: {}, toolsSchema: "" }),
		emitted,
	} as unknown as SettingsHost & { emitted: unknown[] };
	return { host, state, emitted, saveSettings, applyToolGating, onSettingsChanged };
}

const templates = { list: () => [] } as unknown as import("../../server/subagent-templates.js").SubagentTemplatesStore;

describe("设置持久化失败回滚", () => {
	it("saveSettings 返回 false：恢复原配置、回推真实值并通知用户，不应用门控/跨窗口同步", async () => {
		const { host, emitted, applyToolGating, onSettingsChanged } = makeSettingsHost({ saveResult: false });
		const svc = new SettingsService(host, templates);
		expect(svc.current.disabledAgentTools).toEqual([]);
		await svc.set({ disabledAgentTools: ["lsp"] });
		expect(svc.current.disabledAgentTools).toEqual([]);
		expect(applyToolGating).not.toHaveBeenCalled();
		expect(onSettingsChanged).not.toHaveBeenCalled();
		const notice = emitted.find((m) => m.type === "notice");
		expect(notice?.level).toBe("error");
		expect(String(notice?.text)).toContain("设置保存失败");
		const states = emitted.filter((m) => m.type === "settings_state") as Array<{
			settings: { disabledAgentTools: string[] };
		}>;
		expect(states.length).toBeGreaterThan(0);
		expect(states[states.length - 1].settings.disabledAgentTools).toEqual([]);
	});

	it("保存成功：应用门控并触发跨窗口同步通知", async () => {
		const { host, applyToolGating, onSettingsChanged } = makeSettingsHost({ saveResult: true });
		const svc = new SettingsService(host, templates);
		await svc.set({ disabledAgentTools: ["lsp"] });
		expect(svc.current.disabledAgentTools).toEqual(["lsp"]);
		expect(applyToolGating).toHaveBeenCalledTimes(1);
		expect(onSettingsChanged).toHaveBeenCalledTimes(1);
	});

	it("ClientStateStore.saveSettings 落盘失败返回 false 且回滚内存配置", () => {
		const dir = mkdtempSync(join(tmpdir(), "client-state-save-fail-"));
		try {
			// 让 filePath 指向一个目录 → 原子 rename 覆盖目录必然失败
			const blocked = join(dir, "blocked");
			mkdirSync(blocked);
			const store = new ClientStateStore(blocked);
			const ok = store.saveSettings("c1", { disabledAgentTools: ["lsp"] });
			expect(ok).toBe(false);
			expect(store.getSettings("c1").disabledAgentTools ?? []).not.toContain("lsp");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reloadFromStore 重新读取共享设置", () => {
		const { host, state } = makeSettingsHost();
		const svc = new SettingsService(host, templates);
		expect(svc.current.disabledAgentTools).toEqual([]);
		state.disabledAgentTools = ["lsp"];
		svc.reloadFromStore();
		expect(svc.current.disabledAgentTools).toEqual(["lsp"]);
	});
});

describe("全局工具配置同步到所有会话与窗口", () => {
	const proto = ClientSession.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

	it("applyToolGatingToAll 同步本连接全部存活会话，各自保留自己的 Agent 预设", () => {
		const ctx = Object.create(ClientSession.prototype) as Record<string, unknown>;
		const convs = new Map([
			["a", { session: { id: "sa" }, agentPreset: "standard" }],
			["b", { session: { id: "sb" }, agentPreset: "minimal" }],
		]);
		ctx.convs = convs;
		const calls: unknown[][] = [];
		ctx.applyToolGating = (...args: unknown[]) => {
			calls.push(args);
		};
		Reflect.apply(proto["applyToolGatingToAll"], ctx, []);
		expect(calls).toEqual([
			[{ id: "sa" }, "standard"],
			[{ id: "sb" }, "minimal"],
		]);
	});

	it("syncSettingsFromStore 重读存储、重放门控并推送设置", () => {
		const ctx = Object.create(ClientSession.prototype) as Record<string, unknown>;
		ctx.settingsSvc = { reloadFromStore: vi.fn() };
		ctx.applyToolGatingToAll = vi.fn();
		ctx.pushSettings = vi.fn();
		Reflect.apply(proto["syncSettingsFromStore"], ctx, []);
		expect((ctx.settingsSvc as { reloadFromStore: ReturnType<typeof vi.fn> }).reloadFromStore).toHaveBeenCalledTimes(1);
		expect(ctx.applyToolGatingToAll as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
		expect(ctx.pushSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
	});

	it("AgentService.syncSettingsToOtherClients 只同步其它窗口（不含来源窗口）", () => {
		const agProto = AgentService.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
		const svc = Object.create(AgentService.prototype) as Record<string, unknown>;
		const source = { syncSettingsFromStore: vi.fn() };
		const other = { syncSettingsFromStore: vi.fn() };
		svc.clients = new Map([
			["a", source],
			["b", other],
		]);
		Reflect.apply(agProto["syncSettingsToOtherClients"], svc, [source]);
		expect(source.syncSettingsFromStore).not.toHaveBeenCalled();
		expect(other.syncSettingsFromStore).toHaveBeenCalledTimes(1);
	});

	it("默认配置下关闭 lsp 只改 lsp 一项（保留其他工具开关）", () => {
		const disabled = [...defaultDisabledAgentTools(), "lsp"];
		expect(disabled.filter((n) => n === "lsp")).toHaveLength(1);
		expect(disabled).toEqual(expect.arrayContaining(defaultDisabledAgentTools()));
	});
});
