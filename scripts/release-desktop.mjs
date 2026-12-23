#!/usr/bin/env node
/**
 * release-desktop.mjs — 分阶段 GitHub Release 发布脚本（plan / prepare / draft / upload / publish）。
 *
 * 设计目标：
 *   - 本地准备与远端操作分离，失败后可按阶段恢复；
 *   - 远端上传先查同名资产，摘要一致直接成功，不重复传输；
 *   - 网络短暂中断时回查草稿/资产；不完整或摘要不符立即停止，不覆盖、不删除远端文件；
 *   - 所有远端命令固定 --repo ccask7/pi-ui，禁止强推或自动移动 tag。
 *
 * 用法见 desktop/README.md 与 docs/desktop-release-optimization.md。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { desktopConfigDigest, npmInvocation, redactSecrets, sha256File, writeJsonAtomic } from "./desktop-package.mjs";
import { verifyPackagedEsbuild } from "./inspect-desktop-package.mjs";

export const REPO = "ccask7/pi-ui";
export const REPO_SLUG = "github.com/ccask7/pi-ui";
export const RUNS_DIR = "release/runs";
export const UPLOAD_RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

export const DEFAULT_CHECKS = [
	{ name: "format:check", args: ["run", "format:check"] },
	{ name: "lint", args: ["run", "lint"] },
	{ name: "check:protocol", args: ["run", "check:protocol"] },
	{ name: "i18n:diff", args: ["run", "i18n:diff"] },
	{ name: "typecheck", args: ["run", "typecheck"] },
	{ name: "build", args: ["run", "desktop:build"], checkTrackedAfter: true },
	{ name: "build:extension", args: ["run", "build:extension"] },
	{ name: "test", args: ["test"] },
	{ name: "test:plugins", args: ["run", "test:plugins"] },
	{ name: "test:smoke", args: ["run", "test:smoke"] },
];

export function assetNameFor(version) {
	return `pi-ccui-${version}-setup.exe`;
}

export function tagFor(version) {
	return `v${version}`;
}

export function normalizeNewlines(text) {
	return String(text ?? "")
		.replace(/\r\n?/g, "\n")
		.trim();
}

export function normalizeRepoUrl(url) {
	let s = String(url ?? "").trim();
	if (!s) return "";
	if (s.startsWith("git@")) {
		s = s.replace(/^git@([^:]+):(.+)$/, "https://$1/$2");
	} else if (s.startsWith("ssh://")) {
		s = s.replace(/^ssh:\/\/(?:[^/]+@)?([^/]+)\//i, "https://$1/");
	}
	s = s.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
	s = s.replace(/\.git$/i, "").replace(/\/+$/, "");
	return s.toLowerCase();
}

export function isTransientUploadError(error) {
	const text =
		typeof error === "string" ? error : `${error?.message ?? ""} ${error?.stderr ?? ""} ${error?.stdout ?? ""}`.trim();
	if (!text) return false;
	if (/\b(401|403|404|422)\b/.test(text)) return false;
	if (/permission|forbidden|unauthorized|rate limit|not found|unprocessable/i.test(text)) return false;
	return /empty reply|timeout|timed out|etimedout|econnreset|econnrefused|socket hang up|network|temporarily unavailable|bad gateway|gateway timeout|service unavailable|\b(429|500|502|503|504)\b/i.test(
		text,
	);
}

export function normalizeDigest(digest) {
	if (!digest) return null;
	const text = String(digest).trim();
	return text.replace(/^sha256:/i, "").toLowerCase() || null;
}

export function parseLsRemoteTag(output, tag) {
	const lines = String(output ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	let direct = null;
	let peeled = null;
	for (const line of lines) {
		const m = /^([0-9a-f]{40,64})\s+(.+)$/i.exec(line);
		if (!m) continue;
		const sha = m[1].toLowerCase();
		const ref = m[2].trim();
		if (ref === `refs/tags/${tag}^{}`) peeled = sha;
		else if (ref === `refs/tags/${tag}`) direct = sha;
	}
	return peeled ?? direct;
}

export function extractChangelogSection(changelog, version) {
	const lines = String(changelog ?? "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
	const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const startRe = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\s|$)`);
	const start = lines.findIndex((line) => startRe.test(line));
	if (start < 0) throw new Error(`CHANGELOG.md 中找不到版本 ${version} 的小节`);
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		if (/^##\s+/.test(lines[i])) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join("\n").trim() + "\n";
}

export async function defaultExec(cmd, args, options = {}) {
	let realCmd = cmd;
	let realArgs = args;
	if (cmd === "npm") {
		const inv = npmInvocation();
		realCmd = inv.cmd;
		realArgs = [...inv.args, ...args];
		return await new Promise((resolvePromise, reject) => {
			const child = spawn(realCmd, realArgs, {
				cwd: options.cwd,
				env: { ...process.env, ...options.env },
				stdio: ["ignore", "pipe", "pipe"],
				shell: inv.shell,
				windowsHide: true,
			});
			let stdout = "";
			let stderr = "";
			child.stdout?.on("data", (d) => (stdout += String(d)));
			child.stderr?.on("data", (d) => (stderr += String(d)));
			child.on("error", reject);
			child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
		});
	}
	return await new Promise((resolvePromise, reject) => {
		const child = spawn(realCmd, realArgs, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (d) => (stdout += String(d)));
		child.stderr?.on("data", (d) => (stderr += String(d)));
		child.on("error", reject);
		child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
	});
}

export function createContext(overrides = {}) {
	const root = resolve(overrides.root ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
	return {
		root,
		repo: REPO,
		exec: overrides.exec ?? defaultExec,
		now: overrides.now ?? (() => performance.now()),
		sleep: overrides.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
		log: overrides.log ?? ((line) => console.log(line)),
		env: overrides.env ?? process.env,
	};
}

export async function sh(ctx, cmd, args, options = {}) {
	const res = await ctx.exec(cmd, args, {
		cwd: options.cwd ?? ctx.root,
		env: options.env ?? ctx.env,
	});
	if (!res || typeof res.code !== "number") return { code: 1, stdout: "", stderr: "无执行结果" };
	return { code: res.code, stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

function errorFromResult(label, res, env = process.env) {
	const detail = redactSecrets((res.stderr || res.stdout || "").trim().slice(0, 800), env);
	return new Error(`${label} 失败（退出码 ${res.code}）${detail ? `：${detail}` : ""}`);
}

export async function mustSh(ctx, cmd, args, label = `${cmd} ${args.join(" ")}`, options = {}) {
	const res = await sh(ctx, cmd, args, options);
	if (res.code !== 0) {
		const err = errorFromResult(label, res, ctx.env ?? process.env);
		err.exitCode = res.code;
		err.stdout = res.stdout;
		err.stderr = res.stderr;
		throw err;
	}
	return res.stdout.trim();
}

async function gitSh(ctx, args, options = {}) {
	return await sh(ctx, "git", args, options);
}

async function gitMust(ctx, args, options = {}) {
	return await mustSh(ctx, "git", args, `git ${args.join(" ")}`, options);
}

async function ghSh(ctx, args) {
	return await sh(ctx, "gh", args);
}

async function ghMust(ctx, args, label = `gh ${args.slice(0, 4).join(" ")}`) {
	return await mustSh(ctx, "gh", args, label);
}

async function ghJson(ctx, args, label) {
	const out = await ghMust(ctx, args, label);
	try {
		return JSON.parse(out);
	} catch (err) {
		throw new Error(`${label ?? "gh api"} 返回无法解析的 JSON：${err instanceof Error ? err.message : String(err)}`);
	}
}

export async function assertOriginRepo(ctx) {
	const url = await gitMust(ctx, ["remote", "get-url", "origin"], {});
	if (normalizeRepoUrl(url) !== REPO_SLUG) {
		throw new Error(`origin 必须是 ${REPO}（实际：${url}）；拒绝操作其它仓库`);
	}
	return url;
}

export async function remoteTagCommit(ctx, tag) {
	const out = await mustSh(
		ctx,
		"git",
		["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
		`git ls-remote origin refs/tags/${tag}`,
	);
	return parseLsRemoteTag(out, tag);
}

export async function localTagCommit(ctx, tag) {
	const res = await gitSh(ctx, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
	if (res.code !== 0) return null;
	const out = res.stdout.trim().toLowerCase();
	return /^[0-9a-f]{40,64}$/.test(out) ? out : null;
}

export async function verifyRemoteTag(ctx, tag, commit) {
	const actual = await remoteTagCommit(ctx, tag);
	if (!actual) throw new Error(`远端不存在 tag ${tag}`);
	if (actual !== String(commit).toLowerCase()) {
		throw new Error(`远端 tag ${tag} 指向 ${actual}，与清单提交 ${commit} 不一致；禁止移动 tag`);
	}
	return actual;
}

export function assertWindowsX64Host() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new Error(`桌面发布只支持 Windows x64（当前 ${process.platform}/${process.arch}）`);
	}
}

export async function sha256Buffer(data) {
	return createHash("sha256").update(data).digest("hex");
}

function relPosix(root, file) {
	return relative(root, file).replace(/\\/g, "/");
}

function resolveManifestFile(root, rel) {
	if (!rel || typeof rel !== "string" || rel.includes("\0") || /^[a-zA-Z]:/.test(rel) || rel.startsWith("/")) {
		throw new Error(`清单文件路径不合法：${rel}`);
	}
	const full = resolve(root, rel);
	const rootResolved = resolve(root);
	if (!(full === rootResolved || full.startsWith(rootResolved + (process.platform === "win32" ? "\\" : "/")))) {
		throw new Error(`清单文件路径越界：${rel}`);
	}
	return full;
}

export async function verifyLocalManifest(ctx, manifestPath, options = {}) {
	const fullManifestPath = resolve(ctx.root, manifestPath);
	if (!existsSync(fullManifestPath)) throw new Error(`找不到清单：${fullManifestPath}`);
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(fullManifestPath, "utf8"));
	} catch (err) {
		throw new Error(`清单无法解析：${err instanceof Error ? err.message : String(err)}`);
	}
	const errors = [];
	if (!manifest || manifest.schema !== 1) errors.push("schema 必须为 1");
	if (manifest.repo !== REPO) errors.push(`repo 必须为 ${REPO}`);
	if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
		errors.push("version 必须为 x.y.z");
	}
	if (manifest.tag !== tagFor(manifest.version)) errors.push("tag 与 version 不一致");
	if (typeof manifest.commit !== "string" || !/^[0-9a-f]{40,64}$/i.test(manifest.commit)) {
		errors.push("commit 必须为完整 commit SHA");
	}
	const expectedName = assetNameFor(manifest.version);
	if (manifest.asset?.name !== expectedName) errors.push(`资产名必须为 ${expectedName}`);
	if (typeof manifest.asset?.bytes !== "number" || manifest.asset.bytes <= 0) errors.push("asset.bytes 无效");
	if (!/^[0-9a-f]{64}$/i.test(String(manifest.asset?.sha256 ?? ""))) errors.push("asset.sha256 无效");
	if (!manifest.notes?.file || !/^[0-9a-f]{64}$/i.test(String(manifest.notes?.sha256 ?? ""))) {
		errors.push("notes 文件/摘要缺失");
	}
	if (options.requireAccepted !== false) {
		if (manifest.validation?.ok !== true) errors.push("包尚未通过验收（validation.ok != true）");
		if (manifest.validation?.assetSha256 !== manifest.asset?.sha256) {
			errors.push("验收结果未绑定到当前安装包摘要（validation.assetSha256 不一致）");
		}
		if (Array.isArray(manifest.validation?.checks)) {
			const bad = manifest.validation.checks.filter((c) => c.exitCode !== 0);
			if (bad.length) errors.push(`检查未通过：${bad.map((c) => c.name).join(", ")}`);
		}
	}
	if (errors.length) throw new Error(`清单校验失败：\n- ${errors.join("\n- ")}`);
	let assetPath = null;
	let notesPath = null;
	try {
		assetPath = resolveManifestFile(ctx.root, manifest.asset.file);
	} catch (err) {
		errors.push(err.message);
	}
	try {
		notesPath = resolveManifestFile(ctx.root, manifest.notes.file);
	} catch (err) {
		errors.push(err.message);
	}
	if (assetPath) {
		if (!existsSync(assetPath)) errors.push(`安装包不存在：${manifest.asset.file}`);
		else {
			const stat = statSync(assetPath);
			if (stat.size !== manifest.asset.bytes) {
				errors.push(`安装包大小不符：清单 ${manifest.asset.bytes}，实际 ${stat.size}`);
			}
			const actualSha = await sha256File(assetPath);
			if (actualSha !== String(manifest.asset.sha256).toLowerCase()) {
				errors.push(`安装包 SHA-256 不符：清单 ${manifest.asset.sha256}，实际 ${actualSha}`);
			}
		}
	}
	if (notesPath) {
		if (!existsSync(notesPath)) errors.push(`发布说明不存在：${manifest.notes.file}`);
		else {
			const notesSha = await sha256Buffer(readFileSync(notesPath));
			if (notesSha !== String(manifest.notes.sha256).toLowerCase()) {
				errors.push(`发布说明 SHA-256 不符：清单 ${manifest.notes.sha256}，实际 ${notesSha}`);
			}
		}
	}
	if (errors.length) throw new Error(`清单校验失败：\n- ${errors.join("\n- ")}`);
	return { manifest, manifestPath: fullManifestPath, assetPath, notesPath };
}

function updateManifestFile(manifestPath, patch) {
	const current = JSON.parse(readFileSync(manifestPath, "utf8"));
	const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
	writeJsonAtomic(manifestPath, next);
	return next;
}

export async function planRelease(ctx) {
	const pkg = JSON.parse(readFileSync(join(ctx.root, "package.json"), "utf8"));
	const version = pkg.version;
	const fullCommit = (await gitMust(ctx, ["rev-parse", "HEAD"])).toLowerCase();
	const branch = (await gitSh(ctx, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim() || "main";
	const tag = tagFor(version);
	const runDir = `${RUNS_DIR}/${version}/${fullCommit}`;
	return {
		repo: REPO,
		version,
		tag,
		commit: fullCommit,
		branch,
		files: {
			installer: `release/${assetNameFor(version)}`,
			runDir,
			manifest: `${runDir}/manifest.json`,
			notes: `${runDir}/release-notes.md`,
			packageLog: `${runDir}/package.log`,
			packageMetrics: `${runDir}/package-metrics.json`,
		},
		steps: [
			"prepare：本地检查、构建、打包、校验并生成 manifest.json",
			"draft：校验 origin/tag，推送分支与 tag，创建或复用草稿 Release",
			"upload：校验本地摘要、远端 tag、草稿和同名资产，按需上传",
			"publish：核对提交、说明、资产摘要后取消草稿并回读稳定版接口",
		],
		readonly: true,
	};
}

async function runCheck(ctx, check) {
	const started = ctx.now();
	const res = await sh(ctx, "npm", check.args);
	const seconds = Number(((ctx.now() - started) / 1000).toFixed(3));
	return { name: check.name, command: `npm ${check.args.join(" ")}`, exitCode: res.code, seconds, stderr: res.stderr };
}

export async function prepareRelease(ctx, options = {}) {
	assertWindowsX64Host();
	const fullCommit = await gitMust(ctx, ["rev-parse", "HEAD"]);
	const branch = (await gitSh(ctx, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim() || "main";
	if (branch === "HEAD") throw new Error("发布准备必须在命名分支上进行（当前为 detached HEAD）");
	const pkg = JSON.parse(readFileSync(join(ctx.root, "package.json"), "utf8"));
	const version = pkg.version;
	const tag = tagFor(version);
	if (!/^\d+\.\d+\.\d+$/.test(String(version ?? ""))) throw new Error("package.json version 非法");
	const status = await gitMust(ctx, ["status", "--porcelain", "--untracked-files=all"]);
	if (status.trim()) {
		throw new Error("工作区不干净：发布准备必须在锁定提交的干净目录执行（release/ 等忽略文件不算）");
	}
	const runDir = join(ctx.root, RUNS_DIR, version, fullCommit);
	const manifestPath = join(runDir, "manifest.json");
	if (existsSync(manifestPath)) {
		const existing = await verifyLocalManifest(ctx, manifestPath);
		if (existing.manifest.commit !== fullCommit || existing.manifest.version !== version) {
			throw new Error("已有清单与当前提交/版本不一致，拒绝复用");
		}
		ctx.log(`复用已验收安装包清单：${manifestPath}`);
		return { manifest: existing.manifest, manifestPath, reused: true };
	}
	mkdirSync(runDir, { recursive: true });
	const totalStarted = ctx.now();
	const checks = [];
	for (const check of DEFAULT_CHECKS) {
		ctx.log(`检查：${check.name}`);
		const result = await runCheck(ctx, check);
		checks.push(result);
		if (result.exitCode !== 0) {
			throw new Error(
				`检查失败：${check.name}（退出码 ${result.exitCode}）${redactSecrets(result.stderr.trim().slice(0, 400))}`,
			);
		}
		if (check.checkTrackedAfter) {
			const diff = await gitMust(ctx, ["status", "--porcelain", "--untracked-files=no"]);
			if (diff.trim()) {
				throw new Error(`正式构建后跟踪文件出现差异，停止发布：\n${diff.trim().slice(0, 800)}`);
			}
		}
	}
	const packageMetricsRel = relPosix(ctx.root, join(runDir, "package-metrics.json"));
	const packageLogRel = relPosix(ctx.root, join(runDir, "package.log"));
	const packageStarted = ctx.now();
	ctx.log("打包：npm run desktop:package");
	const packageRes = await sh(ctx, "npm", [
		"run",
		"desktop:package",
		"--",
		"--metrics",
		packageMetricsRel,
		"--log-file",
		packageLogRel,
	]);
	const packageSeconds = Number(((ctx.now() - packageStarted) / 1000).toFixed(3));
	if (packageRes.code !== 0) {
		throw new Error(`桌面打包失败（退出码 ${packageRes.code}）：${redactSecrets(packageRes.stderr.slice(0, 500))}`);
	}
	const packageMetricsPath = join(ctx.root, packageMetricsRel);
	const packageMetrics = JSON.parse(readFileSync(packageMetricsPath, "utf8"));
	const sourceExe = join(ctx.root, packageMetrics.exe?.path ?? join(ctx.root, "release", assetNameFor(version)));
	if (!existsSync(sourceExe)) throw new Error(`找不到安装包：${sourceExe}`);
	const sourceStat = statSync(sourceExe);
	const sourceSha = await sha256File(sourceExe);
	const destExe = join(runDir, assetNameFor(version));
	if (resolve(sourceExe) !== resolve(destExe)) copyFileSync(sourceExe, destExe);
	if (existsSync(destExe) && statSync(destExe).size !== sourceStat.size) {
		throw new Error("复制的安装包大小与源文件不一致");
	}
	const destSha = await sha256File(destExe);
	if (destSha !== sourceSha) throw new Error("复制的安装包摘要与源文件不一致");
	let runtime;
	try {
		runtime = verifyPackagedEsbuild(join(ctx.root, "release", "win-unpacked"), {
			exe: join(ctx.root, "release", "win-unpacked", "pi-ccui.exe"),
		});
	} catch (err) {
		runtime = { ok: false, skipped: false, error: err instanceof Error ? err.message : String(err) };
	}
	if (!runtime.ok && !runtime.skipped) throw new Error(`包内运行时验收失败：${runtime.error ?? "未知原因"}`);
	if (!packageMetrics.inspection?.ok) throw new Error("打包产物验收未通过");
	const notesText = options.notesFile
		? readFileSync(resolve(ctx.root, options.notesFile), "utf8")
		: extractChangelogSection(readFileSync(join(ctx.root, "CHANGELOG.md"), "utf8"), version);
	const notesPath = join(runDir, "release-notes.md");
	writeFileSync(notesPath, notesText.replace(/\r\n?/g, "\n"));
	const notesSha = await sha256Buffer(readFileSync(notesPath));
	const configDigest = desktopConfigDigest(ctx.root);
	const buildManifest = existsSync(join(ctx.root, "dist", "desktop-build-manifest.json"))
		? JSON.parse(readFileSync(join(ctx.root, "dist", "desktop-build-manifest.json"), "utf8"))
		: null;
	const shortRunDir = relPosix(ctx.root, runDir);
	const manifest = {
		schema: 1,
		repo: REPO,
		version,
		tag,
		commit: fullCommit,
		branch,
		configDigest,
		createdAt: new Date().toISOString(),
		asset: {
			name: assetNameFor(version),
			file: `${shortRunDir}/${assetNameFor(version)}`,
			bytes: sourceStat.size,
			sha256: destSha,
		},
		notes: {
			file: `${shortRunDir}/release-notes.md`,
			sha256: notesSha,
		},
		build: buildManifest
			? {
					commit: buildManifest.commit,
					inputDigest: buildManifest.inputDigest,
					lockfileSha256: buildManifest.lockfileSha256,
					versions: buildManifest.versions,
				}
			: null,
		validation: {
			ok: true,
			assetSha256: destSha,
			checks: checks.map(({ name, command, exitCode, seconds }) => ({ name, command, exitCode, seconds })),
			package: {
				ok: packageMetrics.inspection.ok,
				validation: packageMetrics.inspection.validation,
				filterViolationCount: packageMetrics.inspection.filterViolationCount,
				signingStatus: packageMetrics.signingStatus,
				exe: packageMetrics.exe,
				unpacked: packageMetrics.unpacked,
				phases: packageMetrics.phases,
			},
			runtime,
			runtimeCheckBoundTo: "release/win-unpacked",
		},
		timings: {
			checksSeconds: Number(checks.reduce((sum, c) => sum + c.seconds, 0).toFixed(3)),
			packageSeconds,
			packagePhases: packageMetrics.phases,
			totalSeconds: Number(((ctx.now() - totalStarted) / 1000).toFixed(3)),
		},
		draftId: null,
		assetId: null,
	};
	// 说明摘要/验收摘要已在 manifest 中绑定到 destSha；写清单用临时文件再改名。
	writeJsonAtomic(manifestPath, manifest);
	ctx.log(`清单已生成：${manifestPath}`);
	return { manifest, manifestPath, reused: false };
}

export async function listReleases(ctx) {
	const data = await ghJson(
		ctx,
		["api", "--paginate", "--slurp", `repos/${REPO}/releases?per_page=100`],
		"列出 GitHub Releases",
	);
	if (!Array.isArray(data)) throw new Error("GitHub Releases 返回格式异常");
	if (data.length > 0 && Array.isArray(data[0])) return data.flat();
	return data;
}

export async function getReleaseById(ctx, id) {
	return await ghJson(ctx, ["api", `repos/${REPO}/releases/${id}`], `读取 Release ${id}`);
}

export async function findReleaseByTag(ctx, tag) {
	const releases = await listReleases(ctx);
	const matches = releases.filter((r) => r?.tag_name === tag);
	if (matches.length === 0) return null;
	const published = matches.filter((r) => !r.draft);
	if (published.length > 0) return published[0];
	if (matches.length > 1) throw new Error(`发现多个同 tag 草稿：${tag}`);
	return matches[0];
}

export function bodyMatchesNotes(body, notesText) {
	return normalizeNewlines(body) === normalizeNewlines(notesText);
}

export async function verifyRemoteAsset(ctx, release, expected) {
	const assets = Array.isArray(release?.assets) ? release.assets : [];
	const sameName = assets.filter((a) => a?.name === expected.name);
	if (sameName.length === 0) return { exists: false, ok: false };
	if (sameName.length > 1) {
		return {
			exists: true,
			ok: false,
			assetId: sameName[0]?.id ?? null,
			reason: `远端存在多个同名资产（${sameName.length} 个）`,
		};
	}
	const asset = sameName[0];
	const assetId = asset.id ?? null;
	if (asset.state !== "uploaded") {
		return {
			exists: true,
			ok: false,
			assetId,
			asset,
			reason: `资产状态为 ${asset.state ?? "(缺失)"}（尚未完整上传）`,
		};
	}
	if (Number(asset.size) !== Number(expected.bytes)) {
		return {
			exists: true,
			ok: false,
			assetId,
			asset,
			reason: `资产大小不符：期望 ${expected.bytes}，远端 ${asset.size ?? "(缺失)"}`,
		};
	}
	const remoteDigest = normalizeDigest(asset.digest);
	if (remoteDigest) {
		if (remoteDigest !== String(expected.sha256).toLowerCase()) {
			return {
				exists: true,
				ok: false,
				assetId,
				asset,
				digest: remoteDigest,
				reason: `资产摘要不符：期望 ${expected.sha256}，远端 ${remoteDigest}`,
			};
		}
		return { exists: true, ok: true, assetId, asset, digest: remoteDigest, downloaded: false };
	}
	// 远端未提供 digest：下载到临时目录计算 SHA-256；只有大小相同不足以通过。
	const tempRoot = join(ctx.root, "release", ".asset-check");
	mkdirSync(tempRoot, { recursive: true });
	const tempDir = join(tempRoot, `asset-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
	try {
		await ghMust(
			ctx,
			[
				"release",
				"download",
				release.tag_name,
				"--repo",
				REPO,
				"--pattern",
				expected.name,
				"--dir",
				tempDir,
				"--clobber",
			],
			`下载远端资产 ${expected.name}`,
		);
		const downloaded = join(tempDir, expected.name);
		if (!existsSync(downloaded)) {
			return { exists: true, ok: false, assetId, asset, reason: "下载远端资产后未找到文件" };
		}
		const actual = await sha256File(downloaded);
		if (actual !== String(expected.sha256).toLowerCase()) {
			return {
				exists: true,
				ok: false,
				assetId,
				asset,
				digest: actual,
				reason: `下载资产摘要不符：期望 ${expected.sha256}，实际 ${actual}`,
			};
		}
		return { exists: true, ok: true, assetId, asset, digest: actual, downloaded: true };
	} finally {
		try {
			await import("node:fs/promises").then((fs) => fs.rm(tempDir, { recursive: true, force: true }));
		} catch {
			// ignore cleanup failure
		}
	}
}

function throwAssetProblem(context, check) {
	const details = [
		context,
		check?.assetId != null ? `资产 ID：${check.assetId}` : null,
		check?.asset?.state ? `状态：${check.asset.state}` : null,
		check?.reason ?? null,
	].filter(Boolean);
	throw new Error(details.join("；"));
}

export async function draftRelease(ctx, options) {
	if (!options?.manifestPath) throw new Error("draft 需要 --manifest <清单路径>");
	const verified = await verifyLocalManifest(ctx, options.manifestPath);
	const m = verified.manifest;
	await assertOriginRepo(ctx);
	const commit = m.commit.toLowerCase();
	const localTag = await localTagCommit(ctx, m.tag);
	if (localTag && localTag !== commit) {
		throw new Error(`本地 tag ${m.tag} 指向 ${localTag}，与清单提交 ${commit} 不一致；禁止移动 tag`);
	}
	const remoteBefore = await remoteTagCommit(ctx, m.tag);
	if (remoteBefore && remoteBefore !== commit) {
		throw new Error(`远端 tag ${m.tag} 指向 ${remoteBefore}，与清单提交 ${commit} 不一致；禁止移动 tag`);
	}
	if (!localTag) await gitMust(ctx, ["tag", m.tag, commit]);
	const branch = m.branch || "main";
	const pushBranch = await gitSh(ctx, ["push", "origin", `${commit}:refs/heads/${branch}`]);
	if (pushBranch.code !== 0) throw errorFromResult(`推送分支 ${branch}`, pushBranch, ctx.env ?? process.env);
	if (!remoteBefore) {
		const pushTag = await gitSh(ctx, ["push", "origin", `refs/tags/${m.tag}`]);
		if (pushTag.code !== 0) {
			// 响应丢失时先核对远端 tag，避免误判失败重推。
			const afterPush = await remoteTagCommit(ctx, m.tag);
			if (afterPush !== commit) throw errorFromResult(`推送 tag ${m.tag}`, pushTag, ctx.env ?? process.env);
		}
	}
	await verifyRemoteTag(ctx, m.tag, commit);
	const releases = await listReleases(ctx);
	const sameTag = releases.filter((r) => r?.tag_name === m.tag);
	const drafts = sameTag.filter((r) => r.draft === true);
	const publicOnes = sameTag.filter((r) => !r.draft);
	if (drafts.length > 1) throw new Error(`远端存在多个 ${m.tag} 草稿，无法确定复用哪一个`);
	if (drafts.length === 0 && publicOnes.length > 0) {
		throw new Error(`远端已存在公开的 ${m.tag} Release；请走 publish 验收流程，不新建草稿`);
	}
	const notesText = readFileSync(verified.notesPath, "utf8");
	let draft = drafts[0] ?? null;
	let created = false;
	let recovered = false;
	if (!draft) {
		const createRes = await ghSh(ctx, [
			"release",
			"create",
			m.tag,
			"--repo",
			REPO,
			"--draft",
			"--verify-tag",
			"--title",
			m.tag,
			"--notes-file",
			verified.notesPath,
		]);
		let after;
		try {
			after = await listReleases(ctx);
		} catch (err) {
			throw new Error(
				`创建草稿后查询失败（不能假设草稿不存在）：${redactSecrets(err instanceof Error ? err.message : String(err))}`,
			);
		}
		const found = after.filter((r) => r?.tag_name === m.tag && r.draft === true);
		if (found.length > 1) throw new Error(`创建草稿后发现多个 ${m.tag} 草稿`);
		if (found.length === 0) {
			if (createRes.code !== 0) throw errorFromResult("创建 GitHub 草稿", createRes, ctx.env ?? process.env);
			throw new Error(`创建草稿后未能查询到 ${m.tag} 草稿`);
		}
		draft = found[0];
		created = true;
		recovered = createRes.code !== 0;
	}
	if (draft.tag_name !== m.tag) throw new Error(`草稿 tag 不符：${draft.tag_name}`);
	if (draft.draft !== true) throw new Error(`目标 Release 不是草稿：${m.tag}`);
	if (draft.body !== undefined && !bodyMatchesNotes(draft.body, notesText)) {
		throw new Error("草稿发布说明与本地 release-notes.md 不一致；停止操作，请人工核对");
	}
	updateManifestFile(verified.manifestPath, { draftId: draft.id ?? null });
	ctx.log(
		`草稿 Release：${m.tag}（id=${draft.id}${created ? (recovered ? "，创建响应丢失后已回查复用" : "，已创建") : "，已复用"}）`,
	);
	return { draft, manifestPath: verified.manifestPath, created, recovered };
}

async function verifyUploadedAssetAfterWrite(ctx, releaseId, tag, expected) {
	const release = await getReleaseById(ctx, releaseId);
	if (!release || String(release.tag_name) !== tag) throw new Error(`回读 Release ${releaseId} 失败或 tag 不符`);
	const check = await verifyRemoteAsset(ctx, release, expected);
	if (!check.ok) throwAssetProblem("上传后回读资产校验失败", check);
	return { release, check };
}

export async function uploadRelease(ctx, options) {
	if (!options?.manifestPath) throw new Error("upload 需要 --manifest <清单路径>");
	const verified = await verifyLocalManifest(ctx, options.manifestPath);
	const m = verified.manifest;
	await verifyRemoteTag(ctx, m.tag, m.commit);
	let release = null;
	if (m.draftId != null) {
		release = await getReleaseById(ctx, m.draftId);
		if (String(release?.tag_name) !== m.tag) throw new Error(`草稿 ID ${m.draftId} 的 tag 与清单不符`);
	} else {
		release = await findReleaseByTag(ctx, m.tag);
	}
	if (!release) throw new Error(`找不到草稿 Release：${m.tag}`);
	if (release.draft !== true) throw new Error(`目标 Release 不是草稿（可能已发布）：${m.tag}`);
	const releaseId = release.id;
	const existing = await verifyRemoteAsset(ctx, release, m.asset);
	if (existing.exists) {
		if (!existing.ok) throwAssetProblem("远端同名资产不完整或摘要不符，已停止（不覆盖/不删除）", existing);
		updateManifestFile(verified.manifestPath, { assetId: existing.assetId });
		ctx.log(`远端已存在完整资产（id=${existing.assetId}），跳过上传`);
		return { uploaded: false, verified: true, assetId: existing.assetId, releaseId };
	}
	let lastError = null;
	for (let attempt = 0; attempt <= UPLOAD_RETRY_DELAYS_MS.length; attempt++) {
		const uploadRes = await ghSh(ctx, ["release", "upload", m.tag, verified.assetPath, "--repo", REPO]);
		if (uploadRes.code === 0) {
			const { check } = await verifyUploadedAssetAfterWrite(ctx, releaseId, m.tag, m.asset);
			updateManifestFile(verified.manifestPath, { assetId: check.assetId });
			ctx.log(`资产上传成功（id=${check.assetId}）`);
			return { uploaded: true, verified: true, assetId: check.assetId, releaseId };
		}
		const uploadError = errorFromResult("上传安装包", uploadRes, ctx.env ?? process.env);
		lastError = uploadError;
		if (!isTransientUploadError(uploadError)) throw uploadError;
		// 网络异常：先回查草稿资产；查询失败不能当成资产不存在。
		let after;
		try {
			after = await getReleaseById(ctx, releaseId);
		} catch (queryErr) {
			throw new Error(
				`上传异常且回查草稿失败（不能假设资产缺失）：${redactSecrets(queryErr instanceof Error ? queryErr.message : String(queryErr))}`,
			);
		}
		const check = await verifyRemoteAsset(ctx, after, m.asset);
		if (check.exists) {
			if (check.ok) {
				updateManifestFile(verified.manifestPath, { assetId: check.assetId });
				ctx.log(`上传响应异常但远端资产已完整（id=${check.assetId}），按成功处理`);
				return { uploaded: true, recovered: true, verified: true, assetId: check.assetId, releaseId };
			}
			throwAssetProblem("上传返回异常，且远端同名资产不完整/摘要不符，已停止", check);
		}
		if (attempt < UPLOAD_RETRY_DELAYS_MS.length) {
			const delay = UPLOAD_RETRY_DELAYS_MS[attempt];
			ctx.log(
				`上传失败（${uploadError.message}），${delay / 1000}s 后重试（${attempt + 1}/${UPLOAD_RETRY_DELAYS_MS.length}）`,
			);
			await ctx.sleep(delay);
		}
	}
	throw new Error(
		`上传重试 ${UPLOAD_RETRY_DELAYS_MS.length} 次后仍失败：${redactSecrets(lastError?.message ?? "未知错误")}`,
	);
}

export function validateClientReleasePayload(release, version, expectedAsset) {
	const errors = [];
	if (!release || typeof release !== "object") return { ok: false, errors: ["Release 数据为空"] };
	if (release.draft === true || release.prerelease === true) errors.push("稳定版接口返回草稿/预发布");
	const tag = typeof release.tag_name === "string" ? release.tag_name : "";
	if (tag !== tagFor(version)) errors.push(`稳定版 tag 不符：期望 ${tagFor(version)}，实际 ${tag}`);
	const pageUrl = `https://github.com/${REPO}/releases/tag/v${version}`;
	const assetName = assetNameFor(version);
	const assets = Array.isArray(release.assets) ? release.assets : [];
	const asset = assets.find((a) => a?.name === assetName);
	if (!asset) errors.push(`稳定版缺少资产：${assetName}`);
	const expectedUrl = `https://github.com/${REPO}/releases/download/v${version}/${assetName}`;
	if (asset) {
		const url = String(asset.browser_download_url ?? "");
		if (!url.startsWith(expectedUrl)) {
			errors.push(`下载地址不在允许前缀内：${url || "(缺失)"}`);
		}
		if (expectedAsset) {
			if (Number(asset.size) !== Number(expectedAsset.bytes)) {
				errors.push(`下载资产大小不符：期望 ${expectedAsset.bytes}，实际 ${asset.size}`);
			}
			const digest = normalizeDigest(asset.digest);
			if (digest && digest !== String(expectedAsset.sha256).toLowerCase()) {
				errors.push(`下载资产摘要不符：期望 ${expectedAsset.sha256}，实际 ${digest}`);
			}
		}
	}
	return { ok: errors.length === 0, errors, pageUrl, assetUrl: asset?.browser_download_url ?? null };
}

export async function publishRelease(ctx, options) {
	if (!options?.manifestPath) throw new Error("publish 需要 --manifest <清单路径>");
	const verified = await verifyLocalManifest(ctx, options.manifestPath);
	const m = verified.manifest;
	const notesText = readFileSync(verified.notesPath, "utf8");
	await verifyRemoteTag(ctx, m.tag, m.commit);
	let release = null;
	if (m.draftId != null) {
		release = await getReleaseById(ctx, m.draftId);
	} else {
		release = await findReleaseByTag(ctx, m.tag);
	}
	if (!release) throw new Error(`找不到目标 Release：${m.tag}`);
	if (String(release.tag_name) !== m.tag) throw new Error(`Release tag 不符：${release.tag_name}`);
	if (!bodyMatchesNotes(release.body ?? "", notesText)) {
		throw new Error("Release 发布说明与本地 release-notes.md 不一致，拒绝发布");
	}
	let check = await verifyRemoteAsset(ctx, release, m.asset);
	if (!check.exists) throw new Error(`Release 缺少安装包资产：${m.asset.name}`);
	if (!check.ok) throwAssetProblem("发布前资产校验失败", check);
	const releaseId = release.id;
	if (release.draft === false) {
		const stable = await readAndVerifyStable(ctx, m, notesText, expectedAssetCheck(check));
		updateManifestFile(verified.manifestPath, {
			releaseId,
			assetId: check.assetId,
			publishedAt: new Date().toISOString(),
		});
		ctx.log(`Release 已经公开且资产校验一致：${m.tag}`);
		return { published: true, alreadyPublished: true, stable, releaseId, assetId: check.assetId };
	}
	if (release.draft !== true) throw new Error(`Release 状态异常：draft=${release.draft}`);
	const editRes = await ghSh(ctx, ["release", "edit", m.tag, "--repo", REPO, "--draft=false"]);
	if (editRes.code !== 0) {
		const editError = errorFromResult("正式发布 Release", editRes, ctx.env ?? process.env);
		let after;
		try {
			after = await getReleaseById(ctx, releaseId);
		} catch (queryErr) {
			throw new Error(
				`发布响应异常且回查 Release ${releaseId} 失败：${redactSecrets(queryErr instanceof Error ? queryErr.message : String(queryErr))}`,
			);
		}
		if (after.draft === false) {
			const afterAsset = await verifyRemoteAsset(ctx, after, m.asset);
			if (!afterAsset.ok) throwAssetProblem("发布响应丢失后回查发现资产不一致", afterAsset);
			if (!bodyMatchesNotes(after.body ?? "", notesText)) throw new Error("发布响应丢失后回查发现 Release 说明不一致");
			const stable = await readAndVerifyStable(ctx, m, notesText, expectedAssetCheck(afterAsset));
			updateManifestFile(verified.manifestPath, {
				releaseId,
				assetId: afterAsset.assetId,
				publishedAt: new Date().toISOString(),
			});
			ctx.log(`发布响应异常，但回查 Release ${releaseId} 已公开且资产一致，按成功处理`);
			return { published: true, recovered: true, stable, releaseId, assetId: afterAsset.assetId };
		}
		throw editError;
	}
	const stable = await readAndVerifyStable(ctx, m, notesText, expectedAssetCheck(check));
	updateManifestFile(verified.manifestPath, {
		releaseId,
		assetId: check.assetId,
		publishedAt: new Date().toISOString(),
	});
	ctx.log(`Release 已正式发布：${m.tag}`);
	return { published: true, stable, releaseId, assetId: check.assetId };
}

function expectedAssetCheck(check) {
	return { assetId: check.assetId, digest: check.digest ?? null };
}

async function readAndVerifyStable(ctx, manifest, notesText, assetCheck) {
	const stable = await ghJson(ctx, ["api", `repos/${REPO}/releases/latest`], "读取稳定版 Release");
	const payload = validateClientReleasePayload(stable, manifest.version, manifest.asset);
	if (!payload.ok) throw new Error(`稳定版接口校验失败：\n- ${payload.errors.join("\n- ")}`);
	if (!bodyMatchesNotes(stable.body ?? "", notesText)) throw new Error("稳定版发布说明与本地 release-notes.md 不一致");
	const assetResult = await verifyRemoteAsset(ctx, stable, manifest.asset);
	if (!assetResult.ok) throwAssetProblem("稳定版资产校验失败", assetResult);
	if (assetCheck?.assetId != null && String(assetResult.assetId) !== String(assetCheck.assetId)) {
		throw new Error(`稳定版资产 ID 与草稿资产不一致：${assetResult.assetId} != ${assetCheck.assetId}`);
	}
	return {
		releaseId: stable.id ?? null,
		tag: stable.tag_name,
		pageUrl: payload.pageUrl,
		assetUrl: payload.assetUrl,
		assetId: assetResult.assetId,
		digest: assetResult.digest ?? null,
		notes: stable.body ?? "",
	};
}

function parseCliArgs(argv) {
	const [command, ...rest] = argv;
	const opts = { command };
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--manifest") opts.manifestPath = rest[++i];
		else if (a === "--notes-file") opts.notesFile = rest[++i];
		else if (a === "--root") opts.root = rest[++i];
		else throw new Error(`未知参数：${a}`);
	}
	return opts;
}

function printPlan(plan) {
	console.log(`repo: ${plan.repo}`);
	console.log(`version: ${plan.version}`);
	console.log(`commit: ${plan.commit}`);
	console.log(`tag: ${plan.tag}`);
	console.log(`branch: ${plan.branch}`);
	console.log("target files:");
	for (const [key, value] of Object.entries(plan.files)) console.log(`  ${key}: ${value}`);
	console.log("steps:");
	for (const step of plan.steps) console.log(`  - ${step}`);
}

export async function main(argv = process.argv.slice(2)) {
	const opts = parseCliArgs(argv);
	const command = opts.command ?? "plan";
	if (!["plan", "prepare", "draft", "upload", "publish"].includes(command)) {
		throw new Error(`未知子命令：${command}（可用：plan / prepare / draft / upload / publish）`);
	}
	const ctx = createContext({ root: opts.root });
	if (command === "plan") {
		const plan = await planRelease(ctx);
		printPlan(plan);
		return;
	}
	if (command === "prepare") {
		const result = await prepareRelease(ctx, { notesFile: opts.notesFile });
		console.log(result.manifestPath);
		return;
	}
	if (command === "draft") {
		await draftRelease(ctx, { manifestPath: opts.manifestPath });
		return;
	}
	if (command === "upload") {
		await uploadRelease(ctx, { manifestPath: opts.manifestPath });
		return;
	}
	await publishRelease(ctx, { manifestPath: opts.manifestPath });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	main().catch((err) => {
		console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
