/**
 * 探测入口门控：设置推送/读取/写入与工具门控都不应触发 LSP 探测（0 次文件查询）。
 */
import { describe, expect, it } from "vitest";
import { SettingsService, type SettingsHost } from "../../server/settings-service.js";
import type { ClientStateStore } from "../../server/client-state.js";
import { lspProbeCount, resetLspProbeCount } from "../../server/lsp-tool.js";
import { applyAgentToolsGating, defaultDisabledAgentTools } from "../../server/tool-manager.js";

function makeHost(): SettingsHost & { emitted: unknown[] } {
	const emitted: unknown[] = [];
	const settings = {
		promptMode: "append",
		customSystemPrompt: "",
		promptTemplate: "",
		promptOverrides: {},
		disabledSkills: [],
		disabledExtensions: [],
		disabledAgentTools: defaultDisabledAgentTools(),
		disabledPluginTools: [],
		terminalToolsEnabled: false,
		terminalBash: false,
		terminalBashIdleMs: 15_000,
		terminalBashMaxForegroundMs: 60_000,
		toolWatchdogTimeoutMs: 1_200_000,
		readDirEnabled: true,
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
	};
	return {
		clientId: "test-client",
		stateStore: {
			getSettings: () => ({ ...settings, disabledAgentTools: [...settings.disabledAgentTools] }),
			saveSettings: () => {},
			getPresets: () => [],
			getQuickPhrasesSeeded: () => false,
			getMarkerSettings: () => ({ markersEnabled: true, disabledMarkers: [] }),
			saveMarkerSettings: () => {},
		} as unknown as ClientStateStore,
		emit: (m: unknown) => {
			emitted.push(m);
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
		applyToolGating: () => {},
		promptSnapshot: () => ({ full: "", texts: {}, toolsSchema: "" }),
		emitted,
	} as unknown as SettingsHost & { emitted: unknown[] };
}

const templates = { list: () => [] } as unknown as import("../../server/subagent-templates.js").SubagentTemplatesStore;

describe("LSP 0 探测门控", () => {
	it("设置推送 / 读取 / 写入均不触发 LSP 探测，且 settings_state 不含派生字段", async () => {
		resetLspProbeCount();
		const host = makeHost();
		const svc = new SettingsService(host, templates);
		svc.push();
		const pushed = host.emitted.find((m) => (m as { type?: string }).type === "settings_state") as
			{ settings: Record<string, unknown> } | undefined;
		expect(pushed).toBeTruthy();
		expect("lspAvailable" in (pushed!.settings ?? {})).toBe(false);
		await svc.set({ disabledAgentTools: defaultDisabledAgentTools() });
		await svc.set({ disabledAgentTools: [...defaultDisabledAgentTools(), "lsp"] });
		await svc.set({ readDirEnabled: false });
		expect(lspProbeCount()).toBe(0);
	});

	it("工具门控（禁用/启用两种配置）不触发 LSP 探测", () => {
		resetLspProbeCount();
		let names: string[] = ["read", "bash", "lsp", "patch"];
		const session = {
			getActiveToolNames: () => [...names],
			setActiveToolsByName: (next: string[]) => {
				names = [...next];
			},
		};
		applyAgentToolsGating(session, defaultDisabledAgentTools(), "standard");
		expect(names).toContain("lsp"); // 默认开启：只按配置，不看本机是否安装依赖
		applyAgentToolsGating(session, [...defaultDisabledAgentTools(), "lsp"], "standard");
		expect(names).not.toContain("lsp");
		applyAgentToolsGating(session, defaultDisabledAgentTools(), "minimal");
		expect(names).not.toContain("lsp"); // 预设禁止
		expect(lspProbeCount()).toBe(0);
	});
});
