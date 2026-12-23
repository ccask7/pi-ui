// @vitest-environment jsdom
/**
 * 语言包与核心文案校验：
 * - 核心 zh/en 键集、非空、占位符一致（按键比较，不强制两个内置语言的声明顺序）；
 * - locales/*.json 的 8 个扩展语言包允许缺键回退英文，但已提供的键必须属于核心、
 *   非空、占位符一致，且相对顺序与 zh 相同；
 * - 真实翻译入口（LanguageProvider/useT）验证已译键、缺键回退、带参数插值与切回中文；
 * - 用内存反例验证校验逻辑能拒绝核心漏译、扩展包空值/未知键/占位符错误。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
	LanguageProvider,
	registerLocale,
	unregisterLocale,
	useI18n,
	useT,
	type Translate,
} from "../../web/src/i18n.js";

interface LocaleMap {
	order: string[];
	map: Map<string, string>;
}

interface CoreMaps {
	zh: LocaleMap;
	en: LocaleMap;
}

interface Pack {
	code: string;
	nativeName: string;
	version: string;
	strings: Record<string, string>;
}

const { parseLocaleMaps } = createRequire(import.meta.url)("../../scripts/i18n-diff.mjs") as {
	parseLocaleMaps: (src: string) => CoreMaps;
};

const rootDir = join(__dirname, "..", "..");
const i18nSrc = readFileSync(join(rootDir, "web", "src", "i18n.tsx"), "utf8");
const core = parseLocaleMaps(i18nSrc);
const coreValues = core.zh.map;
const coreIndex = new Map(core.zh.order.map((key, index) => [key, index]));

/** 与 i18n.tsx 的 t() / 既有校验保持一致的占位符提取。 */
function placeholders(s: string): string[] {
	return [...s.matchAll(/\$\{pwd\}|\{\{[a-z]+\}\}|\{\$?[a-zA-Z]+\}|\[\[[a-z_/-]+/g)].map((m) => m[0]).sort();
}

function validateCore(maps: CoreMaps): string[] {
	const errors: string[] = [];
	const zhKeys = [...maps.zh.map.keys()];
	const enKeys = [...maps.en.map.keys()];
	const zhSet = new Set(zhKeys);
	const enSet = new Set(enKeys);
	for (const key of zhKeys) {
		const zhVal = maps.zh.map.get(key);
		if (typeof zhVal !== "string" || zhVal.length === 0) errors.push(`zh.${key}: 空值`);
		if (!enSet.has(key)) errors.push(`en.${key}: 缺失翻译`);
	}
	for (const key of enKeys) {
		if (!zhSet.has(key)) errors.push(`en.${key}: 未知键`);
		const enVal = maps.en.map.get(key);
		if (typeof enVal !== "string" || enVal.length === 0) errors.push(`en.${key}: 空值`);
		if (zhSet.has(key) && typeof enVal === "string" && typeof maps.zh.map.get(key) === "string") {
			const expected = placeholders(maps.zh.map.get(key)!);
			const actual = placeholders(enVal);
			if (JSON.stringify(actual) !== JSON.stringify(expected)) {
				errors.push(`en.${key}: 占位符不一致 ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
			}
		}
	}
	return errors;
}

function validatePack(pack: Pack, zhMap: Map<string, string>, zhIndex: Map<string, number>): string[] {
	const errors: string[] = [];
	let lastIndex = -1;
	for (const [key, value] of Object.entries(pack.strings)) {
		const zhVal = zhMap.get(key);
		if (zhVal === undefined) {
			errors.push(`${pack.code}.${key}: 未知键`);
			continue;
		}
		if (typeof value !== "string" || value.trim().length === 0) {
			errors.push(`${pack.code}.${key}: 空值`);
			continue;
		}
		const expected = placeholders(zhVal);
		const actual = placeholders(value);
		if (JSON.stringify(actual) !== JSON.stringify(expected)) {
			errors.push(`${pack.code}.${key}: 占位符不一致 ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
		}
		const idx = zhIndex.get(key)!;
		if (idx <= lastIndex) errors.push(`${pack.code}.${key}: 相对顺序与 zh 不一致`);
		lastIndex = idx;
	}
	return errors;
}

function makeLocale(entries: Record<string, string>): LocaleMap {
	const order = Object.keys(entries);
	return { order, map: new Map(order.map((key) => [key, entries[key]!])) };
}

const dir = join(rootDir, "locales");
const files = readdirSync(dir)
	.filter((f) => f.endsWith(".json"))
	.sort();
const packs = new Map<string, Pack>();
for (const f of files) {
	const p = JSON.parse(readFileSync(join(dir, f), "utf8")) as Pack;
	packs.set(p.code, p);
}

describe("核心文案 zh/en", () => {
	it("键集一致、非空、占位符一致（按键比较，不强制顺序）", () => {
		expect(core.zh.map.size).toBeGreaterThan(1000);
		expect([...core.en.map.keys()].sort()).toEqual([...core.zh.map.keys()].sort());
		expect(validateCore(core)).toEqual([]);
	});

	it("核心漏译、空值与占位符错误会被校验拒绝", () => {
		const zh = makeLocale({ ok: "甲", missing: "乙", empty: "丙", slot: "你好 {name}" });
		const en = makeLocale({ ok: "A", empty: "", slot: "Hello {nombre}" });
		const errors = validateCore({ zh, en });
		expect(errors.some((e) => e.includes("en.missing: 缺失翻译"))).toBe(true);
		expect(errors.some((e) => e.includes("en.empty: 空值"))).toBe(true);
		expect(errors.some((e) => e.includes("en.slot: 占位符不一致"))).toBe(true);
	});
});

describe("扩展语言包", () => {
	it("8 个语言包齐全（de/es/fr/it/ja/ko/pt/ru）且 meta 合法", () => {
		expect([...packs.keys()].sort()).toEqual(["de", "es", "fr", "it", "ja", "ko", "pt", "ru"]);
		for (const [code, p] of packs) {
			expect(p.code, code).toBe(code);
			expect(p.nativeName.trim().length, code).toBeGreaterThan(0);
			expect(p.version.trim().length, code).toBeGreaterThan(0);
		}
	});

	it("已提供条目属于核心、非空、占位符匹配、相对顺序与中文一致", () => {
		for (const [code, p] of packs) {
			expect(validatePack(p, coreValues, coreIndex), code).toEqual([]);
			const provided = Object.keys(p.strings);
			// 允许缺键，但不得出现空包或指向已删除核心键的条目。
			expect(provided.length, code).toBeGreaterThan(0);
		}
	});

	it("扩展包空值、未知键、占位符错误与顺序错误会被校验拒绝", () => {
		const zh = new Map([
			["a", "甲 {n}"],
			["b", "乙"],
		]);
		const index = new Map([
			["a", 0],
			["b", 1],
		]);
		const errors = validatePack(
			{
				code: "xx",
				nativeName: "Test",
				version: "1",
				strings: { b: "B", a: "A {m}", empty: "", unknown: "U" },
			},
			zh,
			index,
		);
		expect(errors.some((e) => e.includes("xx.a: 相对顺序与 zh 不一致"))).toBe(true);
		expect(errors.some((e) => e.includes("xx.a: 占位符不一致"))).toBe(true);
		expect(errors.some((e) => e.includes("xx.empty: 未知键"))).toBe(true);
		expect(errors.some((e) => e.includes("xx.unknown: 未知键"))).toBe(true);

		const emptyErrors = validatePack(
			{
				code: "xx",
				nativeName: "Test",
				version: "1",
				strings: { a: "  " },
			},
			zh,
			index,
		);
		expect(emptyErrors.some((e) => e.includes("xx.a: 空值"))).toBe(true);
	});
});

let root: Root | null = null;
let probe: { t: Translate; locale: string; setLocale: (locale: string) => void } | null = null;

function Probe() {
	const t = useT();
	const { locale, setLocale } = useI18n();
	probe = { t, locale, setLocale };
	return null;
}

function stubStorage() {
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
	} as unknown as Storage);
}

afterEach(() => {
	unregisterLocale("xx");
	if (root) act(() => root!.unmount());
	root = null;
	probe = null;
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
});

describe("真实翻译入口（LanguageProvider + useT）", () => {
	it("内存包命中已译键、缺键回退英文并插值、切回中文生效", async () => {
		stubStorage();
		localStorage.setItem("ccui:lang", "xx");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => ({ packs: [] }) })),
		);
		registerLocale({
			code: "xx",
			nativeName: "Test",
			strings: { save: "SPEICHERN" },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => {
			root!.render(createElement(LanguageProvider, null, createElement(Probe)));
			await Promise.resolve();
		});

		expect(probe?.locale).toBe("xx");
		// 已提供翻译走扩展包
		expect(probe?.t("save")).toBe("SPEICHERN");
		// 扩展包缺键 → 回退英文，并支持 {path} 参数插值
		expect(probe?.t("cwdTip", { path: "C:/测试 目录" })).toBe("Working directory: C:/测试 目录 (click to switch)");
		expect(probe?.t("cancel")).toBe("Cancel");
		// 切回中文使用核心中文
		act(() => probe!.setLocale("zh"));
		expect(probe?.locale).toBe("zh");
		expect(probe?.t("save")).toBe("保存");
		expect(probe?.t("cancel")).toBe("取消");
	});
});
