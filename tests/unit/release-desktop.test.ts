import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
	UPLOAD_RETRY_DELAYS_MS,
	assetNameFor,
	bodyMatchesNotes,
	createContext,
	draftRelease,
	extractChangelogSection,
	isTransientUploadError,
	normalizeDigest,
	normalizeRepoUrl,
	parseLsRemoteTag,
	planRelease,
	prepareRelease,
	publishRelease,
	uploadRelease,
	validateClientReleasePayload,
	verifyLocalManifest,
	verifyRemoteAsset,
} from "../../scripts/release-desktop.mjs";

const COMMIT = "a".repeat(40);
const OTHER_COMMIT = "b".repeat(40);
const VERSION = "1.2.3";
const TAG = `v${VERSION}`;
const ASSET = assetNameFor(VERSION);
const RELEASE_URL = `https://github.com/ccask7/pi-ui/releases/download/${TAG}/${ASSET}`;

const tempDirs: string[] = [];

function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface ExecCall {
	cmd: string;
	args: string[];
}

interface ExecResult {
	code: number;
	stdout?: string;
	stderr?: string;
}

type Handler = (call: ExecCall) => ExecResult | undefined;

function sha256(data: string | Buffer) {
	return createHash("sha256").update(data).digest("hex");
}

function makeFixture(options: { draftId?: number | null; assetId?: number | null } = {}) {
	const root = tempDir("ccui-release-");
	const runDir = join(root, "release", "runs", VERSION, COMMIT);
	mkdirSync(runDir, { recursive: true });
	const assetBytes = Buffer.from("MZ-installer-test-bytes");
	const assetPath = join(runDir, ASSET);
	writeFileSync(assetPath, assetBytes);
	const notesText = "## v1.2.3\n\n- test release\n";
	const notesPath = join(runDir, "release-notes.md");
	writeFileSync(notesPath, notesText);
	const assetSha = sha256(assetBytes);
	const notesSha = sha256(notesText);
	const manifest = {
		schema: 1,
		repo: "ccask7/pi-ui",
		version: VERSION,
		tag: TAG,
		commit: COMMIT,
		branch: "main",
		asset: {
			name: ASSET,
			file: `release/runs/${VERSION}/${COMMIT}/${ASSET}`,
			bytes: assetBytes.length,
			sha256: assetSha,
		},
		notes: { file: `release/runs/${VERSION}/${COMMIT}/release-notes.md`, sha256: notesSha },
		validation: {
			ok: true,
			assetSha256: assetSha,
			checks: [{ name: "unit", exitCode: 0 }],
		},
		timings: { totalSeconds: 1 },
		draftId: options.draftId === undefined ? 7 : options.draftId,
		assetId: options.assetId ?? null,
	};
	const manifestPath = join(runDir, "manifest.json");
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
	return { root, runDir, manifestPath, manifest, assetPath, notesPath, assetBytes, assetSha, notesText, notesSha };
}

function makeRelease(overrides: Record<string, unknown> = {}): any {
	const f = currentFixture!;
	const { assets = [], ...rest } = overrides;
	return {
		id: 7,
		tag_name: TAG,
		draft: true,
		prerelease: false,
		body: f.notesText,
		html_url: `https://github.com/ccask7/pi-ui/releases/tag/${TAG}`,
		assets,
		...rest,
	};
}

let currentFixture: ReturnType<typeof makeFixture> | null = null;

