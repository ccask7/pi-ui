// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ChatInput } from "../../web/src/components/ChatInput.js";
import { ComposerPlusMenu } from "../../web/src/components/ComposerPlusMenu.js";
import { ComposerMode } from "../../web/src/components/ComposerMode.js";
import { ModelThinking } from "../../web/src/components/ModelThinking.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { LanguageProvider, zh } from "../../web/src/i18n.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { resetUsageStats } from "../../web/src/usage-stats.js";
import { resetStreamRate } from "../../web/src/stream-rate.js";
import { buildUiSlots, type UiSlotEntry } from "../../web/src/ui-slots.js";
import type { UiPluginInfo } from "../../server/protocol.js";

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

function render(node: React.ReactElement) {
	stubZhStorage();
	// jsdom 没有 scrollIntoView（模型菜单打开时会滚动到当前模型）
	Element.prototype.scrollIntoView = () => {};
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, node));
	});
	return container;
}

function resetRoot() {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
}

const MODEL_STATE = {
	model: { id: "gpt-5.5", name: "GPT-5.5", provider: "openai", vision: false },
	thinkingLevel: "high",
	availableThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
};

const MODELS = [
	{ id: "openai/gpt-5.5", name: "GPT-5.5", provider: "openai", reasoning: true, vision: false },
	{ id: "openai/gpt-4o", name: "GPT-4o", provider: "openai", reasoning: false, vision: true },
];

const PERM_OPTIONS = [
	{ value: "read-only", name: "仅可查看" },
	{ value: "workspace-write-never", name: "工作区内修改" },
	{ value: "danger-full-access", name: "完全权限" },
];

afterEach(() => {
	vi.unstubAllGlobals();
	resetAppGlobals();
	resetUsageStats();
	resetStreamRate();
	resetRoot();
});

function defaultSlots() {
	return buildUiSlots([], {
		locale: "zh",
		t: (key) => (zh as Record<string, string>)[key] ?? key,
	});
}

interface MountOptions {
	slots?: ReturnType<typeof buildUiSlots>;
	composerActions?: UiSlotEntry[];
	composerLeading?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	streaming?: boolean;
	send?: (msg: unknown) => boolean;
	onSent?: () => void;
}

function mountChatInput(opts: MountOptions = {}) {
	setAppGlobals({ ready: true, status: "open" });
	setAppSend((opts.send ?? (() => true)) as never);
	const slots = opts.slots ?? defaultSlots();
	return render(
		createElement(TemplateProvider, {
			currentModelId: null,
			children: createElement(ChatInput, {
				composerLeading: opts.composerLeading ?? slots["composer.leading"],
				composerActions: opts.composerActions ?? slots["composer.actions"],
				onUiAction: opts.onUiAction ?? (() => {}),
				streaming: opts.streaming ?? false,
				messages: [],
				slashCommands: [],
				modelState: MODEL_STATE,
				models: MODELS,
				modelsLoading: false,
				attachments: [],
				onRemoveAttachment: () => {},
				onAddImageFiles: () => {},
				onAddLocalFiles: () => {},
				onNotice: () => {},
				onSent: opts.onSent ?? (() => {}),
				onManageModels: () => {},
				providerKeys: {},
				quickPhrases: [],
				quickPhrasesEnabled: false,
				permCurrent: "workspace-write-never",
				permOptions: PERM_OPTIONS,
				permDefault: "workspace-write-never",
				currentPreset: { id: "standard", name: "标准", locked: false },
				agentPresets: [
					{ id: "standard", trust: "system", isDefault: true, name: "标准", description: "默认模式", order: 1 },
				],
				presetDefault: "standard",
				presetBlank: true,
			}),
		}),
	);
}

