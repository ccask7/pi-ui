import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CANDIDATE_FILTER_RULES,
	GROUP_RULES,
	REQUIRED_APP_FILES,
	RULE_IDS,
	classifyPackagePath,
	findFilterViolations,
	inspectPackage,
	matchesExclusionRule,
	normalizeRelativePath,
	validateUnpackedApp,
} from "../../scripts/inspect-desktop-package.mjs";
import {
	BUILD_ARTIFACTS,
	assertWindowsX64,
	buildGroupConfig,
	parsePhases,
	redactSecrets,
	sha256Text,
	stripCandidateFilters,
	validateBuildManifestData,
} from "../../scripts/desktop-package.mjs";

const tempDirs: string[] = [];

function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("桌面安装包过滤规则", () => {
	it("命中顶层和嵌套 node_modules 的非目标 esbuild 平台包，以及 Windows 路径", () => {
		const paths = [
			"resources/app/node_modules/@esbuild/win32-arm64/esbuild.exe",
			"resources/app/node_modules/@esbuild/win32-ia32/esbuild.exe",
			"resources/app/node_modules/@esbuild/linux-x64/bin/esbuild",
			"resources\\app\\node_modules\\@esbuild\\darwin-arm64\\bin\\esbuild",
			"resources/app/node_modules/foo/node_modules/@esbuild/win32-arm64/esbuild.exe",
			"resources/app/node_modules/@esbuild/win32-arm64/package.json",
		];
		for (const p of paths) {
			expect(matchesExclusionRule(p, RULE_IDS.ESBUILD_OTHER_PLATFORM), p).toBe(true);
		}
	});

	it("保留 win32-x64 的 esbuild 二进制、JS 包与业务文件", () => {
		const preserved = [
			"resources/app/node_modules/@esbuild/win32-x64/esbuild.exe",
			"resources/app/node_modules/@esbuild/win32-x64/package.json",
			"resources\\app\\node_modules\\@esbuild\\win32-x64\\esbuild.exe",
			"resources/app/node_modules/esbuild/lib/main.js",
			"resources/app/dist/server/index.js",
			"resources/app/web/dist/assets/app.js.map",
			"resources/app/dist/react-icons/logo.js",
			"resources/app/node_modules/node-pty/prebuilds/win32-x64/conpty.node",
			"resources/app/node_modules/node-pty/prebuilds/win32-arm64/conpty.node",
			"resources/app/node_modules/some-pkg/index.js",
		];
		for (const p of preserved) {
			expect(matchesExclusionRule(p, RULE_IDS.ESBUILD_OTHER_PLATFORM), p).toBe(false);
			expect(matchesExclusionRule(p, RULE_IDS.REACT_ICONS), p).toBe(false);
			expect(matchesExclusionRule(p, RULE_IDS.NODE_MODULES_SOURCEMAP), p).toBe(false);
		}
	});

	it("react-icons 与 node_modules 的 .map 排除规则不误伤业务 .map", () => {
		expect(matchesExclusionRule("resources/app/node_modules/react-icons/fa/index.mjs", RULE_IDS.REACT_ICONS)).toBe(
			true,
		);
		expect(matchesExclusionRule("resources\\app\\node_modules\\react-icons\\package.json", RULE_IDS.REACT_ICONS)).toBe(
			true,
		);
		expect(
			matchesExclusionRule("resources/app/node_modules/foo/node_modules/react-icons/index.js", RULE_IDS.REACT_ICONS),
		).toBe(true);
		expect(matchesExclusionRule("resources/app/node_modules/foo/index.js.map", RULE_IDS.NODE_MODULES_SOURCEMAP)).toBe(
			true,
		);
		expect(
			matchesExclusionRule("resources/app/node_modules/foo/node_modules/bar/a.js.map", RULE_IDS.NODE_MODULES_SOURCEMAP),
		).toBe(true);
		expect(matchesExclusionRule("resources/app/web/dist/app.js.map", RULE_IDS.NODE_MODULES_SOURCEMAP)).toBe(false);
		expect(matchesExclusionRule("resources/app/dist/server/index.js.map", RULE_IDS.NODE_MODULES_SOURCEMAP)).toBe(false);
		expect(matchesExclusionRule("resources/app/react-icons/foo.js", RULE_IDS.REACT_ICONS)).toBe(false);
	});

	it("按 A–E 组匹配并统计违规文件", () => {
		const files = [
			"resources/app/node_modules/@esbuild/win32-arm64/esbuild.exe",
			"resources/app/node_modules/react-icons/fa/index.mjs",
			"resources/app/node_modules/foo/index.js.map",
			"resources/app/node_modules/@esbuild/win32-x64/esbuild.exe",
			"resources/app/web/dist/app.js.map",
		];
		expect(findFilterViolations(files, "A")).toHaveLength(0);
		expect(findFilterViolations(files, "B")).toHaveLength(1);
		expect(findFilterViolations(files, "C")).toHaveLength(2);
		expect(findFilterViolations(files, "D")).toHaveLength(3);
		expect(findFilterViolations(files, "E")).toHaveLength(3);
		expect(GROUP_RULES.D).toEqual([
			RULE_IDS.ESBUILD_OTHER_PLATFORM,
			RULE_IDS.REACT_ICONS,
			RULE_IDS.NODE_MODULES_SOURCEMAP,
		]);
		expect(normalizeRelativePath(".\\resources\\app\\x.js")).toBe("resources/app/x.js");
	});

	it("组配置从正式配置剔除候选规则后按组追加，E 关闭差分包", () => {
		const base = {
			files: ["dist/desktop", "web/dist", ...CANDIDATE_FILTER_RULES],
			directories: { output: "release" },
			nsis: { oneClick: false, differentialPackage: true },
		};
		expect(stripCandidateFilters(base.files)).toEqual(["dist/desktop", "web/dist"]);
		const a = buildGroupConfig(base, "A", "release/bench/r/A", { root: "/tmp/root" });
		expect(a.files).toEqual(["dist/desktop", "web/dist"]);
		expect(a.nsis.differentialPackage).toBe(true);
		const b = buildGroupConfig(base, "B", "release/bench/r/B", { root: "/tmp/root" });
		expect(b.files).toEqual(["dist/desktop", "web/dist", CANDIDATE_FILTER_RULES[0]]);
		const c = buildGroupConfig(base, "C", "release/bench/r/C", { root: "/tmp/root" });
		expect(c.files).toEqual(["dist/desktop", "web/dist", CANDIDATE_FILTER_RULES[0], CANDIDATE_FILTER_RULES[1]]);
		const d = buildGroupConfig(base, "D", "release/bench/r/D", { root: "/tmp/root" });
		expect(d.files).toEqual(["dist/desktop", "web/dist", ...CANDIDATE_FILTER_RULES]);
		const e = buildGroupConfig(base, "E", "release/bench/r/E", { root: "/tmp/root" });
		expect(e.files).toEqual(["dist/desktop", "web/dist", ...CANDIDATE_FILTER_RULES]);
		expect(e.nsis.differentialPackage).toBe(false);
		expect(String(d.directories.output).replace(/\\/g, "/").endsWith("/release/bench/r/D")).toBe(true);
	});

	it("只允许 Windows x64 打包", () => {
		expect(() => assertWindowsX64("win32", "x64")).not.toThrow();
		expect(() => assertWindowsX64("win32", "arm64")).toThrow(/Windows x64/);
		expect(() => assertWindowsX64("linux", "x64")).toThrow(/Windows x64/);
		expect(() => assertWindowsX64("darwin", "arm64")).toThrow(/Windows x64/);
	});
});