function makeCtx(f: ReturnType<typeof makeFixture>, handler: Handler) {
	currentFixture = f;
	const calls: ExecCall[] = [];
	const sleeps: number[] = [];
	let tick = 0;
	const ctx = createContext({
		root: f.root,
		env: {},
		now: () => {
			tick += 50;
			return tick;
		},
		sleep: async (ms: number) => {
			sleeps.push(ms);
		},
		log: () => {},
		exec: async (cmd: string, args: string[]) => {
			const call = { cmd, args: [...args] };
			calls.push(call);
			const result = handler(call);
			if (!result) return { code: 1, stdout: "", stderr: `unhandled mock: ${cmd} ${args.join(" ")}` };
			return { code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
		},
	});
	return { ctx, calls, sleeps };
}

function defaultHandler(f: ReturnType<typeof makeFixture>, overrides: Handler = () => undefined): Handler {
	let tagPushed = false;
	return (call) => {
		const custom = overrides(call);
		if (custom) return custom;
		const { cmd, args } = call;
		if (cmd === "git") {
			if (args[0] === "remote" && args[1] === "get-url") {
				return { code: 0, stdout: "https://github.com/ccask7/pi-ui.git\n" };
			}
			if (args[0] === "rev-parse" && args[1] === "HEAD") return { code: 0, stdout: COMMIT };
			if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return { code: 0, stdout: "main\n" };
			if (args[0] === "status") return { code: 0, stdout: "" };
			if (args[0] === "tag") return { code: 0, stdout: "" };
			if (args[0] === "push") {
				if (args.some((a) => a.startsWith("refs/tags/"))) tagPushed = true;
				return { code: 0, stdout: "" };
			}
			if (args[0] === "ls-remote") {
				return {
					code: 0,
					stdout: tagPushed ? `${COMMIT}\trefs/tags/${TAG}\n` : `${COMMIT}\trefs/tags/${TAG}\n`,
				};
			}
		}
		if (cmd === "gh") {
			if (args[0] === "api") {
				const path = args.find((a) => a.startsWith("repos/")) ?? "";
				if (path.includes("/releases?per_page=")) {
					return { code: 0, stdout: JSON.stringify([[makeRelease({ draft: true, assets: [] })]]) };
				}
				if (path.endsWith(`/releases/${f.manifest.draftId ?? 7}`)) {
					return { code: 0, stdout: JSON.stringify(makeRelease({ draft: true, assets: [] })) };
				}
				if (path.endsWith("/releases/latest")) {
					return {
						code: 0,
						stdout: JSON.stringify(
							makeRelease({
								draft: false,
								assets: [
									{
										id: 101,
										name: ASSET,
										state: "uploaded",
										size: f.assetBytes.length,
										digest: `sha256:${f.assetSha}`,
										browser_download_url: RELEASE_URL,
									},
								],
							}),
						),
					};
				}
			}
			if (args[0] === "release" && args[1] === "upload") return { code: 0, stdout: "" };
			if (args[0] === "release" && args[1] === "create") return { code: 0, stdout: "" };
			if (args[0] === "release" && args[1] === "edit") return { code: 0, stdout: "" };
		}
		return undefined;
	};
}

function releaseWithAsset(f: ReturnType<typeof makeFixture>, overrides: Record<string, unknown> = {}) {
	const asset = {
		id: 101,
		name: ASSET,
		state: "uploaded",
		size: f.assetBytes.length,
		digest: `sha256:${f.assetSha}`,
		browser_download_url: RELEASE_URL,
	};
	return makeRelease({ draft: true, assets: [asset], ...overrides });
}

function publicRelease(f: ReturnType<typeof makeFixture>) {
	return releaseWithAsset(f, {
		draft: false,
		html_url: `https://github.com/ccask7/pi-ui/releases/tag/${TAG}`,
	});
}

describe("发布脚本基础解析与校验", () => {
	it("解析轻量/附注 tag 的 ls-remote 输出", () => {
		expect(parseLsRemoteTag(`${COMMIT}\trefs/tags/${TAG}\n`, TAG)).toBe(COMMIT);
		expect(parseLsRemoteTag(`${"c".repeat(40)}\trefs/tags/${TAG}\n${COMMIT}\trefs/tags/${TAG}^{}\n`, TAG)).toBe(COMMIT);
		expect(parseLsRemoteTag("", TAG)).toBeNull();
	});

	it("识别网络短暂异常，不把权限/404/422 当作可重试", () => {
		expect(isTransientUploadError("fatal: unable to access: Empty reply from server")).toBe(true);
		expect(isTransientUploadError("HTTP 503 Service Unavailable")).toBe(true);
		expect(isTransientUploadError("request timeout")).toBe(true);
		expect(isTransientUploadError("HTTP 403 Forbidden")).toBe(false);
		expect(isTransientUploadError("HTTP 404 Not Found")).toBe(false);
		expect(isTransientUploadError("HTTP 422 Unprocessable")).toBe(false);
	});

	it("规范化仓库 URL 为 ccask7/pi-ui", () => {
		expect(normalizeRepoUrl("https://github.com/ccask7/pi-ui.git")).toBe("github.com/ccask7/pi-ui");
		expect(normalizeRepoUrl("git@github.com:ccask7/pi-ui.git")).toBe("github.com/ccask7/pi-ui");
		expect(normalizeRepoUrl("ssh://git@github.com/ccask7/pi-ui.git")).toBe("github.com/ccask7/pi-ui");
		expect(normalizeRepoUrl("https://github.com/other/repo.git")).not.toBe("github.com/ccask7/pi-ui");
		expect(normalizeDigest("sha256:ABCD")).toBe("abcd");
	});

	it("从 CHANGELOG 提取当前版本小节", () => {
		const log = "# 日志\n\n## [1.2.3] — 2026-01-01\n\n- 新功能\n\n## [1.2.2]\n\n- 旧版\n";
		expect(extractChangelogSection(log, "1.2.3")).toContain("- 新功能");
		expect(extractChangelogSection(log, "1.2.3")).not.toContain("旧版");
		expect(() => extractChangelogSection(log, "9.9.9")).toThrow(/找不到/);
	});

	it("清单校验拒绝被篡改安装包、摘要未绑定验收、说明被改", async () => {
		const f = makeFixture();
		const { ctx } = makeCtx(f, defaultHandler(f));
		await expect(verifyLocalManifest(ctx, f.manifestPath)).resolves.toMatchObject({
			manifest: { version: VERSION },
		});
		writeFileSync(f.assetPath, Buffer.from("tampered"));
		await expect(verifyLocalManifest(ctx, f.manifestPath)).rejects.toThrow(/大小不符|SHA-256 不符/);
		const bad = JSON.parse(readFileSync(f.manifestPath, "utf8"));
		bad.validation.assetSha256 = "0".repeat(64);
		writeFileSync(f.manifestPath, JSON.stringify(bad));
		await expect(verifyLocalManifest(ctx, f.manifestPath)).rejects.toThrow(/未绑定到当前安装包摘要/);
	});

	it("verifyRemoteAsset：完整摘要一致通过；starter/大小不符/摘要不符失败；缺摘要必须下载校验", async () => {
		const f = makeFixture();
		const asset = {
			id: 9,
			name: ASSET,
			state: "uploaded",
			size: f.assetBytes.length,
			digest: `sha256:${f.assetSha}`,
			browser_download_url: RELEASE_URL,
		};
		const { ctx } = makeCtx(f, () => ({ code: 0, stdout: "" }));
		expect(await verifyRemoteAsset(ctx, { tag_name: TAG, assets: [asset] }, f.manifest.asset)).toMatchObject({
			ok: true,
			exists: true,
			assetId: 9,
		});
		expect(
			await verifyRemoteAsset(ctx, { tag_name: TAG, assets: [{ ...asset, state: "starter" }] }, f.manifest.asset),
		).toMatchObject({ ok: false, exists: true });
		expect(
			await verifyRemoteAsset(ctx, { tag_name: TAG, assets: [{ ...asset, size: 1 }] }, f.manifest.asset),
		).toMatchObject({ ok: false, exists: true });
		expect(
			await verifyRemoteAsset(
				ctx,
				{ tag_name: TAG, assets: [{ ...asset, digest: `sha256:${"0".repeat(64)}` }] },
				f.manifest.asset,
			),
		).toMatchObject({ ok: false, exists: true });
		// 远端没有 digest：下载到临时目录计算 SHA-256
		const downloadCtx = createContext({
			root: f.root,
			env: {},
			exec: async (cmd: string, args: string[]) => {
				if (cmd === "gh" && args[0] === "release" && args[1] === "download") {
					const dir = args[args.indexOf("--dir") + 1];
					writeFileSync(join(dir, ASSET), f.assetBytes);
					return { code: 0, stdout: "", stderr: "" };
				}
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		const noDigest = await verifyRemoteAsset(
			downloadCtx,
			{ tag_name: TAG, assets: [{ ...asset, digest: null }] },
			f.manifest.asset,
		);
		expect(noDigest).toMatchObject({ ok: true, downloaded: true });
	});
});

describe("草稿阶段 draft", () => {
	it("origin 不是 ccask7/pi-ui 时停止", async () => {
		const f = makeFixture();
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) =>
				call.cmd === "git" && call.args[0] === "remote"
					? { code: 0, stdout: "https://github.com/other/repo.git" }
					: undefined,
			),
		);
		await expect(draftRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/origin 必须是/);
		expect(calls.filter((c) => c.cmd === "gh")).toHaveLength(0);
	});

	it("远端已有不同提交的 tag：停止，不强推/不移动", async () => {
		const f = makeFixture();
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) =>
				call.cmd === "git" && call.args[0] === "ls-remote"
					? { code: 0, stdout: `${OTHER_COMMIT}\trefs/tags/${TAG}\n` }
					: undefined,
			),
		);
		await expect(draftRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/不一致；禁止移动 tag/);
		expect(calls.some((c) => c.cmd === "git" && c.args[0] === "push" && c.args.includes("--force"))).toBe(false);
	});

	it("已有同 tag 草稿时复用，不重复创建", async () => {
		const f = makeFixture();
		const draft = releaseWithAsset(f, { draft: true, assets: [] });
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "ls-remote") {
					return { code: 0, stdout: `${COMMIT}\trefs/tags/${TAG}\n` };
				}
				if (
					call.cmd === "git" &&
					call.args[0] === "rev-parse" &&
					call.args.includes("refs/tags/" + TAG + "^{commit}")
				) {
					return { code: 0, stdout: COMMIT };
				}
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.some((a) => a.includes("/releases?per_page="))) {
					return { code: 0, stdout: JSON.stringify([[draft]]) };
				}
				return undefined;
			}),
		);
		const result = await draftRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ created: false, draft: { id: 7 } });
		expect(calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "create")).toBe(false);
		expect(
			calls.some((c) => c.cmd === "git" && c.args[0] === "push" && c.args.some((a) => a.includes("refs/heads/main"))),
		).toBe(true);
	});

	it("创建草稿时断线：回查列表找到同 tag 草稿后复用", async () => {
		const f = makeFixture();
		let listCount = 0;
		let tagPushAttempted = false;
		const draft = releaseWithAsset(f, { draft: true, assets: [] });
		const { ctx } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "ls-remote") {
					return {
						code: 0,
						stdout: tagPushAttempted
							? `${COMMIT}	refs/tags/${TAG}
`
							: "",
					};
				}
				if (call.cmd === "git" && call.args[0] === "push" && call.args.some((a) => a.startsWith("refs/tags/"))) {
					tagPushAttempted = true;
					return { code: 1, stderr: "Empty reply from server" };
				}
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.some((a) => a.includes("/releases?per_page="))) {
					listCount += 1;
					return { code: 0, stdout: JSON.stringify([listCount === 1 ? [] : [draft]]) };
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "create") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		const result = await draftRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ created: true, recovered: true, draft: { id: 7 } });
	});

	it("创建草稿断线后查询失败：不能当成不存在", async () => {
		const f = makeFixture();
		let listCount = 0;
		let tagPushAttempted = false;
		const { ctx } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "ls-remote") {
					return {
						code: 0,
						stdout: tagPushAttempted
							? `${COMMIT}	refs/tags/${TAG}
`
							: "",
					};
				}
				if (call.cmd === "git" && call.args[0] === "push" && call.args.some((a) => a.startsWith("refs/tags/"))) {
					tagPushAttempted = true;
					return { code: 1, stderr: "Empty reply from server" };
				}
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.some((a) => a.includes("/releases?per_page="))) {
					listCount += 1;
					if (listCount === 1) return { code: 0, stdout: "[]" };
					return { code: 1, stderr: "timeout" };
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "create") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		await expect(draftRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/查询失败/);
	});
});

