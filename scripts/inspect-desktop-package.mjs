#!/usr/bin/env node
/**
 * inspect-desktop-package.mjs — 检查并统计 electron-builder 的 win-unpacked 产物。
 *
 * 用于：
 *   1. 校验打包必需文件、版本和入口；
 *   2. 按依赖分类统计展开后的字节数/文件数；
 *   3. 按组扫描是否残留应被排除的文件（@esbuild 其它平台、react-icons、node_modules 的 .map）；
 *   4. 可选：以 ELECTRON_RUN_AS_NODE=1 启动包内 Electron，验证能从安装目录解析 esbuild 并转换 TS。
 *
 * 用法：
 *   node scripts/inspect-desktop-package.mjs [unpackedDir] [--version 0.0.20] [--group D]
 *     [--exe release/pi-ccui-0.0.20-setup.exe] [--runtime-check] [--json]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RULE_IDS = {
	ESBUILD_OTHER_PLATFORM: "esbuild-other-platform",
	REACT_ICONS: "react-icons",
	NODE_MODULES_SOURCEMAP: "node-modules-sourcemap",
};

/** 与 desktop/electron-builder.yml 的三条候选规则一一对应。 */
export const CANDIDATE_FILTER_RULES = [
	"!**/node_modules/@esbuild/!(win32-x64)/**/*",
	"!**/node_modules/react-icons/**/*",
	"!**/node_modules/**/*.map",
];

export const GROUP_RULES = {
	A: [],
	B: [RULE_IDS.ESBUILD_OTHER_PLATFORM],
	C: [RULE_IDS.ESBUILD_OTHER_PLATFORM, RULE_IDS.REACT_ICONS],
	D: [RULE_IDS.ESBUILD_OTHER_PLATFORM, RULE_IDS.REACT_ICONS, RULE_IDS.NODE_MODULES_SOURCEMAP],
	E: [RULE_IDS.ESBUILD_OTHER_PLATFORM, RULE_IDS.REACT_ICONS, RULE_IDS.NODE_MODULES_SOURCEMAP],
};

export const REQUIRED_APP_FILES = [
	"package.json",
	"dist/desktop/main.js",
	"dist/desktop/preload.cjs",
	"dist/desktop/welcome.html",
	"dist/server/index.js",
	"web/dist/index.html",
	"dist/plugins/memory/manifest.json",
	"node_modules/@esbuild/win32-x64/esbuild.exe",
	"node_modules/node-pty/prebuilds/win32-x64/conpty.node",
	"node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
];

export function normalizeRelativePath(path) {
	return String(path)
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "")
		.replace(/^\/+/, "");
}

/**
 * 判断路径是否违反某条排除规则。只匹配 node_modules 内的依赖文件，
 * 不误伤业务目录（如 web/dist 下的 .map 或 dist/react-icons/…）。
 */
export function matchesExclusionRule(relPath, ruleId) {
	const p = normalizeRelativePath(relPath).toLowerCase();
	if (!p) return false;
	if (ruleId === RULE_IDS.ESBUILD_OTHER_PLATFORM) {
		const m = /(?:^|\/)node_modules\/@esbuild\/([^/]+)(?:\/|$)/.exec(p);
		return !!m && m[1] !== "win32-x64";
	}
	if (ruleId === RULE_IDS.REACT_ICONS) {
		return /(?:^|\/)node_modules\/react-icons\//.test(p);
	}
	if (ruleId === RULE_IDS.NODE_MODULES_SOURCEMAP) {
		return /(?:^|\/)node_modules\/.*\.map$/.test(p);
	}
	throw new Error(`未知排除规则：${ruleId}`);
}

export function findFilterViolations(relPaths, group = "D") {
	const ids = GROUP_RULES[group];
	if (!ids) throw new Error(`未知基准组：${group}`);
	const violations = [];
	for (const rel of relPaths) {
		for (const id of ids) {
			if (matchesExclusionRule(rel, id)) {
				violations.push({ path: normalizeRelativePath(rel), rule: id });
				break;
			}
		}
	}
	return violations;
}

export function classifyPackagePath(relPath) {
	const p = normalizeRelativePath(relPath);
	const lower = p.toLowerCase();
	const marker = "/node_modules/";
	let tail = null;
	if (lower.startsWith("node_modules/")) tail = p.slice("node_modules/".length);
	else {
		const idx = lower.lastIndexOf(marker);
		if (idx >= 0) tail = p.slice(idx + marker.length);
	}
	if (tail) {
		const segs = tail.split("/").filter(Boolean);
		let name = segs[0] ?? "_root";
		if (name.startsWith("@") && segs[1]) name = `${name}/${segs[1]}`;
		return `dep:${name.replace(/\\/g, "/")}`;
	}
	const first = p.split("/")[0] || ".";
	return `app:${first}`;
}

