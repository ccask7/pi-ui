#!/usr/bin/env node
/**
 * desktop-package.mjs — 拆分桌面构建/打包/基准测试，并给日志加时间戳。
 *
 * 子命令：
 *   build    运行 npm run build + build:desktop，记录可复用的构建元数据
 *   package  只打包已构建内容（--win nsis --x64 --publish never），默认产物到 release/
 *   bench    用同一份构建输出串行运行 A–E 组，写入 release/bench/<run-id>/<group>/
 *
 * 正式入口仍是 npm run desktop:dist（= desktop:build + desktop:package）。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { CANDIDATE_FILTER_RULES, GROUP_RULES, formatMiB, inspectPackage } from "./inspect-desktop-package.mjs";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml");

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_REL = "desktop/electron-builder.yml";
export const BUILD_MANIFEST_REL = "dist/desktop-build-manifest.json";
export const BENCH_GROUPS = ["A", "B", "C", "D", "E"];

export const BUILD_ARTIFACTS = [
	"dist/desktop/main.js",
	"dist/desktop/preload.cjs",
	"dist/desktop/welcome.html",
	"dist/server/index.js",
	"web/dist/index.html",
	"dist/plugins/memory/manifest.json",
];

export function assertWindowsX64(platform = process.platform, arch = process.arch) {
	if (platform !== "win32" || arch !== "x64") {
		throw new Error(
			`桌面打包只支持 Windows x64（当前 ${platform}/${arch}）；候选 esbuild 平台过滤规则禁止套用到其它平台/架构。`,
		);
	}
}

export function redactSecrets(text, env = process.env) {
	let out = String(text ?? "");
	const secretValues = [env.CSC_KEY_PASSWORD, env.GH_TOKEN, env.GITHUB_TOKEN].filter(
		(v) => typeof v === "string" && v.length >= 4,
	);
	for (const v of secretValues) out = out.split(v).join("***");
	out = out.replace(/gh[pousr]_[A-Za-z0-9_]+/g, "***");
	out = out.replace(/github_pat_[A-Za-z0-9_]+/g, "***");
	out = out.replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, "$1***");
	out = out.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***@");
	out = out.replace(/((?:token|password|passwd|secret|CSC_KEY_PASSWORD)\s*[=:]\s*)[^\s"']+/gi, "$1***");
	return out;
}

export function parsePhases(events, totalSeconds) {
	const firstAfter = (re, cursor) => {
		for (const ev of events) {
			if (ev.t >= cursor && re.test(ev.text)) return ev.t;
		}
		return undefined;
	};
	let cursor = 0;
	const runtimeReady = firstAfter(/searching for node modules|duplicate dependency references/i, 0);
	const installerStart = firstAfter(/building\s+target=/i, runtimeReady ?? 0);
	const blockmapStart = firstAfter(/building block map/i, installerStart ?? runtimeReady ?? 0);
	const stages = [];
	const push = (name, end) => {
		if (end === undefined || end <= cursor) return;
		stages.push({ name, seconds: Number((end - cursor).toFixed(3)) });
		cursor = end;
	};
	if (runtimeReady !== undefined) push("runtimePreparation", runtimeReady);
	const collectEnd = installerStart ?? blockmapStart ?? totalSeconds;
	push(runtimeReady !== undefined ? "fileCollectionAndArchive" : "runtimeCollectionAndArchive", collectEnd);
	if (installerStart !== undefined) {
		const installerEnd = blockmapStart ?? totalSeconds;
		push("installer", installerEnd);
		if (blockmapStart !== undefined) push("blockmap", totalSeconds);
	} else if (blockmapStart !== undefined) {
		push("installerAndBlockmap", totalSeconds);
	} else {
		push("installerAndBlockmap", totalSeconds);
	}
	return {
		stages,
		boundaries: {
			runtimeReady: runtimeReady ?? null,
			installerStart: installerStart ?? null,
			blockmapStart: blockmapStart ?? null,
		},
	};
}

export function sha256Text(text) {
	return createHash("sha256").update(text).digest("hex");
}

export async function sha256File(file) {
	const hash = createHash("sha256");
	await new Promise((resolvePromise, reject) => {
		const stream = createReadStream(file);
		stream.on("error", reject);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", resolvePromise);
	});
	return hash.digest("hex");
}

export function writeJsonAtomic(file, value) {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
	renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
}

export function npmInvocation() {
	const execpath = process.env.npm_execpath;
	if (execpath && /npm-cli\.(?:c?js)$/i.test(execpath) && existsSync(execpath)) {
		return { cmd: process.execPath, args: [execpath], shell: false };
	}
	if (process.platform === "win32") return { cmd: "npm.cmd", args: [], shell: true };
	return { cmd: "npm", args: [], shell: false };
}

export function nodeBin(root = ROOT) {
	return join(root, "node_modules", "electron-builder", "cli.js");
}

function execText(cmd, args, options = {}) {
	const res = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...options });
	if (res.status !== 0) {
		throw new Error(`${cmd} ${args.join(" ")} 失败：${(res.stderr || res.stdout || "").trim().slice(0, 500)}`);
	}
	return String(res.stdout ?? "").trim();
}

export function gitHead(root = ROOT) {
	try {
		return execText("git", ["rev-parse", "HEAD"], { cwd: root });
	} catch {
		return null;
	}
}

export function gitBranch(root = ROOT) {
	try {
		return execText("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root });
	} catch {
		return null;
	}
}

export function listBuildInputFiles(root = ROOT) {
	try {
		const raw = execText("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
			cwd: root,
			maxBuffer: 16 * 1024 * 1024,
		});
		const files = raw
			.split("\0")
			.map((p) => p.trim())
			.filter(Boolean);
		return [...new Set(files)].sort();
	} catch {
		return [];
	}
}

export async function computeBuildInputDigest(root = ROOT) {
	const hash = createHash("sha256");
	for (const rel of listBuildInputFiles(root)) {
		const full = join(root, rel);
		if (!existsSync(full)) continue;
		try {
			if (!statSync(full).isFile()) continue;
		} catch {
			continue;
		}
		hash.update(rel.replace(/\\/g, "/"));
		hash.update("\0");
		hash.update(readFileSync(full));
		hash.update("\0");
	}
	return hash.digest("hex");
}

export function packageVersions(root = ROOT) {
	const pkg = readJson(join(root, "package.json"), {});
	let npmVersion = "";
	try {
		const inv = npmInvocation();
		npmVersion = execText(inv.cmd, [...inv.args, "--version"], { cwd: root, shell: inv.shell });
	} catch {
		npmVersion = "";
	}
	return {
		app: pkg.version ?? null,
		node: process.version,
		npm: npmVersion,
		electron: readJson(join(root, "node_modules/electron/package.json"), {})?.version ?? null,
		electronBuilder: readJson(join(root, "node_modules/electron-builder/package.json"), {})?.version ?? null,
	};
}

export function lockfileSha256(root = ROOT) {
	const file = join(root, "package-lock.json");
	return existsSync(file) ? sha256Text(readFileSync(file)) : null;
}

export function desktopConfigDigest(root = ROOT) {
	const hash = createHash("sha256");
	for (const rel of [CONFIG_REL, "package.json", "desktop/tsconfig.json"]) {
		const full = join(root, rel);
		if (existsSync(full)) {
			hash.update(rel);
			hash.update("\0");
			hash.update(readFileSync(full));
			hash.update("\0");
		}
	}
	return hash.digest("hex");
}

export function loadBaseConfig(root = ROOT) {
	const config = yaml.load(readFileSync(join(root, CONFIG_REL), "utf8"));
	if (!config || typeof config !== "object") throw new Error("electron-builder 配置无法解析");
	return config;
}

export function stripCandidateFilters(files = []) {
	return files.filter((f) => !CANDIDATE_FILTER_RULES.includes(f));
}

export function buildGroupConfig(baseConfig, group, outputDir, options = {}) {
	if (!BENCH_GROUPS.includes(group)) throw new Error(`未知基准组：${group}`);
	const config = structuredClone(baseConfig);
	config.files = stripCandidateFilters(Array.isArray(config.files) ? config.files : []);
	const ruleIds = GROUP_RULES[group];
	for (const ruleId of ruleIds) {
		const idx = { "esbuild-other-platform": 0, "react-icons": 1, "node-modules-sourcemap": 2 }[ruleId];
		const rule = CANDIDATE_FILTER_RULES[idx];
		if (rule && !config.files.includes(rule)) config.files.push(rule);
	}
	if (group === "E") {
		config.nsis = { ...config.nsis, differentialPackage: false };
	}
	config.directories = { ...config.directories, output: resolve(options.root ?? ROOT, outputDir) };
	return config;
}

export function validateBuildManifestData(manifest, current, artifacts = {}) {
	const errors = [];
	if (!manifest || typeof manifest !== "object") return { ok: false, errors: ["构建元数据缺失或无法解析"] };
	if (manifest.version !== current.version) {
		errors.push(`构建版本不符：元数据 ${manifest.version}，当前 package.json ${current.version}`);
	}
	if (manifest.inputDigest !== current.inputDigest) {
		errors.push("构建输入已变化（源码/配置/锁文件与构建时不一致），拒绝复用旧构建输出");
	}
	if (manifest.commit && current.commit && manifest.commit !== current.commit) {
		errors.push(`提交不一致：构建 ${manifest.commit}，当前 ${current.commit}`);
	}
	if (manifest.lockfileSha256 && current.lockfileSha256 && manifest.lockfileSha256 !== current.lockfileSha256) {
		errors.push("package-lock.json 已变化，请重新构建");
	}
	for (const key of ["node", "npm", "electron", "electronBuilder"]) {
		if (manifest.versions?.[key] && current.versions?.[key] && manifest.versions[key] !== current.versions[key]) {
			errors.push(`工具版本已变化（${key}）：构建 ${manifest.versions[key]}，当前 ${current.versions[key]}`);
		}
	}
	for (const rel of BUILD_ARTIFACTS) {
		if (artifacts[rel] !== true) errors.push(`缺少构建产物：${rel}`);
	}
	return { ok: errors.length === 0, errors };
}

export async function validateBuildManifest(root = ROOT) {
	const manifestFile = join(root, BUILD_MANIFEST_REL);
	const manifest = readJson(manifestFile, null);
	const pkg = readJson(join(root, "package.json"), {});
	const current = {
		version: pkg.version ?? null,
		commit: gitHead(root),
		inputDigest: await computeBuildInputDigest(root),
		lockfileSha256: lockfileSha256(root),
		versions: packageVersions(root),
	};
	const artifacts = {};
	for (const rel of BUILD_ARTIFACTS) artifacts[rel] = existsSync(join(root, rel));
	const result = validateBuildManifestData(manifest, current, artifacts);
	if (!result.ok) {
		throw new Error(
			`构建输出不可复用（${relative(root, manifestFile) || BUILD_MANIFEST_REL}）：\n- ${result.errors.join("\n- ")}\n请先运行 npm run desktop:build`,
		);
	}
	return { ...manifest, manifestFile };
}

export async function runBuild(root = ROOT, options = {}) {
	assertWindowsX64();
	const before = await computeBuildInputDigest(root);
	const inv = npmInvocation();
	const log = options.log ?? ((line) => console.log(line));
	const started = performance.now();
	for (const args of [
		["run", "build"],
		["run", "build:desktop"],
	]) {
		log(`$ ${inv.cmd} ${[...inv.args, ...args].join(" ")}`);
		await new Promise((resolvePromise, reject) => {
			const child = spawn(inv.cmd, [...inv.args, ...args], {
				cwd: root,
				env: process.env,
				stdio: ["ignore", "inherit", "inherit"],
				shell: inv.shell,
				windowsHide: true,
			});
			child.on("error", reject);
			child.on("exit", (code) => {
				if (code === 0) resolvePromise();
				else reject(new Error(`构建命令失败（退出码 ${code}）：npm ${args.join(" ")}`));
			});
		});
	}
	const after = await computeBuildInputDigest(root);
	if (before !== after) {
		throw new Error("构建期间构建输入发生变化，拒绝复用该构建输出；请确认工作区没有并发改动后重新构建");
	}
	const artifacts = {};
	const missing = [];
	for (const rel of BUILD_ARTIFACTS) {
		artifacts[rel] = existsSync(join(root, rel));
		if (!artifacts[rel]) missing.push(rel);
	}
	if (missing.length) throw new Error(`构建产物不完整，缺少：${missing.join(", ")}`);
	const versions = packageVersions(root);
	const manifest = {
		schema: 1,
		createdAt: new Date().toISOString(),
		commit: gitHead(root),
		branch: gitBranch(root),
		version: versions.app,
		lockfileSha256: lockfileSha256(root),
		versions,
		inputDigest: after,
		buildArtifacts: BUILD_ARTIFACTS,
		buildSeconds: Number(((performance.now() - started) / 1000).toFixed(3)),
	};
	writeJsonAtomic(join(root, BUILD_MANIFEST_REL), manifest);
	log(`✓ 构建完成，元数据写入 ${BUILD_MANIFEST_REL}（${manifest.buildSeconds}s）`);
	return manifest;
}

export function detectElectronCache(version, env = process.env) {
	const candidates = [];
	if (env.ELECTRON_CACHE) candidates.push(env.ELECTRON_CACHE);
	if (process.platform === "win32" && env.LOCALAPPDATA) {
		candidates.push(join(env.LOCALAPPDATA, "electron", "Cache"));
	}
	if (env.HOME || env.USERPROFILE) {
		candidates.push(join(env.HOME ?? env.USERPROFILE, ".cache", "electron"));
	}
	if (process.platform === "darwin" && env.HOME) {
		candidates.push(join(env.HOME, "Library", "Caches", "electron"));
	}
	const found = [];
	const scan = (dir, depth) => {
		if (depth < 0 || (found.length > 0 && depth < 1)) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (depth > 0) scan(full, depth - 1);
			} else if (entry.name.includes(version) && entry.name.toLowerCase().endsWith(".zip")) {
				found.push(full);
			}
		}
	};
	for (const dir of new Set(candidates)) {
		if (!existsSync(dir)) continue;
		scan(dir, 2);
	}
	return { hit: found.length > 0, files: found, searched: [...new Set(candidates)] };
}

export function getSigningStatus(exePath) {
	if (!exePath || !existsSync(exePath)) return "Missing";
	if (process.platform !== "win32") return "Unsupported";
	try {
		const ps = spawnSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`(Get-AuthenticodeSignature -LiteralPath '${String(exePath).replace(/'/g, "''")}').Status`,
			],
			{ encoding: "utf8", timeout: 15000, windowsHide: true },
		);
		const text = String(ps.stdout ?? "").trim();
		return text || "Unknown";
	} catch {
		return "Unknown";
	}
}

function spawnWithTimestampedLog(cmd, args, options) {
	return new Promise((resolvePromise, reject) => {
		const started = options.started;
		const events = [];
		const collected = [];
		let pendingOut = "";
		let pendingErr = "";
		const emit = (chunk, isErr) => {
			const text = String(chunk);
			const combined = (isErr ? pendingErr : pendingOut) + text;
			const parts = combined.split(/\r?\n/);
			if (isErr) pendingErr = parts.pop() ?? "";
			else pendingOut = parts.pop() ?? "";
			for (const raw of parts) {
				if (!raw) continue;
				const t = Number(((performance.now() - started) / 1000).toFixed(3));
				const safe = redactSecrets(raw, options.env);
				events.push({ t, text: safe });
				const line = `[+${t.toFixed(2)}s] ${safe}`;
				collected.push(line);
				options.onLine?.(line);
			}
		};
		const child = spawn(cmd, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			shell: options.shell ?? false,
			windowsHide: true,
		});
		child.stdout?.on("data", (c) => emit(c, false));
		child.stderr?.on("data", (c) => emit(c, true));
		child.on("error", reject);
		child.on("close", (code) => {
			for (const pending of [pendingOut, pendingErr]) {
				if (!pending) continue;
				const t = Number(((performance.now() - started) / 1000).toFixed(3));
				const safe = redactSecrets(pending, options.env);
				events.push({ t, text: safe });
				const line = `[+${t.toFixed(2)}s] ${safe}`;
				collected.push(line);
				options.onLine?.(line);
			}
			resolvePromise({ code: code ?? 1, events, log: collected });
		});
	});
}

function findExpectedExe(outputDir, version, productName = "pi-ccui") {
	const direct = join(outputDir, `${productName}-${version}-setup.exe`);
	if (existsSync(direct)) return direct;
	try {
		const candidates = readdirSync(outputDir)
			.filter((f) => f.endsWith("-setup.exe"))
			.map((f) => join(outputDir, f));
		if (candidates.length === 1) return candidates[0];
	} catch {
		// ignore
	}
	return direct;
}

export async function runPackaging(options = {}) {
	const root = resolve(options.root ?? ROOT);
	const group = options.group ?? "D";
	assertWindowsX64();
	const outputDir = resolve(root, options.outputDir ?? "release");
	if (options.mustNotExist && existsSync(outputDir)) {
		throw new Error(`输出目录已存在，拒绝覆盖：${outputDir}`);
	}
	const pkg = readJson(join(root, "package.json"), {});
	const version = pkg.version;
	if (!version) throw new Error("package.json 缺少 version");
	const baseConfig = loadBaseConfig(root);
	const productName = baseConfig.productName ?? "pi-ccui";
	const groupConfig = buildGroupConfig(baseConfig, group, outputDir, { root });
	const tempDir = mkdtempSync(join(tmpdir(), `ccui-builder-${group}-`));
	const configFile = join(tempDir, "electron-builder.json");
	writeFileSync(configFile, JSON.stringify(groupConfig, null, 2));
	const electronVersion = readJson(join(root, "node_modules/electron/package.json"), {})?.version ?? "";
	const cache = detectElectronCache(electronVersion);
	const env = { ...process.env, ...options.env };
	const started = performance.now();
	const onLine =
		options.onLine ??
		((line) => {
			if (!options.quiet) console.log(line);
		});
	let exitCode = 1;
	let events = [];
	let logLines = [];
	let phaseInfo = null;
	let runError = null;
	try {
		// 只认项目内锁定版本的 electron-builder；固定 Windows NSIS x64，禁止隐式 publish。
		const args = [nodeBin(root), "--win", "nsis", "--x64", "--publish", "never", "--config", configFile];
		const result = await spawnWithTimestampedLog(process.execPath, args, {
			cwd: root,
			env,
			started,
			onLine,
		});
		exitCode = result.code;
		events = result.events;
		logLines = result.log;
		if (exitCode !== 0) runError = new Error(`electron-builder 失败，退出码 ${exitCode}`);
	} catch (err) {
		runError = err;
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
	const totalSeconds = Number(((performance.now() - started) / 1000).toFixed(3));
	phaseInfo = parsePhases(events, totalSeconds);
	const exePath = findExpectedExe(outputDir, version, productName);
	const unpackedDir = join(outputDir, "win-unpacked");
	let inspection = null;
	let exeInfo = null;
	let signingStatus = "Missing";
	if (existsSync(exePath)) {
		const stat = statSync(exePath);
		exeInfo = { path: exePath, name: exePath.split(/[\\/]/).pop(), bytes: stat.size };
		try {
			exeInfo.sha256 = await sha256File(exePath);
		} catch {
			exeInfo.sha256 = null;
		}
		signingStatus = getSigningStatus(exePath);
	}
	if (existsSync(unpackedDir)) {
		inspection = inspectPackage(unpackedDir, {
			group,
			expectedVersion: version,
		});
	}
	const metrics = {
		schema: 1,
		group,
		recordedAt: new Date().toISOString(),
		outputDir,
		version,
		command: ["electron-builder", "--win", "nsis", "--x64", "--publish", "never"].join(" "),
		config: {
			file: CONFIG_REL,
			digest: desktopConfigDigest(root),
			filters: groupConfig.files.filter((f) => CANDIDATE_FILTER_RULES.includes(f)),
			differentialPackage: groupConfig.nsis?.differentialPackage !== false,
		},
		exe: exeInfo,
		exeMiB: exeInfo ? formatMiB(exeInfo.bytes) : null,
		unpacked: inspection
			? {
					dir: unpackedDir,
					bytes: inspection.bytes,
					mib: inspection.mib,
					files: inspection.files,
					categories: inspection.categories,
				}
			: null,
		inspection: inspection
			? {
					ok: inspection.ok,
					validation: inspection.validation,
					filterViolationCount: inspection.filterViolationCount,
					filterViolations: inspection.filterViolations.slice(0, 50),
					runtime: inspection.runtime,
				}
			: null,
		phases: phaseInfo,
		totalSeconds,
		cacheHit: cache.hit,
		cacheFiles: cache.files,
		signingStatus,
		exitCode,
		logFile: options.logFile ?? null,
	};
	if (options.logFile) {
		mkdirSync(dirname(options.logFile), { recursive: true });
		writeFileSync(options.logFile, logLines.join("\n") + (logLines.length ? "\n" : ""));
	}
	if (options.metricsFile) {
		writeJsonAtomic(options.metricsFile, metrics);
	}
	if (runError) {
		runError.metrics = metrics;
		throw runError;
	}
	return metrics;
}

export async function packageCommand(options = {}) {
	const root = resolve(options.root ?? ROOT);
	assertWindowsX64();
	const buildManifest = await validateBuildManifest(root);
	const started = performance.now();
	const metrics = await runPackaging({
		root,
		group: "D",
		outputDir: "release",
		metricsFile: options.metricsFile ? resolve(root, options.metricsFile) : null,
		logFile: options.logFile ? resolve(root, options.logFile) : null,
		quiet: options.quiet,
		onLine: options.onLine,
	});
	const inspection = metrics.inspection;
	if (!inspection?.ok) {
		const reasons = [];
		if (inspection?.validation?.errors?.length) reasons.push(...inspection.validation.errors);
		if (inspection?.filterViolationCount) reasons.push(`残留 ${inspection.filterViolationCount} 个应排除文件`);
		if (!metrics.exe) reasons.push("未找到安装包");
		throw new Error(`打包验收失败：\n- ${reasons.join("\n- ") || "未知原因"}`);
	}
	const result = {
		...metrics,
		build: {
			commit: buildManifest.commit,
			version: buildManifest.version,
			inputDigest: buildManifest.inputDigest,
			lockfileSha256: buildManifest.lockfileSha256,
			versions: buildManifest.versions,
		},
		totalWithBuildCheckSeconds: Number(((performance.now() - started) / 1000).toFixed(3)),
	};
	if (options.metricsFile) writeJsonAtomic(resolve(root, options.metricsFile), result);
	return result;
}

function defaultRunId() {
	return new Date().toISOString().replace(/[:.]/g, "-");
}

export async function benchCommand(options = {}) {
	const root = resolve(options.root ?? ROOT);
	assertWindowsX64();
	const groups = options.groups ?? BENCH_GROUPS;
	for (const g of groups) {
		if (!BENCH_GROUPS.includes(g)) throw new Error(`未知基准组：${g}`);
	}
	const runId = options.runId ?? defaultRunId();
	if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error("run-id 只能包含字母、数字、点、下划线和连字符");
	const buildManifest = await validateBuildManifest(root);
	const benchRoot = join(root, "release", "bench", runId);
	if (existsSync(benchRoot)) throw new Error(`基准测试目录已存在，拒绝覆盖：${benchRoot}`);
	mkdirSync(benchRoot, { recursive: true });
	const started = performance.now();
	const results = [];
	let failed = false;
	for (const group of groups) {
		const groupDir = join(benchRoot, group);
		if (existsSync(groupDir)) throw new Error(`基准组目录已存在，拒绝覆盖：${groupDir}`);
		process.stdout.write(`\n=== 基准组 ${group} → ${relative(root, groupDir)} ===\n`);
		let metrics = null;
		try {
			// 每组开始前再次核对构建输入，避免测试期间源码/依赖变化导致不可比。
			await validateBuildManifest(root);
			metrics = await runPackaging({
				root,
				group,
				outputDir: groupDir,
				mustNotExist: true,
				logFile: join(groupDir, "package.log"),
				metricsFile: null,
				onLine: (line) => {
					if (!options.quiet) console.log(line);
				},
			});
			writeJsonAtomic(join(groupDir, "metrics.json"), metrics);
		} catch (err) {
			failed = true;
			const info = err?.metrics ?? {
				group,
				outputDir: groupDir,
				exitCode: 1,
				error: err instanceof Error ? err.message : String(err),
			};
			if (!existsSync(join(groupDir, "metrics.json"))) {
				mkdirSync(groupDir, { recursive: true });
				writeJsonAtomic(join(groupDir, "metrics.json"), info);
			}
			results.push({ group, error: err instanceof Error ? err.message : String(err), metrics: info });
			console.error(`✗ 基准组 ${group} 失败：${err instanceof Error ? err.message : String(err)}`);
			break;
		}
		results.push({ group, metrics });
		console.log(
			`✓ 组 ${group}: EXE ${metrics.exeMiB} MiB, 展开 ${metrics.unpacked?.mib ?? "?"} MiB / ${metrics.unpacked?.files ?? "?"} 文件, 打包 ${metrics.totalSeconds}s, 违规 ${metrics.inspection?.filterViolationCount ?? "?"}`,
		);
	}
	const summary = {
		schema: 1,
		runId,
		recordedAt: new Date().toISOString(),
		build: {
			commit: buildManifest.commit,
			version: buildManifest.version,
			inputDigest: buildManifest.inputDigest,
			lockfileSha256: buildManifest.lockfileSha256,
			versions: buildManifest.versions,
		},
		groups: results.map((r) => ({
			group: r.group,
			error: r.error ?? null,
			exeBytes: r.metrics.exe?.bytes ?? null,
			exeMiB: r.metrics.exeMiB ?? null,
			unpackedBytes: r.metrics.unpacked?.bytes ?? null,
			unpackedMiB: r.metrics.unpacked?.mib ?? null,
			files: r.metrics.unpacked?.files ?? null,
			filterViolationCount: r.metrics.inspection?.filterViolationCount ?? null,
			validationOk: r.metrics.inspection?.validation?.ok ?? null,
			totalSeconds: r.metrics.totalSeconds ?? null,
			cacheHit: r.metrics.cacheHit ?? null,
			signingStatus: r.metrics.signingStatus ?? null,
			phases: r.metrics.phases?.stages ?? null,
			dir: `release/bench/${runId}/${r.group}`,
		})),
		totalSeconds: Number(((performance.now() - started) / 1000).toFixed(3)),
		failed,
	};
	writeJsonAtomic(join(benchRoot, "summary.json"), summary);
	console.log(`\n基准结果：${relative(root, join(benchRoot, "summary.json"))}`);
	if (failed) process.exitCode = 1;
	return summary;
}

function parseCliArgs(argv) {
	const [command = "package", ...rest] = argv;
	const out = { command };
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--groups")
			out.groups = rest[++i]
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		else if (a === "--run-id") out.runId = rest[++i];
		else if (a === "--metrics") out.metricsFile = rest[++i];
		else if (a === "--log-file") out.logFile = rest[++i];
		else if (a === "--quiet") out.quiet = true;
		else if (a === "--root") out.root = rest[++i];
		else throw new Error(`未知参数：${a}`);
	}
	return out;
}

export async function main(argv = process.argv.slice(2)) {
	const opts = parseCliArgs(argv);
	if (opts.command === "build") {
		await runBuild(resolve(opts.root ?? ROOT));
		return;
	}
	if (opts.command === "package") {
		const result = await packageCommand(opts);
		console.log(
			`✓ 打包完成：${result.exe?.path}（${result.exeMiB} MiB，${result.totalSeconds}s，签名：${result.signingStatus}，过滤违规：${result.inspection.filterViolationCount}）`,
		);
		return;
	}
	if (opts.command === "bench") {
		await benchCommand(opts);
		return;
	}
	throw new Error(`未知子命令：${opts.command}（可用：build / package / bench）`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	main().catch((err) => {
		console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