describe("上传阶段 upload", () => {
	it("远端已有完整同摘要资产时跳过上传", async () => {
		const f = makeFixture();
		const release = releaseWithAsset(f, {
			assets: [{ id: 55, name: ASSET, state: "uploaded", size: f.assetBytes.length, digest: `sha256:${f.assetSha}` }],
		});
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes(`repos/ccask7/pi-ui/releases/7`)) {
					return { code: 0, stdout: JSON.stringify(release) };
				}
				return undefined;
			}),
		);
		const result = await uploadRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ uploaded: false, verified: true, assetId: 55 });
		expect(calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toBe(false);
		expect(JSON.parse(readFileSync(f.manifestPath, "utf8")).assetId).toBe(55);
	});

	it("上传成功并回读元数据", async () => {
		const f = makeFixture();
		let uploaded = false;
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes(`repos/ccask7/pi-ui/releases/7`)) {
					return {
						code: 0,
						stdout: JSON.stringify(
							uploaded
								? releaseWithAsset(f, {
										assets: [
											{
												id: 77,
												name: ASSET,
												state: "uploaded",
												size: f.assetBytes.length,
												digest: `sha256:${f.assetSha}`,
											},
										],
									})
								: releaseWithAsset(f, { assets: [] }),
						),
					};
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "upload") {
					uploaded = true;
					return { code: 0, stdout: "" };
				}
				return undefined;
			}),
		);
		const result = await uploadRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ uploaded: true, verified: true, assetId: 77 });
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toHaveLength(1);
		expect(JSON.parse(readFileSync(f.manifestPath, "utf8")).assetId).toBe(77);
	});

	it("上传返回 Empty reply：回查资产已完整则成功，不再重复传输", async () => {
		const f = makeFixture();
		let releaseReads = 0;
		const { ctx, calls, sleeps } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					releaseReads += 1;
					return {
						code: 0,
						stdout: JSON.stringify(
							releaseReads === 1
								? releaseWithAsset(f, { assets: [] })
								: releaseWithAsset(f, {
										assets: [
											{
												id: 88,
												name: ASSET,
												state: "uploaded",
												size: f.assetBytes.length,
												digest: `sha256:${f.assetSha}`,
											},
										],
									}),
						),
					};
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "upload") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		const result = await uploadRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ uploaded: true, recovered: true, assetId: 88 });
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toHaveLength(1);
		expect(sleeps).toEqual([]);
	});

	it("上传失败且确认资产缺失：按 5/15/45 秒退避，最多额外 3 次", async () => {
		const f = makeFixture();
		const { ctx, calls, sleeps } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(releaseWithAsset(f, { assets: [] })) };
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "upload") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		await expect(uploadRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/上传重试 3 次后仍失败/);
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toHaveLength(4);
		expect(sleeps).toEqual(UPLOAD_RETRY_DELAYS_MS);
	});

	it("上传返回异常后同名资产为 starter/不完整：立即停止，不覆盖、不重试", async () => {
		const f = makeFixture();
		let reads = 0;
		const { ctx, calls, sleeps } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					reads += 1;
					return {
						code: 0,
						stdout: JSON.stringify(
							releaseWithAsset(f, {
								assets: reads === 1 ? [] : [{ id: 99, name: ASSET, state: "starter", size: 0, digest: null }],
							}),
						),
					};
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "upload") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		await expect(uploadRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/资产 ID：99/);
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toHaveLength(1);
		expect(sleeps).toEqual([]);
		expect(calls.some((c) => c.cmd === "gh" && c.args.some((a) => a === "--clobber"))).toBe(false);
	});

	it("上传失败后回查草稿失败：不能假设资产不存在；权限错误不重试", async () => {
		const f = makeFixture();
		let reads = 0;
		const { ctx, calls, sleeps } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					reads += 1;
					if (reads === 1) return { code: 0, stdout: JSON.stringify(releaseWithAsset(f, { assets: [] })) };
					return { code: 1, stderr: "timeout" };
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "upload") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		await expect(uploadRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/回查草稿失败/);
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toHaveLength(1);
		expect(sleeps).toEqual([]);

		const f2 = makeFixture();
		const second = makeCtx(
			f2,
			defaultHandler(f2, (call) => {
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "upload") {
					return { code: 1, stderr: "HTTP 403 Forbidden" };
				}
				return undefined;
			}),
		);
		await expect(uploadRelease(second.ctx, { manifestPath: f2.manifestPath })).rejects.toThrow(/403/);
		expect(
			second.calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "upload"),
		).toHaveLength(1);
		expect(second.sleeps).toEqual([]);
	});
});

