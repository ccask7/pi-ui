/**
 * 设置「工具」页覆盖率守卫（精简版）：功能分组覆盖全部可开关工具和常驻基础工具，
 * 主页面由 AGENT_TOOL_FEATURES 循环渲染，高级管理里每个工具都有中文名（toolName* key）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AGENT_TOOL_CATALOG,
	AGENT_TOOL_FEATURES,
	BASIC_TOOL_NAMES,
	defaultDisabledAgentTools,
	featureSwitchState,
	setFeatureEnabled,
} from "../../server/tool-manager.js";
import { zh } from "../../web/src/i18n.js";

const PANEL_SRC = readFileSync(
	join(__dirname, "..", "..", "web", "src", "components", "ToolSettingsPanel.tsx"),
	"utf8",
);
const ADV_SRC = readFileSync(
	join(__dirname, "..", "..", "web", "src", "components", "AdvancedToolSettings.tsx"),
	"utf8",
);

describe("设置「工具」页覆盖率（功能分组）", () => {
	it("功能分组覆盖全部可开关工具 + 常驻基础工具，且不重复", () => {
		const covered: string[] = [];
		for (const f of AGENT_TOOL_FEATURES) covered.push(...f.tools);
		expect(new Set(covered).size).toBe(covered.length);
		const catalogNames = AGENT_TOOL_CATALOG.map((t) => t.name).sort();
		const featureNames = covered.filter((n) => catalogNames.includes(n)).sort();
		expect(featureNames).toEqual(catalogNames);
		for (const n of BASIC_TOOL_NAMES) expect(covered).toContain(n);
	});

	it("每个功能分组的 labelKey / descriptionKey 都在 zh 文案表里", () => {
		const zhKeys = new Set(Object.keys(zh));
		const bad: string[] = [];
		for (const f of AGENT_TOOL_FEATURES) {
			if (!zhKeys.has(f.labelKey)) bad.push(`${f.id}.labelKey=${f.labelKey}`);
			if (!zhKeys.has(f.descriptionKey)) bad.push(`${f.id}.descriptionKey=${f.descriptionKey}`);
		}
		expect(bad).toEqual([]);
	});

	it("新用户默认：5 个可开关功能开启 + 4 个常驻 = 9 个工具", () => {
		const disabled = defaultDisabledAgentTools();
		const enabledCatalog = AGENT_TOOL_CATALOG.filter((t) => !disabled.includes(t.name)).map((t) => t.name);
		expect(enabledCatalog.sort()).toEqual(["ask_user_question", "lsp", "patch", "plan_update", "present_files"].sort());
		expect(BASIC_TOOL_NAMES.length + enabledCatalog.length).toBe(9);
	});

	it("功能分组开关：开/关/部分开启（同一份 disabledAgentTools）", () => {
		const subagent = AGENT_TOOL_FEATURES.find((f) => f.id === "subagent")!;
		expect(subagent.tools).toHaveLength(10);
		const offAll = defaultDisabledAgentTools();
		expect(featureSwitchState(offAll, "subagent")).toBe("off");
		const onAll = setFeatureEnabled(offAll, "subagent", true);
		expect(featureSwitchState(onAll, "subagent")).toBe("on");
		const partial = setFeatureEnabled(onAll, "patch", false);
		expect(featureSwitchState(partial, "subagent")).toBe("on");
		const partialSub = offAll.filter((n) => n !== subagent.tools[0]);
		expect(featureSwitchState(partialSub, "subagent")).toBe("partial");
		expect(setFeatureEnabled(offAll, "basic", true)).toEqual(offAll);
	});

	it("主页面按功能目录循环渲染；高级管理为每个工具提供中文名 key", () => {
		expect(PANEL_SRC).toContain("AGENT_TOOL_FEATURES.filter((f) => f.section === section).map");
		expect(PANEL_SRC).toContain("featureSwitchState");
		expect(PANEL_SRC).toContain("setFeatureEnabled");
		expect(PANEL_SRC).toContain("resetAgentToolsToDefault");
		expect(ADV_SRC).toContain("AGENT_TOOL_CATALOG");
		const zhKeys = new Set(Object.keys(zh));
		for (const tool of AGENT_TOOL_CATALOG) {
			expect(ADV_SRC, `高级管理缺 ${tool.name} 的中文名`).toContain(tool.name);
		}
		expect(zhKeys.has("toolNameRead")).toBe(true);
		expect(zhKeys.has("toolFeaturePatch")).toBe(true);
		expect(zhKeys.has("settingsSessionBehavior")).toBe(true);
	});

	it("工具描述：指定工具的中文名/用途文案存在", () => {
		for (const key of [
			"toolNameClaimFiles",
			"toolNameDelegateTask",
			"toolNameCompactContext",
			"toolNameEditSoft",
			"toolNamePresent",
			"toolNameEval",
		]) {
			expect((zh as Record<string, string>)[key]).toBeTruthy();
		}
	});
});