describe("桌面安装包检查脚本", () => {
	function makeApp(version = "1.2.3") {
		const unpacked = tempDir("ccui-inspect-");
		const appDir = join(unpacked, "resources", "app");
		mkdirSync(appDir, { recursive: true });
		writeFileSync(join(appDir, "package.json"), JSON.stringify({ version, main: "dist/desktop/main.js" }));
		for (const rel of REQUIRED_APP_FILES) {
			if (rel === "package.json") continue;
			const full = join(appDir, rel);
			mkdirSync(join(full, ".."), { recursive: true });
			writeFileSync(full, "x");
		}
		return { unpacked, appDir };
	}

	it("校验必需文件和版本/入口；缺失 esbuild 或版本不符会报错", () => {
		const { unpacked, appDir } = makeApp("1.2.3");
		expect(validateUnpackedApp(appDir, "1.2.3")).toMatchObject({ ok: true, errors: [] });
		rmSync(join(appDir, "node_modules/@esbuild/win32-x64/esbuild.exe"));
		const missing = validateUnpackedApp(appDir, "1.2.3");
		expect(missing.ok).toBe(false);
		expect(missing.errors.join("\n")).toContain("esbuild.exe");
		writeFileSync(join(appDir, "package.json"), JSON.stringify({ version: "9.9.9", main: "bin/ccui.mjs" }));
		const bad = validateUnpackedApp(appDir, "1.2.3");
		expect(bad.errors.join("\n")).toContain("版本不符");
		expect(bad.errors.join("\n")).toContain("入口不符");
	});

	it("扫描展开目录、按依赖分类并扫描残留违规文件", () => {
		const { unpacked, appDir } = makeApp("1.2.3");
		const extra = join(appDir, "node_modules/@esbuild/win32-arm64");
		mkdirSync(extra, { recursive: true });
		writeFileSync(join(extra, "esbuild.exe"), "arm");
		const icons = join(appDir, "node_modules/react-icons/fa");
		mkdirSync(icons, { recursive: true });
		writeFileSync(join(icons, "index.mjs"), "icons");
		const maps = join(appDir, "node_modules/foo");
		mkdirSync(maps, { recursive: true });
		writeFileSync(join(maps, "index.js.map"), "map");
		const result = inspectPackage(unpacked, { group: "B", expectedVersion: "1.2.3" });
		expect(result.validation.ok).toBe(true);
		expect(result.filterViolationCount).toBe(1);
		expect(result.filterViolations[0].rule).toBe(RULE_IDS.ESBUILD_OTHER_PLATFORM);
		expect(result.categories["dep:@esbuild/win32-arm64"]).toBeTruthy();
		expect(classifyPackagePath("resources/app/node_modules/@scope/pkg/a.js")).toBe("dep:@scope/pkg");
		expect(classifyPackagePath("resources/app/node_modules/a/node_modules/b/x.js")).toBe("dep:b");
		expect(classifyPackagePath("resources/app/web/dist/index.html")).toBe("app:resources");
		expect(inspectPackage(unpacked, { group: "D", expectedVersion: "1.2.3" }).ok).toBe(false);
	});

	it("解析打包日志阶段边界，缺失阶段合并报告", () => {
		const events = [
			{ t: 0.1, text: "• packaging platform=win32 arch=x64" },
			{ t: 1.2, text: "• searching for node modules" },
			{ t: 4.5, text: "• building target=nsis file=release/x.exe" },
			{ t: 9.8, text: "• building block map" },
		];
		const phases = parsePhases(events, 10.5);
		expect(phases.boundaries).toEqual({ runtimeReady: 1.2, installerStart: 4.5, blockmapStart: 9.8 });
		expect(phases.stages.map((s: { name: string }) => s.name)).toEqual([
			"runtimePreparation",
			"fileCollectionAndArchive",
			"installer",
			"blockmap",
		]);
		expect(phases.stages.reduce((sum: number, s: { seconds: number }) => sum + s.seconds, 0)).toBeCloseTo(10.5, 1);
		const merged = parsePhases([{ t: 1, text: "• searching for node modules" }], 3);
		expect(merged.stages.map((s: { name: string }) => s.name)).toEqual([
			"runtimePreparation",
			"fileCollectionAndArchive",
		]);
	});

	it("构建元数据校验：缺少产物、版本/输入/锁文件/工具版本变化都拒绝复用", () => {
		const current = {
			version: "1.2.3",
			inputDigest: "abc",
			commit: "1".repeat(40),
			lockfileSha256: "lock",
			versions: { node: "v24", npm: "11", electron: "44", electronBuilder: "26" },
		};
		const manifest = {
			version: "1.2.3",
			inputDigest: "abc",
			commit: "1".repeat(40),
			lockfileSha256: "lock",
			versions: { ...current.versions },
		};
		const artifacts = Object.fromEntries(BUILD_ARTIFACTS.map((rel) => [rel, true]));
		expect(validateBuildManifestData(manifest, current, artifacts)).toEqual({ ok: true, errors: [] });
		const bad = validateBuildManifestData(
			{
				...manifest,
				version: "1.2.2",
				inputDigest: "changed",
				lockfileSha256: "new",
				versions: { ...manifest.versions, electron: "45" },
			},
			current,
			{ ...artifacts, "dist/server/index.js": false },
		);
		expect(bad.ok).toBe(false);
		expect(bad.errors.join("\n")).toMatch(/版本不符/);
		expect(bad.errors.join("\n")).toMatch(/构建输入已变化/);
		expect(bad.errors.join("\n")).toMatch(/package-lock\.json 已变化/);
		expect(bad.errors.join("\n")).toMatch(/工具版本已变化（electron）/);
		expect(bad.errors.join("\n")).toMatch(/dist\/server\/index\.js/);
	});

	it("日志脱敏不保存凭据/token/带凭据 URL", () => {
		const line =
			"CSC_KEY_PASSWORD=supersecret token=abc123 https://user:pass@example.com/x ghp_abcdef123456 Bearer xyz";
		const safe = redactSecrets(line, { CSC_KEY_PASSWORD: "supersecret" });
		expect(safe).not.toContain("supersecret");
		expect(safe).not.toContain("abc123");
		expect(safe).not.toContain("user:pass");
		expect(safe).not.toContain("ghp_abcdef123456");
		expect(safe).not.toContain("Bearer xyz");
		expect(sha256Text("abc")).toHaveLength(64);
	});
});