describe("正式发布阶段 publish", () => {
	it("发布说明/资产校验失败时不调用发布命令", async () => {
		const f = makeFixture();
		const draft = releaseWithAsset(f, { body: "不同说明", assets: [] });
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(draft) };
				}
				return undefined;
			}),
		);
		await expect(publishRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/发布说明与本地/);
		expect(calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "edit")).toBe(false);

		const f2 = makeFixture();
		const badAsset = releaseWithAsset(f2, {
			assets: [
				{ id: 101, name: ASSET, state: "uploaded", size: f2.assetBytes.length, digest: `sha256:${"0".repeat(64)}` },
			],
		});
		const second = makeCtx(
			f2,
			defaultHandler(f2, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(badAsset) };
				}
				return undefined;
			}),
		);
		await expect(publishRelease(second.ctx, { manifestPath: f2.manifestPath })).rejects.toThrow(/资产摘要不符/);
		expect(second.calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "edit")).toBe(false);
	});

	it("发布成功并回读稳定版接口校验下载地址", async () => {
		const f = makeFixture();
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(releaseWithAsset(f)) };
				}
				return undefined;
			}),
		);
		const result = await publishRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({
			published: true,
			stable: { tag: TAG, assetUrl: RELEASE_URL },
		});
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "edit")).toHaveLength(1);
		expect(JSON.parse(readFileSync(f.manifestPath, "utf8")).publishedAt).toBeTruthy();
	});

	it("发布响应丢失但回查同一 Release 已公开且资产一致：成功不重复发布", async () => {
		const f = makeFixture();
		let reads = 0;
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					reads += 1;
					return { code: 0, stdout: JSON.stringify(reads === 1 ? releaseWithAsset(f) : publicRelease(f)) };
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "edit") {
					return { code: 1, stderr: "Empty reply from server" };
				}
				return undefined;
			}),
		);
		const result = await publishRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ published: true, recovered: true });
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "edit")).toHaveLength(1);
	});

	it("发布响应丢失且回查仍是草稿：报错且不重试发布", async () => {
		const f = makeFixture();
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(releaseWithAsset(f)) };
				}
				if (call.cmd === "gh" && call.args[0] === "release" && call.args[1] === "edit") {
					return { code: 1, stderr: "timeout" };
				}
				return undefined;
			}),
		);
		await expect(publishRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/正式发布 Release 失败/);
		expect(calls.filter((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "edit")).toHaveLength(1);
	});

	it("已经公开且资产一致：幂等成功，不再调用 edit", async () => {
		const f = makeFixture();
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(publicRelease(f)) };
				}
				return undefined;
			}),
		);
		const result = await publishRelease(ctx, { manifestPath: f.manifestPath });
		expect(result).toMatchObject({ published: true, alreadyPublished: true });
		expect(calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "edit")).toBe(false);
	});

	it("稳定版接口下载地址不在允许前缀时失败", async () => {
		const f = makeFixture();
		const { ctx } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/7")) {
					return { code: 0, stdout: JSON.stringify(releaseWithAsset(f)) };
				}
				if (call.cmd === "gh" && call.args[0] === "api" && call.args.includes("repos/ccask7/pi-ui/releases/latest")) {
					const bad = publicRelease(f);
					bad.assets[0].browser_download_url = "https://evil.example.com/setup.exe";
					return { code: 0, stdout: JSON.stringify(bad) };
				}
				return undefined;
			}),
		);
		await expect(publishRelease(ctx, { manifestPath: f.manifestPath })).rejects.toThrow(/下载地址不在允许前缀内/);
		expect(
			validateClientReleasePayload(
				{
					tag_name: TAG,
					draft: false,
					prerelease: false,
					assets: [{ name: ASSET, browser_download_url: "https://example.com/x.exe", size: 1 }],
				},
				VERSION,
				null,
			).ok,
		).toBe(false);
		expect(bodyMatchesNotes("notes\r\n", "notes\n")).toBe(true);
	});
});