function typeText(container: HTMLElement, value: string) {
	const ta = container.querySelector("textarea") as HTMLTextAreaElement;
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
	act(() => {
		setter.call(ta, value);
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function pressEnter(container: HTMLElement) {
	const ta = container.querySelector("textarea") as HTMLTextAreaElement;
	act(() => {
		ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	});
}

describe("极简输入框工具栏", () => {
	it("默认合并为：＋ 菜单、模型+思考、权限盾牌、用量环与发送键", () => {
		const container = mountChatInput();
		expect(container.querySelector(".composer-plus-btn")).toBeTruthy();
		expect(container.querySelector(".composer-model-btn")?.textContent).toContain("GPT-5.5");
		expect(container.querySelector(".composer-model-btn")?.textContent).toContain("高");
		expect(container.querySelector(".composer-mode-btn")).toBeTruthy();
		expect(container.querySelector(".usage-ring")).toBeTruthy();
		expect(container.querySelector(".btn.send")).toBeTruthy();
		// 旧的独立按钮默认不再出现
		expect(container.querySelector(".btn.attach-img")).toBeNull();
		expect(container.querySelector(".btn.tpl-open")).toBeNull();
		expect(container.querySelector(".composer-tools")).toBeTruthy();
	});

	it("＋ 菜单：附件与提示词模板；无插件时隐藏插件分组", () => {
		const container = mountChatInput();
		act(() => container.querySelector<HTMLButtonElement>(".composer-plus-btn")!.click());
		const menu = container.querySelector(".dd-menu-plus")!;
		expect(menu.textContent).toContain("添加文件");
		expect(menu.textContent).toContain("提示词模板");
		expect(menu.textContent).not.toContain("插件工具");
		expect(menu.querySelector(".dd-plus-plugins")).toBeNull();
	});

	it("＋ 菜单：有插件时显示插件分组，展开后保留插件顺序并可触发动作", () => {
		const onPluginAction = vi.fn();
		const plugins = [
			{ id: "p:mic", source: "plugin:p", slot: "composer.actions", label: "语音", icon: "mic", kind: "action" },
			{ id: "p:cam", source: "plugin:p", slot: "composer.actions", label: "摄像头", icon: "camera", kind: "action" },
		] as unknown as UiSlotEntry[];
		const container = render(
			createElement(ComposerPlusMenu, {
				showFile: true,
				showTemplates: true,
				onPickFile: () => {},
				onPickTemplates: () => {},
				plugins,
				onPluginAction,
			}),
		);
		act(() => container.querySelector<HTMLButtonElement>(".composer-plus-btn")!.click());
		act(() => container.querySelector<HTMLButtonElement>(".dd-plus-plugins")!.click());
		const items = Array.from(container.querySelectorAll(".dd-plus-submenu .dd-plus-item"));
		expect(items.map((el) => el.textContent)).toEqual(["语音", "摄像头"]);
		act(() => (items[0] as HTMLButtonElement).click());
		expect(onPluginAction).toHaveBeenCalledWith(plugins[0]);
	});

	it("模型+思考合并菜单：含模型列表与思考强度分段", () => {
		const container = render(
			createElement(ModelThinking, {
				mergeThinking: true,
				state: MODEL_STATE,
				models: MODELS,
				modelsLoading: false,
				onManageModels: () => {},
				providerKeys: {},
			}),
		);
		act(() => container.querySelector<HTMLButtonElement>(".composer-model-btn")!.click());
		expect(container.querySelector(".dd-thinking")).toBeTruthy();
		const opts = Array.from(container.querySelectorAll<HTMLButtonElement>(".dd-thinking-opt"));
		// 全部档位都列出，当前模型不支持的档位禁用（只显示支持等级语义）
		expect(opts.map((el) => el.textContent)).toEqual(["关闭", "极简", "低", "中", "高", "极高", "最大"]);
		expect(opts.find((el) => el.textContent === "高")?.classList.contains("active")).toBe(true);
		expect(opts.find((el) => el.textContent === "极简")?.disabled).toBe(true);
		expect(opts.find((el) => el.textContent === "最大")?.disabled).toBe(true);
		expect(opts.find((el) => el.textContent === "低")?.disabled).toBe(false);
	});

	it("模型+思考合并菜单：不支持思考强度的模型隐藏思考段", () => {
		const container = render(
			createElement(ModelThinking, {
				mergeThinking: true,
				state: {
					model: { id: "gpt-4o", name: "GPT-4o", provider: "openai", vision: true },
					thinkingLevel: "off",
					availableThinkingLevels: [],
				},
				models: MODELS,
				modelsLoading: false,
				onManageModels: () => {},
				providerKeys: {},
			}),
		);
		expect(container.querySelector(".chip-thinking-sub")).toBeNull();
		act(() => container.querySelector<HTMLButtonElement>(".composer-model-btn")!.click());
		expect(container.querySelector(".dd-thinking")).toBeNull();
	});

	it("权限盾牌三态：默认灰盾 / 受限锁定 / 完全访问橙色 + 文字，菜单含两段", () => {
		const container = render(
			createElement(ComposerMode, {
				current: "workspace-write-never",
				options: PERM_OPTIONS,
				defaultPreset: "workspace-write-never",
				conversationId: "c1",
				includePresets: true,
				preset: { id: "standard", name: "标准", locked: false },
				presets: [
					{ id: "standard", trust: "system", isDefault: true, name: "标准", description: "默认模式", order: 1 },
				],
				presetDefault: "standard",
				blank: true,
			}),
		);
		expect(container.querySelector(".composer-mode-btn")?.classList.contains("default")).toBe(true);
		expect(container.querySelector(".composer-mode-tag")).toBeNull();
		act(() => container.querySelector<HTMLButtonElement>(".composer-mode-btn")!.click());
		const menu = container.querySelector(".dd-menu-mode")!;
		expect(menu.textContent).toContain("权限模式");
		expect(menu.textContent).toContain("智能体模式");
		resetRoot();

		const restricted = render(
			createElement(ComposerMode, {
				current: "read-only",
				options: PERM_OPTIONS,
				defaultPreset: "workspace-write-never",
				conversationId: "c1",
				includePresets: false,
				preset: null,
				presets: [],
				presetDefault: "standard",
				blank: true,
			}),
		);
		expect(restricted.querySelector(".composer-mode-btn")?.classList.contains("restricted")).toBe(true);
		resetRoot();

		const full = render(
			createElement(ComposerMode, {
				current: "danger-full-access",
				options: PERM_OPTIONS,
				defaultPreset: "workspace-write-never",
				conversationId: "c1",
				includePresets: false,
				preset: null,
				presets: [],
				presetDefault: "standard",
				blank: true,
			}),
		);
		expect(full.querySelector(".composer-mode-btn")?.classList.contains("full")).toBe(true);
		expect(full.querySelector(".composer-mode-tag")?.textContent).toBe("完全权限");
	});

	it("权限盾牌：切到完全访问仍走二次确认", () => {
		const sent: unknown[] = [];
		setAppSend((msg) => {
			sent.push(msg);
			return true;
		});
		const container = render(
			createElement(ComposerMode, {
				current: "workspace-write-never",
				options: PERM_OPTIONS,
				defaultPreset: "workspace-write-never",
				conversationId: "c1",
				includePresets: false,
				preset: null,
				presets: [],
				presetDefault: "standard",
				blank: true,
			}),
		);
		act(() => container.querySelector<HTMLButtonElement>(".composer-mode-btn")!.click());
		const item = Array.from(container.querySelectorAll<HTMLButtonElement>(".dd-menu-mode .dd-item")).find((el) =>
			el.textContent?.includes("完全权限"),
		)!;
		act(() => item.click());
		expect(sent.some((m: any) => m.type === "permission_set")).toBe(false);
		expect(document.querySelector(".confirm-dialog")).toBeTruthy();
		act(() => document.querySelector<HTMLButtonElement>(".confirm-dialog .btn.danger")!.click());
		expect(sent).toContainEqual({ type: "permission_set", preset: "danger-full-access" });
	});

	it("既不支持权限也不支持模式时盾牌自动隐藏", () => {
		const container = render(
			createElement(ComposerMode, {
				current: null,
				options: [],
				defaultPreset: "",
				conversationId: "c1",
				includePresets: true,
				preset: null,
				presets: [],
				presetDefault: "",
				blank: true,
			}),
		);
		expect(container.querySelector(".composer-mode-btn")).toBeNull();
	});
});

describe("生产 uiSlots 配置下的输入框工具栏", () => {
	const pluginWithComposer = {
		id: "p",
		name: "P",
		hasClient: true,
		ui: {
			items: [
				{ id: "lead", slot: "composer.leading", label: "前置", order: 5 },
				{ id: "start-a", slot: "composer.actions", label: "起始A", order: 40 },
				{ id: "start-b", slot: "composer.actions", label: "起始B", order: 50 },
				{
					id: "select",
					slot: "composer.actions",
					label: "模式",
					kind: "select",
					order: 60,
					options: [
						{ value: "x", label: "X" },
						{ value: "y", label: "Y" },
					],
				},
				{ id: "center", slot: "composer.actions", label: "居中", align: "center", order: 70 },
				{ id: "end", slot: "composer.actions", label: "末尾", align: "end", order: 90 },
			],
			arrange: [],
		},
	} as unknown as UiPluginInfo;

	it("扩展动作：前置/start/center/end 的顺序、菜单入口与回调各触发一次", () => {
		const slots = buildUiSlots([pluginWithComposer], {
			locale: "zh",
			t: (key) => (zh as Record<string, string>)[key] ?? key,
		});
		const onUiAction = vi.fn();
		const container = mountChatInput({ slots, onUiAction });
		const left = container.querySelector(".composer-tools-left")!;
		const leading = left.querySelector<HTMLButtonElement>('.composer-plugin-action[title="前置"]')!;
		const plus = left.querySelector<HTMLButtonElement>(".composer-plus-btn")!;
		const select = left.querySelector<HTMLSelectElement>(".composer-plugin-select")!;
		const model = left.querySelector<HTMLButtonElement>(".composer-model-btn")!;
		const mode = left.querySelector<HTMLButtonElement>(".composer-mode-btn")!;
		expect(leading && plus && select && model && mode).toBeTruthy();
		expect(select.getAttribute("aria-label")).toBe("模式");
		expect(leading.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(plus.compareDocumentPosition(select) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(select.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(model.compareDocumentPosition(mode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(container.querySelectorAll(".composer-tools-center .composer-plugin-action")).toHaveLength(1);
		expect(
			Array.from(container.querySelectorAll(".composer-tools-right .composer-plugin-action")).map((el) =>
				el.getAttribute("title"),
			),
		).toEqual(["末尾"]);

		act(() => leading.click());
		act(() => plus.click());
		const plusMenu = container.querySelector(".dd-menu-plus")!;
		act(() => plusMenu.querySelector<HTMLButtonElement>(".dd-plus-plugins")!.click());
		const plusItems = Array.from(plusMenu.querySelectorAll<HTMLButtonElement>(".dd-plus-submenu .dd-plus-item"));
		expect(plusItems.map((el) => el.textContent?.trim())).toEqual(["起始A", "起始B"]);
		act(() => plusItems[0]!.click());
		act(() => {
			select.value = "y";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		act(() => container.querySelector<HTMLButtonElement>(".composer-tools-center .composer-plugin-action")!.click());
		act(() => container.querySelector<HTMLButtonElement>(".composer-tools-right .composer-plugin-action")!.click());

		expect(onUiAction.mock.calls.map(([entry, value]) => [entry.id, value])).toEqual([
			["p:lead", undefined],
			["p:start-a", undefined],
			["p:select", "y"],
			["p:center", undefined],
			["p:end", undefined],
		]);
	});

	it("自定义布局：上传/模板/思考/预设拆开可恢复，隐藏加号时插件 action 回到行内", () => {
		const slots = buildUiSlots([pluginWithComposer], {
			locale: "zh",
			t: (key) => (zh as Record<string, string>)[key] ?? key,
			layout: {
				hidden: ["host:composer-plus"],
				shown: ["host:composer-upload", "host:composer-templates", "host:composer-thinking", "host:composer-preset"],
			},
		});
		const container = mountChatInput({ slots });
		expect(container.querySelector(".composer-plus-btn")).toBeNull();
		expect(container.querySelector(".btn.attach-img")).toBeTruthy();
		expect(container.querySelector(".btn.tpl-open")).toBeTruthy();
		const presetTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>(".composer-tools-left button")).find(
			(b) => b.textContent?.includes("标准"),
		);
		expect(presetTrigger).toBeTruthy();
		// 权限盾牌拆出智能体模式后不再包含预设段；单独预设按钮已渲染
		act(() => container.querySelector<HTMLButtonElement>(".composer-mode-btn")!.click());
		expect(container.querySelector(".dd-menu-mode")?.textContent).toContain("权限模式");
		expect(container.querySelector(".dd-menu-mode")?.textContent).not.toContain("智能体模式");
		act(() => {
			document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		});
		// 合并思考拆开后，模型菜单不再带思考段；独立思考按钮可打开档位菜单
		expect(container.querySelector(".composer-model-btn")).toBeNull();
		const modelTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>(".composer-tools-left button")).find(
			(b) => b.textContent?.includes("GPT-5.5"),
		)!;
		expect(modelTrigger).toBeTruthy();
		const thinkingTrigger = Array.from(
			container.querySelectorAll<HTMLButtonElement>(".composer-tools-left button"),
		).find((b) => b.textContent?.includes("思考：高"))!;
		expect(thinkingTrigger).toBeTruthy();
		act(() => thinkingTrigger.click());
		expect(container.querySelector(".dd-menu")?.textContent).toContain("思考强度");
		expect(container.querySelector(".dd-menu")?.textContent).toContain("高");
		act(() => {
			document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		});
		act(() => modelTrigger.click());
		expect(container.querySelector(".dd-thinking")).toBeNull();
		// 隐藏加号后插件 start action 以内联按钮显示，不再收进菜单
		const inlineTitles = Array.from(container.querySelectorAll(".composer-tools-left .composer-plugin-action")).map(
			(el) => el.getAttribute("title"),
		);
		expect(inlineTitles).toEqual(expect.arrayContaining(["前置", "起始A", "起始B"]));
	});

	it("显式空数组不回填默认按钮，但键盘发送仍生效", () => {
		const sent: unknown[] = [];
		const onSent = vi.fn();
		const container = mountChatInput({
			composerActions: [],
			send: (msg) => {
				sent.push(msg);
				return true;
			},
			onSent,
		});
		expect(container.querySelector(".composer-plus-btn")).toBeNull();
		expect(container.querySelector(".composer-model-btn")).toBeNull();
		expect(container.querySelector(".composer-mode-btn")).toBeNull();
		expect(container.querySelector(".btn.send")).toBeNull();
		expect(container.querySelector(".usage-ring")).toBeNull();
		expect(container.querySelector(".composer-tools")).toBeTruthy();
		typeText(container, "键盘仍可发送");
		pressEnter(container);
		expect(sent.filter((m: any) => m.type === "prompt")).toHaveLength(1);
		expect(onSent).toHaveBeenCalledTimes(1);
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
	});

	it("生成中：空输入显示停止键并发送一次 abort；有内容时显示排队/插队", () => {
		const sent: unknown[] = [];
		const container = mountChatInput({
			streaming: true,
			send: (msg) => {
				sent.push(msg);
				return true;
			},
		});
		const stop = container.querySelector<HTMLButtonElement>(".btn.stop");
		expect(stop).toBeTruthy();
		expect(container.querySelector(".split-send")).toBeNull();
		act(() => stop!.click());
		expect(sent).toEqual([{ type: "abort" }]);
		typeText(container, "运行中补充");
		expect(container.querySelector(".split-send")).toBeTruthy();
		expect(container.querySelector(".btn.stop")).toBeNull();
		act(() => container.querySelector<HTMLButtonElement>(".split-queue")!.click());
		expect(sent.at(-1)).toMatchObject({ type: "prompt", text: "运行中补充", queue: true });
		expect(sent.filter((m: any) => m.type === "prompt")).toHaveLength(1);
		typeText(container, "插队补充");
		act(() => container.querySelector<HTMLButtonElement>(".split-steer")!.click());
		expect(sent.at(-1)).toMatchObject({ type: "prompt", text: "插队补充", queue: false });
		expect(sent.filter((m: any) => m.type === "prompt")).toHaveLength(2);
	});
});