export function scanDirectory(rootDir) {
	const files = [];
	const walk = (dir, prefix) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full, rel);
			} else if (entry.isFile() || entry.isSymbolicLink()) {
				let bytes = 0;
				try {
					bytes = statSync(full).size;
				} catch {
					bytes = 0;
				}
				files.push({ path: rel, bytes });
			}
		}
	};
	if (existsSync(rootDir)) walk(rootDir, "");
	files.sort((a, b) => a.path.localeCompare(b.path));
	return files;
}

export function validateUnpackedApp(appDir, expectedVersion) {
	const errors = [];
	const pkgFile = join(appDir, "package.json");
	let pkg = null;
	if (!existsSync(pkgFile)) {
		errors.push("缺少 resources/app/package.json");
	} else {
		try {
			pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
		} catch (err) {
			errors.push(`resources/app/package.json 无法解析：${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (pkg) {
		if (expectedVersion && pkg.version !== expectedVersion) {
			errors.push(`版本不符：期望 ${expectedVersion}，实际 ${pkg.version ?? "(缺失)"}`);
		}
		if (pkg.main !== "dist/desktop/main.js") {
			errors.push(`入口不符：期望 dist/desktop/main.js，实际 ${pkg.main ?? "(缺失)"}`);
		}
	}
	for (const rel of REQUIRED_APP_FILES) {
		if (rel === "package.json") continue;
		const full = join(appDir, rel);
		if (!existsSync(full)) {
			errors.push(`缺少必需文件：resources/app/${rel}`);
			continue;
		}
		try {
			if (!statSync(full).isFile()) errors.push(`不是文件：resources/app/${rel}`);
		} catch {
			errors.push(`无法读取：resources/app/${rel}`);
		}
	}
	return {
		ok: errors.length === 0,
		errors,
		version: pkg?.version ?? null,
		main: pkg?.main ?? null,
		checkedFiles: REQUIRED_APP_FILES,
	};
}

export function formatMiB(bytes) {
	return Number((bytes / (1024 * 1024)).toFixed(2));
}

/** 校验 ESBUILD 包的运行时可用性：用包内 Electron 以 NODE 模式解析并转换 TS。 */
export function verifyPackagedEsbuild(unpackedDir, options = {}) {
	const exe = options.exe ?? join(unpackedDir, "pi-ccui.exe");
	const appDir = join(unpackedDir, "resources", "app");
	const expectedRoot = resolve(appDir) + (process.platform === "win32" ? "\\" : "/");
	if (!existsSync(exe)) return { ok: false, skipped: false, error: `找不到 Electron 可执行文件：${exe}` };
	if (process.platform !== "win32") return { ok: true, skipped: true, reason: "非 Windows 环境跳过" };
	const workDir = mkdtempSync(join(tmpdir(), "ccui-packaged-esbuild-"));
	const code = `
		const path = require("node:path");
		const esbuild = require("esbuild");
		const out = esbuild.transformSync("const x: number = 1; export default x;", { loader: "ts" });
		console.log(JSON.stringify({ ok: true, resolved: require.resolve("esbuild"), code: out.code.trim() }));
	`;
	try {
		const res = spawnSync(exe, ["-e", code], {
			cwd: workDir,
			env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_PATH: join(appDir, "node_modules") },
			encoding: "utf8",
			timeout: 30000,
			windowsHide: true,
		});
		if (res.status !== 0) {
			return {
				ok: false,
				skipped: false,
				error: (res.stderr || res.stdout || `exit ${res.status}`).trim().slice(0, 600),
			};
		}
		const lines = String(res.stdout)
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.startsWith("{"));
		const parsed = JSON.parse(lines.at(-1) ?? "null");
		const resolved = String(parsed?.resolved ?? "");
		const inside = resolve(resolved).startsWith(expectedRoot);
		const transformed = String(parsed?.code ?? "").includes("const x = 1");
		if (!inside) return { ok: false, skipped: false, error: `esbuild 解析路径不在安装目录内：${resolved}` };
		if (!transformed) return { ok: false, skipped: false, error: "esbuild 未能转换 TypeScript" };
		return { ok: true, skipped: false, resolved, output: parsed.code };
	} catch (err) {
		return { ok: false, skipped: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

function sha256FileSync(file) {
	const hash = createHash("sha256");
	hash.update(readFileSync(file));
	return hash.digest("hex");
}

export function inspectPackage(unpackedDir, options = {}) {
	const group = options.group ?? "D";
	const expectedVersion = options.expectedVersion ?? null;
	const appDir = join(unpackedDir, "resources", "app");
	const files = scanDirectory(unpackedDir);
	const categories = {};
	let bytes = 0;
	for (const file of files) {
		bytes += file.bytes;
		const category = classifyPackagePath(file.path);
		const entry = (categories[category] ??= { bytes: 0, files: 0 });
		entry.bytes += file.bytes;
		entry.files += 1;
	}
	const appRelPaths = files
		.map((f) => normalizeRelativePath(f.path))
		.map((p) => {
			const idx = p.toLowerCase().indexOf("resources/app/");
			return idx >= 0 ? p.slice(idx + "resources/app/".length) : p;
		});
	const violations = findFilterViolations(appRelPaths, group);
	const validation = validateUnpackedApp(appDir, expectedVersion);
	const exe = options.exe ?? null;
	let exeInfo = null;
	if (exe && existsSync(exe)) {
		const stat = statSync(exe);
		exeInfo = { path: exe, bytes: stat.size, sha256: sha256FileSync(exe) };
	}
	const runtime = options.runtimeCheck ? verifyPackagedEsbuild(unpackedDir, { exe: options.runtimeExe }) : null;
	const filteredCategories = Object.fromEntries(
		Object.entries(categories)
			.sort((a, b) => b[1].bytes - a[1].bytes)
			.map(([name, value]) => [name, { ...value, mib: formatMiB(value.bytes) }]),
	);
	const ok =
		validation.ok &&
		violations.length === 0 &&
		(!runtime || runtime.ok || runtime.skipped === true) &&
		(!options.requireExe || !!exeInfo);
	return {
		ok,
		group,
		unpackedDir,
		bytes,
		mib: formatMiB(bytes),
		files: files.length,
		categories: filteredCategories,
		validation,
		filterRules: GROUP_RULES[group],
		filterViolations: violations,
		filterViolationCount: violations.length,
		exe: exeInfo,
		runtime,
	};
}

function parseArgs(argv) {
	const out = { unpackedDir: "release/win-unpacked", group: "D", json: false };
	const rest = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--json") out.json = true;
		else if (a === "--runtime-check") out.runtimeCheck = true;
		else if (a === "--version") out.expectedVersion = argv[++i];
		else if (a === "--group") out.group = argv[++i];
		else if (a === "--exe") out.exe = argv[++i];
		else if (a === "--runtime-exe") out.runtimeExe = argv[++i];
		else if (a === "--root") out.root = argv[++i];
		else if (a === "--require-exe") out.requireExe = true;
		else if (a.startsWith("--")) throw new Error(`未知参数：${a}`);
		else rest.push(a);
	}
	if (rest[0]) out.unpackedDir = rest[0];
	out.root = resolve(out.root ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
	if (!out.expectedVersion) {
		try {
			out.expectedVersion = JSON.parse(readFileSync(join(out.root, "package.json"), "utf8")).version;
		} catch {
			// leave null
		}
	}
	out.unpackedDir = resolve(out.root, out.unpackedDir);
	if (out.exe) out.exe = resolve(out.root, out.exe);
	if (out.runtimeExe) out.runtimeExe = resolve(out.root, out.runtimeExe);
	return out;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const result = inspectPackage(opts.unpackedDir, opts);
	if (opts.json) {
		process.stdout.write(JSON.stringify(result, null, 2) + "\n");
	} else {
		console.log(`unpacked: ${result.unpackedDir}`);
		console.log(`files: ${result.files}, size: ${result.mib} MiB`);
		console.log(`validation: ${result.validation.ok ? "✓" : "✗"} (${result.validation.errors.join("; ") || "ok"})`);
		console.log(`filter violations [${opts.group}]: ${result.filterViolationCount}`);
		for (const v of result.filterViolations.slice(0, 10)) console.log(`  - ${v.rule}: ${v.path}`);
		if (result.runtime) console.log(`runtime esbuild: ${result.runtime.ok ? "✓" : "✗"} ${result.runtime.error ?? ""}`);
		if (result.exe) console.log(`exe: ${result.exe.path} (${result.exe.bytes} bytes, sha256 ${result.exe.sha256})`);
		const top = Object.entries(result.categories).slice(0, 12);
		for (const [name, info] of top)
			console.log(`  ${String(info.mib).padStart(8)} MiB  ${info.files.toString().padStart(6)}  ${name}`);
	}
	if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