describe("发布计划与准备复用", () => {
	it("plan 只读显示仓库/版本/提交/目标文件/步骤，不发起远端写入", async () => {
		const f = makeFixture({ draftId: null });
		writeFileSync(join(f.root, "package.json"), JSON.stringify({ name: "test", version: VERSION, scripts: {} }));
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "rev-parse" && call.args[1] === "HEAD") {
					return { code: 0, stdout: COMMIT };
				}
				return undefined;
			}),
		);
		const plan = await planRelease(ctx);
		expect(plan).toMatchObject({ repo: "ccask7/pi-ui", version: VERSION, tag: TAG, commit: COMMIT, readonly: true });
		expect(plan.files.installer).toBe(`release/${ASSET}`);
		expect(plan.files.manifest).toBe(`release/runs/${VERSION}/${COMMIT}/manifest.json`);
		expect(plan.steps.join("\n")).toContain("draft");
		expect(calls.every((c) => c.cmd === "git")).toBe(true);
	});

	it("prepare 复用摘要匹配且已验收的清单；清单被篡改则拒绝", async () => {
		if (process.platform !== "win32" || process.arch !== "x64") return;
		const f = makeFixture();
		writeFileSync(join(f.root, "package.json"), JSON.stringify({ name: "test", version: VERSION }));
		const { ctx, calls } = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "rev-parse" && call.args[1] === "HEAD") {
					return { code: 0, stdout: COMMIT };
				}
				if (call.cmd === "git" && call.args[0] === "status") return { code: 0, stdout: "" };
				return undefined;
			}),
		);
		const result = await prepareRelease(ctx);
		expect(result).toMatchObject({ reused: true, manifestPath: f.manifestPath });
		expect(calls.some((c) => c.cmd === "npm")).toBe(false);

		const bad = JSON.parse(readFileSync(f.manifestPath, "utf8"));
		bad.validation.ok = false;
		writeFileSync(f.manifestPath, JSON.stringify(bad));
		await expect(prepareRelease(ctx)).rejects.toThrow(/清单校验失败/);
	});

	it("prepare 拒绝脏工作区或 detached HEAD", async () => {
		if (process.platform !== "win32" || process.arch !== "x64") return;
		const f = makeFixture({ draftId: null });
		writeFileSync(join(f.root, "package.json"), JSON.stringify({ name: "test", version: VERSION }));
		const dirty = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "rev-parse" && call.args[1] === "HEAD") {
					return { code: 0, stdout: COMMIT };
				}
				if (call.cmd === "git" && call.args[0] === "status") return { code: 0, stdout: " M server/index.ts\n" };
				return undefined;
			}),
		);
		await expect(prepareRelease(dirty.ctx)).rejects.toThrow(/工作区不干净/);
		const detached = makeCtx(
			f,
			defaultHandler(f, (call) => {
				if (call.cmd === "git" && call.args[0] === "rev-parse" && call.args[1] === "HEAD") {
					return { code: 0, stdout: COMMIT };
				}
				if (call.cmd === "git" && call.args[0] === "rev-parse" && call.args.includes("--abbrev-ref")) {
					return { code: 0, stdout: "HEAD\n" };
				}
				if (call.cmd === "git" && call.args[0] === "status") return { code: 0, stdout: "" };
				return undefined;
			}),
		);
		await expect(prepareRelease(detached.ctx)).rejects.toThrow(/detached HEAD/);
	});
});
