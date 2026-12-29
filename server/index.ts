/**
 * ccui server entry.
 *
 * - Serves the built frontend (web/dist) in production; in dev, Vite serves it
 *   on :5173 and proxies /ws to this server.
 * - Exposes /api/health and a WebSocket endpoint at /ws carrying the chat
 *   protocol defined in protocol.ts.
 *
 * Env:
 *   PI_WEB_PORT     HTTP port (default 8787)
 *   PI_WEB_CWD      workspace the agent operates in (default: process.cwd())
 *   PI_WEB_DATA_DIR where per-client UI state is stored (client-state.json,
 *   default: <home>/.pi-web). Chat sessions are NOT stored here — they live
 *   in the pi agent's global TUI session dir (~/.pi/agent/sessions/--<cwd>--/)
 *   via the SDK default, so this web UI, the dev instance, and the pi CLI/TUI
 *   all share one conversation list per project.
 *   PI_CODING_AGENT_DIR  pi config dir (auth/models/skills) — passed to the SDK
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as proxyRequest, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import express from "express";
import compression from "compression";
import { WebSocket, WebSocketServer } from "ws";
import { ImageRefRegistry } from "./image-refs.js";
import { VERSION, getAgentDir } from "@earendil-works/pi-coding-agent";
import { sdkCopies, sdkOriginNote } from "./sdk-origin.js";
import { PROTOCOL_VERSION } from "./protocol-version.js";
import { checkLspAvailability } from "./lsp-tool.js";
import { AgentService, workspacePath, QuiesceRejectedError } from "./agent-service.js";
import { WS_MAX_PAYLOAD_BYTES, isAbsoluteWirePath, wireToAbs } from "./files-service.js";
import { registerFileTransferRoutes } from "./file-transfer-routes.js";
import { initAttachmentStore, readAttachment } from "./attachment-store.js";
import { isAudioFile, previewKind } from "./text-sniff.js";
import { startControlServer } from "./control-socket.js";
import { scheduleUploadCleanup } from "./uploads.js";
import { windowsBashDir } from "./ensure-bash.js";
import { listThemes, resolveThemeFile } from "./themes.js";
import { BUNDLED_PLUGIN_IDS, syncBundledPlugins } from "./plugin-seed.js";
import { parseTabs, tabsRefusal } from "./tabs.js";
import { recordUnknownWsType } from "./ws-unknown-types.js";
import { isKnownPack, listPacks, loadServerStrings, readPackFile, removePack, unloadServerStrings } from "./locales.js";
import {
	PluginManager,
	resolvePluginClientFile,
	type PluginChatRequest,
	type PluginConversationSnapshot,
	type PluginRequestSnapshot,
	type PluginRunEvent,
} from "./plugins.js";
import { McpBridge } from "./mcp-bridge.js";
import type { ToolPostRequest, ToolPreRequest } from "./plugin-tool-guard.js";
import { createMcpHotReload } from "./mcp-hot-reload.js";
import { createHostMetricsSampler } from "./host-metrics.js";
import { SchedulerStore } from "./scheduler-tasks.js";
import { initHttpProxy } from "./http-proxy.js";
import { globalLspPool } from "./lsp-tool.js";
import { buildPiWebTokenCookie, decodeCookieToken, isTlsRequest } from "./auth-cookie.js";
import type { CollabCommand } from "./protocol.js";
import { toAckPayload, type CollabActor, type CollabResult } from "./collaboration/service.js";
import { pick } from "./i18n.js";
import type { PluginToolBinding } from "./plugins.js";
import type {
	BgServer,
	ClientMessage,
	UiApprovalRule,
	UiLayoutPrefs,
	CommandDef,
	PromptAttachment,
	ServerMessage,
	UiSubagentTemplate,
} from "./protocol.js";

/** Strip npm-injected env (`npm start` exports `npm_config_*` / `npm_package_*` /
 *  `npm_lifecycle_*` into every child). Anything this server spawns — shells,
 *  `pi update` — would otherwise inherit `npm_config_allow_scripts`, which npm
 *  maps to its env config layer and rejects in project-scoped installs
 *  (EALLOWSCRIPTS). The unit keeps `npm ci && npm run build && npm start`;
 *  this is the single scrub point so no wrapper is needed. */
for (const k of Object.keys(process.env)) {
	if (
		k === "npm_config_allow_scripts" ||
		k.startsWith("npm_config_") ||
		k.startsWith("npm_package_") ||
		k.startsWith("npm_lifecycle_")
	) {
		delete (process.env as Record<string, string | undefined>)[k];
	}
}

/** 从 CLI 参数中取 flag 值：支持 --flag value 与 --flag=value 两种写法。
 *  让 `node dist/server/index.js --host 0.0.0.0 --port 9000` 这类直接启动也能生效，
 *  而不只是经由 bin/ccui.mjs 的 env 转发。bin 仍是主入口，此处仅作兜底。 */
function cliFlag(name: string): string | undefined {
	const eq = `${name}=`;
	for (let i = 2; i < process.argv.length; i++) {
		const a = process.argv[i];
		if (a === name && i + 1 < process.argv.length) return process.argv[i + 1];
		if (a.startsWith(eq)) return a.slice(eq.length);
	}
	return undefined;
}

const PORT = Number(cliFlag("--port") ?? process.env.PI_WEB_PORT ?? 8787);
const CWD = resolve(cliFlag("--cwd") ?? process.env.PI_WEB_CWD ?? process.cwd());
const DATA_DIR = resolve(cliFlag("--data-dir") ?? process.env.PI_WEB_DATA_DIR ?? join(homedir(), ".pi-web"));
// The data dir is where the control socket, client state, plugins, themes and
// uploads live, but nothing guarantees it exists on a first run.
// The control socket binds at startup — before any store gets a chance to mkdir
// its own subdirectory — and bind() into a missing directory fails with EACCES,
// silently disabling the whole control channel (status/quiesce) for that process.
// Create it up front.
try {
	mkdirSync(DATA_DIR, { recursive: true });
} catch (err) {
	console.warn(`[data] 无法创建数据目录 ${DATA_DIR}: ${(err as Error).message}`);
}
// issue #295：工作区直接就是家目录时，SDK 初始化期的同步目录扫描会扫到整棵主目录
// （iCloud 占位符/外部卷坏挂载 → scandir/open 内核挂起 → 事件循环假死 → 永远发
// 不出 ready）。把 --cwd 指到真实项目目录即可。
try {
	if (resolve(CWD) === resolve(homedir())) {
		console.warn(
			`[ws] 工作区为用户主目录 ${CWD}：目录扫描可能因外部卷/同步盘挂载而卡住，` +
				`建议用 \`--cwd <项目目录>\`（例如 ~/projects）。`,
		);
	}
} catch {
	/* 路径比较失败不影响启动 */
}
/** Bind address. Default is loopback ONLY — the service is a local personal
 *  tool and should not be reachable from the network unless explicitly asked
 *  (e.g. PI_WEB_HOST=0.0.0.0 for LAN access / Docker port mapping). */
const HOST = cliFlag("--host") ?? process.env.PI_WEB_HOST ?? "127.0.0.1";
/** Optional strict hostname allowlist (comma-separated) — only used when set.
 *  Origin / Host same-authority matching happens regardless. */
const ALLOW_HOSTS = (process.env.PI_WEB_ALLOW_HOSTS ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
/** Optional extra Origins allowed through the same-authority check (comma-
 *  separated, e.g. reverse-proxy setups where the browser origin differs
 *  from the Host the backend sees). */
const ALLOW_ORIGINS = (process.env.PI_WEB_ALLOW_ORIGINS ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
/** 可选共享口令（PI_WEB_TOKEN）：设置后所有 HTTP/WS 请求必须携带——
 *  Authorization: Bearer / X-PI-Token 头、?token= 查询参数或 pi_web_token cookie
 *  任一匹配即可；供 0.0.0.0 / 反代等暴露场景兜底，未设置则行为不变。 */
const AUTH_TOKEN = process.env.PI_WEB_TOKEN?.trim() ?? "";
/**
 * 本包版本 —— 下载语言包时优先取同版本 tag，保证 key 对齐。
 *
 * Read on first use, not here. `resolvePkgRoot()` is hoisted, but it reads
 * `here`, which is a `const` declared further down: calling it at module-init
 * time throws on the temporal dead zone, the catch swallows it, and the
 * version was silently "" — so the language packs never used the version tag
 * and always fell back to `main`. Reading it lazily costs one branch and
 * gives the real number.
 */
let appVersionCache: string | null = null;
function appVersion(): string {
	if (appVersionCache === null) {
		try {
			const pkg = JSON.parse(readFileSync(join(resolvePkgRoot(), "package.json"), "utf8")) as { version?: string };
			appVersionCache = pkg.version ?? "";
		} catch {
			appVersionCache = "";
		}
	}
	return appVersionCache;
}
/** On-disk web-build id: the main JS bundle hash from the built index.html.
 *  Changes on every rebuild — stale pages compare and reload themselves.
 *  Declared near use (below webDist), not here: webDist is a const further
 *  down and calling this at module-init time would hit its dead zone. */
let buildIdCache: string | null = null;
function buildId(): string {
	if (buildIdCache === null) {
		try {
			const html = readFileSync(join(webDistPath(), "index.html"), "utf8");
			buildIdCache = html.match(/\/assets\/index-([A-Za-z0-9_-]+)\.js/)?.[1] ?? "";
		} catch {
			buildIdCache = "";
		}
	}
	return buildIdCache;
}
// Root of the SDK default per-project session dirs — chat transcripts live in
// <SESSION_DIR_ROOT>/--<cwd>--/, shared with the pi CLI/TUI (getAgentDir
// honors PI_CODING_AGENT_DIR).
const SESSION_DIR_ROOT = join(getAgentDir(), "sessions");

// Propagate pi agent's httpProxy setting and environment proxies to undici/fetch
const proxyInfo = initHttpProxy(getAgentDir());
if (proxyInfo.active) {
	console.log(`[proxy] Outbound HTTP proxy enabled: ${proxyInfo.proxyUrl}`);
}

// Windows 轻量 bash 兜底：把 <home>/.pi-web/bin 前置到 PATH（SDK 的 bash 工具经
// findBashOnPath 会找到其中的 bash.exe）；终端面板的 shell 探测链也已包含该目录
// （见 terminals.ts resolveShell）。本 fork 不再自动下载 busybox-w32 —— 需要时自行
// 把 bash.exe 放进该目录（见 ensure-bash.ts 顶部注释）。
if (process.platform === "win32") {
	process.env.PATH = `${windowsBashDir()}${delimiter}${process.env.PATH ?? ""}`;
}

const app = express();
app.use(express.json({ limit: "10mb" }));

/** 从请求中提取候选 token：头 / 查询参数 / cookie（浏览器导航场景靠 cookie 续命）。 */
function requestTokens(req: { headers: IncomingMessage["headers"]; url?: string }): string[] {
	const out: string[] = [];
	const auth = req.headers.authorization;
	if (typeof auth === "string" && auth.startsWith("Bearer ")) out.push(auth.slice(7).trim());
	const header = req.headers["x-pi-token"];
	if (typeof header === "string") out.push(header.trim());
	try {
		const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("token");
		if (q) out.push(q.trim());
	} catch {
		/* ignore malformed url */
	}
	const cookie = req.headers.cookie;
	if (typeof cookie === "string") {
		for (const part of cookie.split(";")) {
			const [k, ...rest] = part.trim().split("=");
			if (k !== "pi_web_token") continue;
			// 我们下发的是 encodeURIComponent 后的值（issue #261），而手写 / 旧客户端的
			// 明文 cookie 也可能出现（`=` 在值里合法，按首个 = 切分）；两种候选都进池子。
			const raw = rest.join("=").trim();
			if (!raw) continue;
			out.push(raw);
			const decoded = decodeCookieToken(raw);
			if (decoded !== raw) out.push(decoded);
		}
	}
	return out.filter(Boolean);
}

function tokenOk(req: Parameters<typeof requestTokens>[0]): boolean {
	return requestTokens(req).includes(AUTH_TOKEN);
}

/** 请求携带的 pi_web_token cookie 的**口令值**（未带/损坏时为空串）。
 *  已解码：下发时是 `encodeURIComponent` 过的（issue #261），所以这里拿到的是
 *  可直接与 `AUTH_TOKEN` 比较的原文。 */
function cookieToken(req: { headers: IncomingMessage["headers"] }): string {
	const cookie = req.headers.cookie;
	if (typeof cookie !== "string") return "";
	for (const part of cookie.split(";")) {
		const [k, ...rest] = part.trim().split("=");
		if (k === "pi_web_token") return decodeCookieToken(rest.join("=").trim());
	}
	return "";
}

/** Express 5 命名通配 `*splat` 的取值：单段是字符串，多段是字符串数组
 *  （issue #225：直接 String() 会把多段用逗号拼成 "a,b.mjs"，插件 vendor 子
 *  目录、嵌套文件预览、插件子路径 API 全 404）。统一拼回 "/" 即得 Express 4
 *  语义；下游既有的越界/包含校验（workspacePath / resolvePluginClientFile）不变。 */
function splatParam(req: { params: unknown }): string {
	const v = (req.params as unknown as Record<string, string | string[] | undefined>).splat;
	if (Array.isArray(v)) return v.join("/");
	return String(v ?? "");
}

if (AUTH_TOKEN) {
	// /api/health 保持开放：无敏感信息，容器/监控探针需要它。
	// 但绝不能因命中 /api/health 就反射下发真实 token cookie（安全漏洞：issue #45）。
	app.use((req, res, next) => {
		const ok = tokenOk(req);
		const cookie = cookieToken(req);
		// 浏览器经 ?token= 首次进入后下发 HttpOnly cookie，后续导航/资源请求免带参数。
		// 重要：只要请求携带着有效 token（query/header/cookie 任一匹配）就把 cookie 刷新为
		// 当前 AUTH_TOKEN——服务端重启改了 PI_WEB_TOKEN 后，旧 cookie 经一次正确的
		// ?token= 进入即被重新同步，无需用户清缓存（issue #71）。
		// Secure 只在 TLS 连接上加：常加会让明文 HTTP（默认 loopback）收不到 cookie。
		const secure = isTlsRequest(req);
		if (ok) {
			// cookieToken 已解码成原文（issue #261），所以直接和原始口令比 ——
			// 以前拿 `encodeURIComponent(AUTH_TOKEN)` 比，含 `=` / 非 ASCII 的口令
			// 永远不相等（于是每个请求都重发 cookie，且带 cookie 的请求反而 401）。
			if (cookie !== AUTH_TOKEN) {
				res.setHeader("Set-Cookie", buildPiWebTokenCookie(encodeURIComponent(AUTH_TOKEN), 31536000, secure));
			}
		} else if (cookie) {
			// 请求带的 cookie 已是失效旧值（服务端口令已更换）——立即让其过期，
			// 避免浏览器被残留 cookie 卡死一年（本来也不该再信任它鉴权）。
			// Secure 与非 Secure 在浏览器里是两个独立 cookie：只清一种会因种植时的
			// 协议不同而残留，所以两种属性组合各发一遍（HTTP 下 Secure 那条被忽略，无害）。
			res.setHeader("Set-Cookie", [buildPiWebTokenCookie("", 0, false), buildPiWebTokenCookie("", 0, true)]);
		}
		if (req.path === "/api/health" || ok) {
			next();
			return;
		}
		res
			.status(401)
			.send(
				cookie
					? "unauthorized: PI_WEB_TOKEN required — 服务端口令已变更？已清除旧 token cookie，请用当前 ?token= 重新进入"
					: "unauthorized: PI_WEB_TOKEN required (?token=…)",
			);
	});
}

/** PI_WEB_TABS: the tabs this instance offers. null = all of them, as before. */
const TABS = parseTabs();

registerFileTransferRoutes(app, (clientId) => service.get(clientId)?.cwd);

app.get("/api/health", (_req, res) => {
	res.json({
		ok: true,
		piVersion: VERSION,
		// issue #260：服务实际加载的是自带副本，不是全局 pi CLI 那份。这里把两份都报出来，
		// 用户就不用猜「为什么升了全局 SDK 不生效」。（纯新增字段，piVersion 语义不变。）
		piSdkCopies: sdkCopies(),
		cwd: CWD,
		pid: process.pid,
	});
});

/**
 * 基于 SHA-256 内容寻址的附件静态服务：
 * 永久强缓存（immutable），支持图片和文件读取。
 */
app.get("/api/attachment/:hash", async (req, res) => {
	try {
		const hash = String(req.params.hash ?? "").trim();
		const hit = await readAttachment(hash);
		if (!hit) {
			res.status(404).end("attachment not found");
			return;
		}
		res.setHeader("Content-Type", hit.mimeType);
		res.setHeader("Content-Length", hit.buffer.length);
		res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
		res.end(hit.buffer);
	} catch (err) {
		res.status(500).end((err as Error).message);
	}
});

/**
 * Stream a workspace file over HTTP.
 *
 * Media preview (no download param): only image/video kinds are served —
 * text goes over the WebSocket, and exe/jar/etc. are never exposed here.
 * Audio files (isAudioFile: browser-playable containers only) are allowed too
 * so present_files cards and the preview dialog can inline-play them.
 * express's sendFile handles Range requests, so video/audio seeking works.
 *
 * Download (?download=1): any file kind is served with
 * Content-Disposition: attachment so the browser saves it instead of
 * rendering. Path is validated against the workspace root either way.
 */
app.get("/api/file", async (req, res) => {
	try {
		const raw = typeof req.query.path === "string" ? req.query.path : "";
		// Resolve against the requesting client's workspace (the opened
		// project), not the server's startup cwd — they can differ when the
		// client switched projects or restored a previous workspace. Fall
		// back to the server cwd for requests without a known client.
		const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
		const cs = cid ? service.get(cid) : undefined;
		const root = cs?.cwd ?? CWD;
		const absWire = isAbsoluteWirePath(raw);
		let abs: string;
		if (absWire) {
			abs = wireToAbs(raw);
		} else {
			const wp = workspacePath(root, raw);
			if (!wp) {
				res.status(400).end("path outside workspace");
				return;
			}
			abs = wp.abs;
		}
		const name = basename(abs);
		const kind = previewKind(name);
		const isDownload = req.query.download === "1";
		// HTML files preview through a sandboxed <iframe> in the file modal
		// (FilePreview.tsx). They are text as far as previewKind goes, so
		// allowlist them explicitly here.
		const lower = name.toLowerCase();
		const isHtmlPreview = lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml");
		const isAudioPreview = isAudioFile(name);
		if (!isDownload && kind !== "image" && kind !== "video" && !isHtmlPreview && !isAudioPreview) {
			res.status(400).end("not a previewable media file");
			return;
		}
		const st = await stat(abs);
		if (!st.isFile()) {
			res.status(400).end("not a file");
			return;
		}
		if (isDownload) {
			// res.download sets Content-Disposition: attachment and RFC 5987
			// filename* encoding for non-ASCII names.
			// dotfiles: allow — issue #223：Express 5 的 send 默认 dotfiles=ignore，
			// 工作区/数据目录常位于隐藏目录下（如 ~/.pi-web），绝对路径含点号段会被判 404。
			// 路径已由上方的 workspacePath/isAbsoluteWirePath 做工作区 containment 校验，放行安全。
			res.download(abs, name, { dotfiles: "allow" });
		} else {
			if (isHtmlPreview) {
				// Sandbox even a top-level navigation to this URL: a workspace
				// HTML file must never get our origin (it could otherwise read
				// the token cookie). The modal iframe carries its own sandbox
				// attribute as well (defense in depth).
				//
				// ?allowJs=1 is the explicit per-file opt-in from the preview
				// modal ("启用脚本"): scripts run, but still in an opaque
				// origin — no DOM/cookie/storage access to our app, no forms,
				// no top-navigation. NEVER add allow-same-origin here.
				const allowJs = req.query.allowJs === "1";
				res.setHeader("Content-Security-Policy", allowJs ? "sandbox allow-scripts" : "sandbox");
				res.setHeader("X-Content-Type-Options", "nosniff");
			}
			res.sendFile(abs, { dotfiles: "allow" });
		}
	} catch {
		res.status(404).end("not found");
	}
});

/**
 * Directory-mapped preview: serves a workspace file at a URL that mirrors its
 * directory location, so an HTML preview's RELATIVE subresources
 * (<link href="../web/src/styles.css">, <img src="./x.png">, <script
 * src="./app.js">, …) resolve and load with normal browser semantics. The
 * iframe document URL itself carries the file's directory — no HTML rewriting.
 *
 *   /api/preview/<workspace-rel-path>?clientId=…[&allowJs=1]
 *   /api/preview/__abs__/<absolute-wire-path>?clientId=…[&allowJs=1]
 *   (each path segment URI-encoded; ".." is normalized by the browser before
 *   the request is sent, workspace containment is still re-checked here)
 *
 * Same footing as /api/file: workspace containment enforced, HTML documents
 * get a sandboxed CSP (?allowJs=1 relaxes scripts only — never same-origin),
 * everything else streams with its real content type.
 */
app.get("/api/preview/*splat", async (req, res) => {
	try {
		// 多段路径的 splat 是数组（见 splatParam），拼回 "/" 后才是线形路径。
		const captured = splatParam(req);
		const ABS_MARKER = "__abs__/";
		const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
		const cs = cid ? service.get(cid) : undefined;
		const root = cs?.cwd ?? CWD;
		// Express decodes %XX in the wildcard, so this is back to the wire
		// form (filenames never contain "/", so per-segment encoding from
		// the client round-trips exactly).
		let abs: string;
		if (captured === "__abs__" || captured.startsWith(ABS_MARKER)) {
			// Machine browsing: absolute wire path ("C:/..." / "/...").
			const wire = captured.slice(ABS_MARKER.length);
			if (!isAbsoluteWirePath(wire)) {
				res.status(400).end("bad absolute preview path");
				return;
			}
			abs = wireToAbs(wire);
		} else {
			const wp = workspacePath(root, captured);
			if (!wp) {
				res.status(400).end("path outside workspace");
				return;
			}
			abs = wp.abs;
		}
		const name = basename(abs);
		const st = await stat(abs);
		if (!st.isFile()) {
			res.status(400).end("not a file");
			return;
		}
		res.setHeader("X-Content-Type-Options", "nosniff");
		const lower = name.toLowerCase();
		if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml")) {
			const allowJs = req.query.allowJs === "1";
			res.setHeader("Content-Security-Policy", allowJs ? "sandbox allow-scripts" : "sandbox");
		}
		res.sendFile(abs, { dotfiles: "allow" });
	} catch {
		res.status(404).end("not found");
	}
});

// Production: serve the built frontend from web/dist. Resolve relative to this
// module so it works when installed as a package (global/npx/Docker), not just
// from the repo root. In dev, Vite serves the UI on :5173 and proxies /ws.
const here = dirname(fileURLToPath(import.meta.url)); // <pkg>/dist/server or <pkg>/server
// Resolve the package root robustly: dev runs from <repo>/server (tsx), prod
// from <pkg>/dist/server — the ancestor that actually has package.json wins.
function resolvePkgRoot(): string {
	// 可选：显式指定 pkgRoot（如部署在自定义目录时），否则按候选路径探测。
	if (process.env.PI_WEB_PKG_ROOT) return process.env.PI_WEB_PKG_ROOT;
	const candidates = [resolve(here, ".."), resolve(here, "..", ".."), resolve(here, "..", "..", "..")];
	for (const c of candidates) {
		if (existsSync(join(c, "package.json"))) return c;
	}
	return candidates[0];
}
const pkgRoot = resolvePkgRoot();
// Theme CSS files: complete standalone stylesheets. Builtin themes ship in
// <pkg>/themes (npm files whitelist); user themes can be dropped into
// <dataDir>/themes and are served alongside (user wins on id collision).
const BUILTIN_THEMES_DIR = join(pkgRoot, "themes");
const USER_THEMES_DIR = join(DATA_DIR, "themes");

app.get("/api/themes", (_req, res) => {
	res.json({ themes: listThemes(BUILTIN_THEMES_DIR, USER_THEMES_DIR) });
});
// 语言包：核心只随包发布中英，其余语言包从本地读（<dataDir>/locales/<code>.json）。
// 本 fork 已删除在线下载（原来的 PI_WEB_LOCALE_BASE_URL / GitHub raw）——
// 需要语言包就把 JSON 拷进目录（仓库的 locales/*.json 可直接用）。
/**
 * PI_WEB_LOCALE — the language a first visit falls back to.
 *
 * It is a fallback, not an override: an explicit choice, and then the
 * browser's own languages, come first (web/src/pick-locale.ts). It rides on
 * /api/locales because the client already asks for that at boot, so naming a
 * default costs no extra request.
 */
const DEFAULT_LOCALE = (process.env.PI_WEB_LOCALE ?? "").trim().toLowerCase() || null;

app.get("/api/locales", (_req, res) => {
	res.json({ packs: listPacks(DATA_DIR), defaultLocale: DEFAULT_LOCALE });
});
app.get("/api/locales/:code", (req, res) => {
	const code = String(req.params.code ?? "");
	if (!isKnownPack(code)) {
		res.status(404).end("unknown locale");
		return;
	}
	const pack = readPackFile(DATA_DIR, code);
	if (!pack) {
		res.status(404).end("locale not installed");
		return;
	}
	res.setHeader("Cache-Control", "no-cache");
	res.json(pack);
});
app.delete("/api/locales/:code", (req, res) => {
	const code = String(req.params.code ?? "");
	if (!isKnownPack(code)) {
		res.status(404).end("unknown locale");
		return;
	}
	if (!removePack(DATA_DIR, code)) {
		res.status(404).end("locale not installed");
		return;
	}
	unloadServerStrings(code);
	res.json({ ok: true });
});
// Serve a theme's full CSS file so the frontend can swap the whole stylesheet.
// Registered before the SPA catch-all below (otherwise it'd return index.html).
app.get("/themes/:id.css", (req, res) => {
	const file = resolveThemeFile(BUILTIN_THEMES_DIR, USER_THEMES_DIR, req.params.id);
	if (!file) {
		res.status(404).end("theme not found");
		return;
	}
	res.setHeader("Content-Type", "text/css; charset=utf-8");
	res.setHeader("Cache-Control", "no-cache");
	// dotfiles: allow — issue #223：Express 5 的 send 默认 dotfiles=ignore，主题文件位于
	// 隐藏目录下（如 ~/.pi-web/themes、npm 全局目录 ~/.local/…）时会被判 404。路径已由
	// resolveThemeFile 校验（id 白名单 + 仅已知目录 + isFile），放行安全。
	res.sendFile(file, { dotfiles: "allow" });
});

// Plugin client bundles: <dataDir>/plugins/<id>/client/* served at
// /plugins/<id>/client/* so the frontend can import() plugin views. Only the
// client/ subtree is exposed — manifest.json and the server-side index.mjs
// (which may hold credentials) never leave the machine. Registered BEFORE the
// SPA catch-all below.
const PLUGINS_DIR = join(DATA_DIR, "plugins");
// 插件 HTTP 路由挂载点：host.route("GET", "/inbox") 实际暴露为
// /plugins-api/<id>/inbox。PI_WEB_TOKEN 鉴权（上方 app.use）自动覆盖；
// 响应已在前面过了 express.json。注意不要在此 catch-all 里消费 body。
app.all(["/plugins-api/:id/*splat", "/plugins-api/:id"], (req, res) => {
	// 多段子路径的 splat 是数组（见 splatParam），拼回 "/" 后再交插件路由。
	const rest = splatParam(req);
	pluginMgr.handleHttp(String(req.params.id ?? ""), req.method, rest, req, res);
});
/** 通用插件代理（host.registerProxy 注册的前缀落到这里）：去前缀后原样透传到
 *  127.0.0.1:port——相对路径/Range/SSE 天然可用。PI_WEB_TOKEN 鉴权已在上方覆盖。
 *  必须站在静态资源与 SPA catch-all 之前，否则子路径被 index.html 吞掉。 */
type ProxyHit = { prefix: string; pluginId: string; host: string; port: number };
function proxyForwardPath(hit: ProxyHit, url: string): string {
	let fwd = String(url ?? "/").slice(hit.prefix.length);
	if (!fwd.startsWith("/")) fwd = `/${fwd}`;
	return fwd || "/";
}
function proxyHttp(hit: ProxyHit, req: express.Request, res: express.Response): void {
	const fwdPath = proxyForwardPath(hit, req.url ?? "/");
	const headers: Record<string, string | string[]> = {};
	for (const [k, v] of Object.entries(req.headers)) {
		if (v === undefined) continue;
		if (k.toLowerCase() === "host") continue;
		if (k.toLowerCase() === "content-length" && req.method !== "GET" && req.method !== "HEAD") continue;
		headers[k] = v as string | string[];
	}
	// 内页拼 SSE/资源绝对地址用（子路径反代下 import.meta 推导不到前缀，靠这个头）。
	headers["x-pi-proxy-prefix"] = hit.prefix;
	let body: Buffer | undefined;
	if (req.method !== "GET" && req.method !== "HEAD" && (req as unknown as { body?: unknown }).body !== undefined) {
		const b = (req as unknown as { body?: unknown }).body;
		if (Buffer.isBuffer(b)) body = b;
		else if (typeof b === "string") body = Buffer.from(b);
		else if (b !== undefined) {
			body = Buffer.from(JSON.stringify(b));
			if (!headers["content-type"]) headers["content-type"] = "application/json";
		}
		if (body) headers["content-length"] = String(body.length);
	}
	const up = proxyRequest(
		{ host: hit.host, port: hit.port, method: req.method, path: fwdPath, headers, timeout: 30000 },
		(upRes) => {
			const out: Record<string, string | string[]> = {};
			for (const [k, v] of Object.entries(upRes.headers)) {
				if (v === undefined) continue;
				const lk = k.toLowerCase();
				if (lk === "connection" || lk === "keep-alive" || lk === "transfer-encoding" || lk === "upgrade") continue;
				out[k] = v as string | string[];
			}
			res.writeHead(upRes.statusCode ?? 502, out);
			upRes.pipe(res);
		},
	);
	up.on("timeout", () => up.destroy(new Error("proxy timeout")));
	up.on("error", (err) => {
		console.error(`[proxy:${hit.prefix}] → 127.0.0.1:${hit.port}${fwdPath} failed:`, err);
		if (!res.headersSent) res.status(502).end("proxy target unreachable");
		else res.end();
	});
	if (body) up.end(body);
	else req.pipe(up);
}
app.use((req, res, next) => {
	const hit = pluginMgr.findProxy(req.path);
	if (!hit) {
		next();
		return;
	}
	proxyHttp(hit, req, res);
});
app.get("/plugins/:id/client/*splat", (req, res) => {
	// 多段子路径（插件 vendor/分包）的 splat 是数组（见 splatParam），拼回 "/"。
	const rest = splatParam(req);
	// 特权 DOM 门禁：声明了 dom 能力的插件，其 bundle 需用户逐个授权后才下发
	// （同源 bundle 技术上拦不住 DOM 访问，门只能放在这里；见 server/plugin-dom.ts）。
	if (pluginMgr.isDomBundleBlocked(String(req.params.id ?? ""))) {
		res.status(403).end("dom access not granted (settings > plugins > grant)");
		return;
	}
	const abs = resolvePluginClientFile(PLUGINS_DIR, req.params.id, rest);
	if (!abs) {
		res.status(404).end("plugin not found");
		return;
	}
	// .mjs 常不在老 mime 表里，手动定 Content-Type 保证 import() 可用
	if (/\.(mjs|js)$/.test(abs)) {
		res.setHeader("Content-Type", "text/javascript; charset=utf-8");
	}
	res.setHeader("Cache-Control", "no-cache"); // 开发期改文件即生效
	// dotfiles: allow — issue #223：插件目录默认在 ~/.pi-web/plugins（隐藏目录段），同上需放行。
	res.sendFile(abs, { dotfiles: "allow" }, (err) => {
		if (err && !res.headersSent)
			res
				.status((err as NodeJS.ErrnoException & { statusCode?: number }).statusCode === 404 ? 404 : 500)
				.end("not found");
	});
});
const webDist = join(pkgRoot, "web", "dist");
/** webDist accessor for buildId() (declared above webDist's const). */
function webDistPath(): string {
	return webDist;
}
if (existsSync(webDist)) {
	// gzip/deflate 响应压缩：前端 bundle ~1MB，局域网/反代场景传输量降到 ~1/4；
	// 对 API JSON 同样生效，WS 升级不受影响
	app.use(compression());
	app.use(
		express.static(webDist, {
			// Vite 产物文件名带内容 hash，可永久强缓存——业务发版后 hash 变化自然失效，
			// index.html 由下方 catch-all 处理（sendFile 不走这里）
			setHeaders(res, filePath) {
				if (filePath.includes(`${sep}assets${sep}`)) {
					res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
				}
			},
		}),
	);
	// 缺失的静态文件必须 404（不能落进下面的 SPA catch-all）：缺少的 hash 产物若
	// 回 index.html（200），浏览器会把 HTML 当 JS/CSS 执行失败黑屏，SW 还会把
	// 它按 200 缓进 STATIC_CACHE，之后即使文件恢复也要清缓存才能好。
	app.use((req, res, next) => {
		const p = req.path;
		if (
			p.startsWith("/assets/") ||
			p.startsWith("/icons/") ||
			p === "/favicon.svg" ||
			p === "/icon.ico" ||
			p === "/manifest.webmanifest"
		) {
			res.status(404).end();
			return;
		}
		next();
	});
	app.get(/^\/(?!api\/|ws).*/, (_req, res) => {
		// Callback form: a failed stat here (npm i -g is mid-replacement of the
		// package dir) responds 503 instead of crashing the request pipeline
		// with an unhandled ENOENT stack trace.
		// index.html pins hashed asset URLs — always disable caching so a rebuild
		// cannot leave the page pointing at stale bundles.
		res.setHeader("Cache-Control", "no-store");
		// dotfiles: allow — issue #223：nvm 等安装路径本身在隐藏目录下（如 ~/.nvm/…），同上需放行。
		res.sendFile(join(webDist, "index.html"), { dotfiles: "allow" }, (err) => {
			if (err && !res.headersSent) {
				res.status(503).send("正在更新 ccui，请稍后刷新…");
			}
		});
	});
}

const httpServer = createServer(app);
const wss = new WebSocketServer({
	noServer: true,
	// 右键上传走单帧 base64（100MB 文件 → ~133MB 文本）：上限与
	// files-service 的上传 cap 对齐（base64 上限 + 1MB 包络余量），
	// 超限帧由 ws 层直接拒收，不进 handler 再分配 Buffer。
	maxPayload: WS_MAX_PAYLOAD_BYTES,
	// Per-message deflate: big-session snapshots serialize to multi-MB JSON
	// strings; wire-level compression cuts that several-fold. threshold keeps
	// tiny messages (notices/heartbeats) uncompressed to save CPU.
	perMessageDeflate: { threshold: 16 * 1024 },
});

// ---------------------------------------------------------------------------
// Origin / Host admission for WebSocket upgrades.
//
// Browsers attach an Origin header; non-browser clients (curl, ws scripts)
// usually don't — they're admitted by the network layer / reverse proxy.
// Rules (checked in order):
//   4. No Origin header → admit (non-browser client).
//   5. Anything else → 403 + close.
//
// Dev-mode note: the Vite dev server (:5173) proxies /ws to the backend on
// :8788, so their authorities differ — the dev:server script sets
// PI_WEB_ALLOW_ORIGINS=http://localhost:5173,http://127.0.0.1:5173 for that.
// LAN / reverse-proxy setups add their own origin the same way.
// ---------------------------------------------------------------------------

/** "host" or "host:port" → { hostname, port }. */
function parseAuthority(a: string): { hostname: string; port: string } {
	try {
		const u = new URL(`http://${a}`);
		return { hostname: u.hostname.toLowerCase(), port: u.port || "80" };
	} catch {
		return { hostname: "", port: "" };
	}
}

function originAllowed(req: IncomingMessage): boolean {
	const hostHeader = (req.headers.host ?? "").toLowerCase();
	const host = parseAuthority(hostHeader);
	if (ALLOW_HOSTS.length > 0 && !ALLOW_HOSTS.includes(host.hostname)) {
		return false;
	}
	const origin = req.headers.origin;
	if (!origin) return true; // non-browser client
	const o = origin.toLowerCase();
	if (ALLOW_ORIGINS.includes(o)) return true;
	if (o === "null") return false; // file:// pages etc. are not trusted
	const ori = parseAuthority(o.replace(/^[a-z]+:\/\//, ""));
	if (ori.hostname === host.hostname && ori.port === host.port) return true;
	// Browsers treat host:port pairs on the SAME host as different origins —
	// do not accept them. (Dev-mode proxying is handled by PI_WEB_ALLOW_ORIGINS
	// set in the dev:server script; LAN/reverse-proxy setups add their origin.)
	return false;
}

httpServer.on("upgrade", (req, socket, head) => {
	let pathname = "/";
	try {
		pathname = new URL(req.url ?? "/", "http://localhost").pathname;
	} catch {
		/* fall through to the path check below */
	}
	// 通用插件代理的 websocket 透传（live-reload 这类 socket 走这条；与 proxyHttp 同前缀表）。
	const proxyHit = pluginMgr.findProxy(pathname);
	if (proxyHit) {
		if (!originAllowed(req)) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			socket.destroy();
			return;
		}
		if (AUTH_TOKEN && !tokenOk(req)) {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			socket.destroy();
			return;
		}
		const target = createConnection(proxyHit.port, proxyHit.host);
		const tearDown = (): void => {
			try {
				socket.destroy();
			} catch {
				/* already gone */
			}
			try {
				target.destroy();
			} catch {
				/* already gone */
			}
		};
		target.on("error", tearDown);
		socket.on("error", tearDown);
		target.setTimeout(10000, tearDown);
		target.on("connect", () => {
			target.setTimeout(0);
			let fwdPath = String(req.url ?? "/").slice(proxyHit.prefix.length) || "/";
			if (!fwdPath.startsWith("/")) fwdPath = `/${fwdPath}`;
			const lines = [`${req.method} ${fwdPath} HTTP/${req.httpVersion}`];
			for (const [k, v] of Object.entries(req.headers)) {
				if (k.toLowerCase() === "host") {
					lines.push(`host: 127.0.0.1:${proxyHit.port}`);
					continue;
				}
				if (Array.isArray(v)) for (const x of v) lines.push(`${k}: ${x}`);
				else if (v !== undefined) lines.push(`${k}: ${v}`);
			}
			lines.push("", "");
			try {
				target.write(lines.join("\r\n"));
				if (head?.length) target.write(head);
				socket.pipe(target).pipe(socket);
			} catch {
				tearDown();
			}
		});
		return;
	}
	if (pathname !== "/ws") {
		socket.destroy();
		return;
	}
	if (!originAllowed(req)) {
		// Reject cross-origin browser pages outright. The browser sees a failed
		// WS connect; the page's own reconnect loop then backs off and retries.
		socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		socket.destroy();
		return;
	}
	if (AUTH_TOKEN && !tokenOk(req)) {
		socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		socket.destroy();
		return;
	}
	wss.handleUpgrade(req, socket, head, (ws) => {
		wss.emit("connection", ws, req);
	});
});

// Heartbeat: lets clients detect half-open connections (server killed without
// closing sockets, sleep/wake, network partitions). Also broadcasts lightweight
// server host metrics (CPU and memory usage) sampled every ~2s.
const HEARTBEAT_INTERVAL_MS = 2_000;
const sampleHostMetrics = createHostMetricsSampler();

const heartbeatTimer = setInterval(() => {
	let message: ServerMessage = { type: "heartbeat" };
	try {
		message = { type: "heartbeat", hostMetrics: sampleHostMetrics() };
	} catch {
		// 继续发送普通心跳，下一轮重试采样。
	}

	if (wss.clients.size > 0) {
		const payload = JSON.stringify(message);
		for (const ws of wss.clients) {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(payload);
			}
		}
	}
}, HEARTBEAT_INTERVAL_MS);
// Unref'd so it never blocks exit: heartbeat alone must not hold the event loop open.
heartbeatTimer.unref?.();

/** dispatch 表所需的方法契约（由 ClientSession 实现）。 */

/** TerminalManager 的 dispatch 面（两个引擎共用同一实现类）。 */
export interface TerminalManagerLike {
	create(
		id: string,
		cwd: string,
		cols: number,
		rows: number,
		fallbackCwd: string,
		title?: string,
		opts?: { forceBash?: boolean; locale?: string },
	): void;
	input(id: string, data: string): void;
	resize(id: string, cols: number, rows: number): void;
	kill(id: string): void;
	rename(id: string, title: string): void;
	runCommand(id: string, command: CommandDef, cols: number, rows: number, fallbackCwd: string): void;
}

export interface DispatchSession {
	cwd: string;
	/** pi 引擎：该工作区是否属于此客户端已知项目（会话协作按项目授权）。 */
	isKnownProject?(cwd: string): boolean;
	prompt(text: string, attachments?: PromptAttachment[], queue?: boolean): Promise<void>;
	/** Remove one queued prompt (steer/followUp) — the ✕ on a pending bubble.
	 *  `index` is the bubble position (identity); omitted = text fallback. */
	removeQueued(kind: "steer" | "followUp", text: string, index?: number): void;
	/** Save the unsent composer draft for the given session (pi engine only;
	 *  DSH sessions don't implement it — dispatch uses `?.` so it's skipped there). */
	saveDraft?(sessionId: string, text: string, ts: number): void;
	abort(): Promise<void>;
	abortBash(): Promise<void>;
	/** 手动重试上次失败的模型调用（自动重试次数用完、已停止标红后）。 */
	retryLast(): Promise<void>;
	killBackgroundServer(port?: number, taskId?: string): Promise<boolean>;
	killAllBackgroundServers(): Promise<string[]>;
	listBgServers(): Promise<void>;
	/** 返回值语义见 SlashHost.newChat：布尔值 = 是否落在一个可接收首条的空白
	 *  新对话（/new <prompt> 用）。此处只管转发，返回值被丢弃，故允许 void。
	 *  preset = DSH Agent 预设（pi 引擎忽略）。 */
	newChat(preset?: string, ephemeral?: boolean): Promise<boolean | void>;
	promptNewTask?(cwd: string, text: string, attachments?: PromptAttachment[]): Promise<void>;
	editMessage(
		messageId: string,
		text: string,
		attachments?: PromptAttachment[],
		target?: { conversationId?: string; sessionFile?: string; sessionId?: string },
	): Promise<void>;
	forkSession?(messageId: string, position?: "before" | "at", targetConvId?: string): Promise<void>;
	cycleModel(): Promise<void>;
	cycleThinking(): void;
	flushSnapshot(forceFull?: boolean): void;
	pushSlashCommands(): Promise<void>;
	/** 取一条工具的**定义说明** → `tool_info`（工具卡右键 → 「显示工具详细信息」）。
	 *  pi 与 dsh 都实现了；缺失时 dispatch 回 `unsupported`（不静默 —— 否则点开弹窗
	 *  会永远停在「读取中」）。 */
	getToolInfo?(name: string): void | Promise<void>;
	refreshSessions(): Promise<void>;
	refreshPinnedSessions(): Promise<void>;
	refreshProjectSessions?(path: string): Promise<void>;
	pushProjects(): Promise<void>;
	removeProject(path: string): Promise<void>;
	/** 拖动排序后提交项目排列顺序（校验、持久化并回推 projects）。 */
	reorderProjects(paths: string[]): Promise<void>;
	deleteSession(path: string): Promise<void>;
	deleteSessions?(paths: string[]): Promise<void>;
	archiveSession?(path: string, archived: boolean): Promise<void>;
	pinSession?(path: string, pinned: boolean): Promise<void>;
	refreshArchivedSessions?(): Promise<void>;
	renameSession(path: string, name: string): Promise<void>;
	renameConversation(id: string, name: string): Promise<void>;
	dismissConversation(id: string, withFinishedSubagents?: boolean, force?: boolean): Promise<void>;
	dismissFinishedSubagents(parentId?: string): Promise<void>;
	handoffSubagent?(fromRunId: string, toRunId: string, payload: string): Promise<void>;
	persistConversation?(id: string): Promise<void>;
	switchSession(path: string, opts?: { traceId?: string; requestId?: number }): Promise<void>;
	switchPendingMemberSession?(sessionId: string, opts?: { traceId?: string; requestId?: number }): Promise<void>;
	switchConversation(id: string, opts?: { traceId?: string; requestId?: number }): Promise<void>;
	listFiles(path?: string): Promise<void>;
	searchFiles(query: string, reqId: number): Promise<void>;
	searchSessions(query: string, reqId: number): Promise<void>;
	scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void>;
	/** SCM「AI 生成提交信息」（scm_commitmsg）：当前模型一次性补全，应答 kind
	 *  "commitmsg" 的 scm_data；pi 引擎之外的会话实现缺失时分发处兜底报错。 */
	scmGenCommitMessage?(reqId: number): Promise<void>;
	readFile(path: string): Promise<void>;
	writeFile(path: string, text: string): Promise<void>;
	uploadFile(dirPath: string, name: string, data: string): Promise<void>;
	/** 文件树右键菜单的文件操作（contextmenu.file：新建/重命名/删除/复制移动）。 */
	createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void>;
	renameEntry(path: string, newName: string): Promise<void>;
	deleteEntry(path: string): Promise<void>;
	copyEntry(src: string, destDir: string, move?: boolean): Promise<void>;
	revealEntry(path: string): Promise<void>;
	openDefaultEntry(path: string): Promise<void>;
	listModels(): Promise<void>;
	setModel(modelId: string): Promise<void>;
	/** 全局默认模型（pi 引擎专有；DSH 无此概念，实现缺失时 dispatch 侧 `?.` 忽略）。 */
	setDefaultModel?(modelId: string): Promise<void>;
	clearDefaultModel?(): void;
	setThinking(level: string): void;
	setCwd(path: string): Promise<void>;
	/** 设置当前项目的额外工作区根（宿主侧多根，见 protocol 的 set_workspace_roots）。 */
	setWorkspaceRoots(roots?: string[]): Promise<void>;
	completePath(path: string): Promise<void>;
	makeDir(path: string, setAsCwd?: boolean): Promise<void>;
	resolveDialog(id: number, value: string | boolean | null): void;
	installPiAgent(): Promise<void>;
	setProviderApiKey(provider: string, apiKey: string): Promise<void>;
	clearProviderApiKey(provider: string): Promise<void>;
	startProviderOAuth(provider: string): void;
	replyProviderOAuth(flowId: string, promptId: string, value: string): void;
	cancelProviderOAuth(flowId: string): void;
	listProviderOAuthFlows(): void;
	logoutProviderOAuth(provider: string): Promise<void>;
	listModelsConfig(): Promise<void>;
	reloadModelsConfig(): Promise<void>;
	saveModelConfig(providerId: string, config: unknown): Promise<void>;
	deleteModelConfig(providerId: string): Promise<void>;
	listProviders(): Promise<void>;
	listProviderKeys(): void;
	addProviderKey(provider: string, apiKey: string, name?: string): Promise<void>;
	activateProviderKey(provider: string, keyName: string): Promise<void>;
	removeProviderKey(provider: string, keyName: string): Promise<void>;
	fetchModelsList(reqId: number, baseUrl: string, apiKey?: string, authHeader?: boolean, api?: string): Promise<void>;
	testModelConnection?(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
	): Promise<void>;
	refreshProviderModels(providerId: string, reqId: number): Promise<void>;
	refreshBuiltinModels(reqId: number): Promise<void>;
	appendBuiltinModel(providerId: string, model: unknown, reqId: number): Promise<void>;
	cloneProvider(provider: string, reqId: number): Promise<void>;
	getTerminalManager(conversationId?: string): TerminalManagerLike | undefined;
	getTerminalCwd(conversationId?: string): string;
	listCommands(): Promise<void>;
	saveCommands(commands: CommandDef[]): Promise<void>;
	setGoal(goal: string, opts?: { reviewModel?: string; maxRounds?: number; locked?: boolean }): Promise<void>;
	clearGoal(): Promise<void>;
	startGoalWizard(text: string, opts?: { wizardModel?: string; maxRounds?: number; locked?: boolean }): Promise<void>;
	setGoalPrefs(opts?: { reviewModel?: string; maxRounds?: number; locked?: boolean }): Promise<void>;
	pushSettings(): void;
	setSettings(partial: {
		promptMode?: "append" | "replace";
		customSystemPrompt?: string;
		promptTemplate?: string;
		promptOverrides?: Record<string, string>;
		disabledSkills?: string[];
		disabledExtensions?: string[];
		disabledPlugins?: string[];
		/** 宿主 UI 布局偏好（插件 UI 贡献 + 内置条目的隐藏/排序/分组；纯 UI，per-client）。 */
		uiLayout?: UiLayoutPrefs;
		terminalToolsEnabled?: boolean;
		terminalBash?: boolean;
		terminalBashIdleMs?: number;
		terminalBashMaxForegroundMs?: number;
		editSoftEnabled?: boolean;
		thinkingWrap?: boolean;
		toolsWrap?: boolean;
		toolImagesEnabled?: boolean;
		visionBridgeEnabled?: boolean;
		visionBridgeModel?: string | null;
		visionBridgePromptMode?: "append" | "replace";
		visionBridgePrompt?: string;
		scmCommitMsgPromptMode?: "append" | "replace";
		scmCommitMsgPrompt?: string;
		reviewPrompt?: string;
		reviewDisabledSkills?: string[];
	}): Promise<void>;
	reloadExtensions(): Promise<void>;
	/** DSH engine only: Agent 预设名录刷新/空白切换/默认设置。 */
	refreshAgentPresets?(): Promise<void>;
	selectAgentPreset?(preset: string): Promise<void>;
	setDefaultAgentPreset?(preset: string): Promise<void>;
	/** DSH engine only: 权限预设热切换/新会话默认（三档）。 */
	setPermissionPreset?(preset: string): Promise<void>;
	setDefaultPermissionPreset?(preset: string): Promise<void>;
	/** DSH engine only: answer a model ask_user_question dialog. */
	answerQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
	): Promise<void>;
	/** 浏览器页面调用回包（browser_page 工具，pi 引擎专有；DSH 无页面桥，
	 *  方法缺失时 dispatch 侧的 `?.` 直接忽略这条消息）。 */
	resolvePageCall?(id: string, ok: boolean, result?: unknown, error?: string): void;
	forkSession?(messageId: string, position?: "before" | "at", conversationId?: string): Promise<void>;
	rollbackSession?(messageId: string, conversationId?: string, restoreWorkspace?: boolean): Promise<void>;
	resolveToolApproval?(
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		/** "category" = 顺带记住本对话的该同类档位；"all" = 本对话后续全部允许。 */
		scope?: "once" | "category" | "all",
	): boolean;
	/** 设置当前对话的审批放行策略（设置面板撤销区；纯内存态）。 */
	setApprovalPolicy?(partial: { conversationId?: string; allowAll?: boolean; categories?: string[] }): void;
	updatePlan?(steps: import("./protocol.js").PlanStep[], activeStepId?: string | null, conversationId?: string): void;
	savePreset(name: string): Promise<void>;
	applyPreset(name: string): Promise<void>;
	deletePreset(name: string): Promise<void>;
	/** Upsert 一个子代理模板（全局共享）。 */
	saveSubagentTemplate(template: UiSubagentTemplate): Promise<void>;
	saveApprovalRule?(rule: UiApprovalRule): Promise<void>;
	saveApprovalRules?(rules: UiApprovalRule[]): Promise<void>;
	deleteApprovalRule?(id: string): Promise<void>;
	resetBuiltinApprovalRule?(id: string): Promise<void>;
	/** 当前客户端的服务端语言（issue #91 v2：归一化 UI 代码，zh/EN/ja/…）。 */
	getLang(): string;
	/** Browser UI locale report (hello.locale / set_locale) — persist per
	 *  client and refresh lang-aware prompts (streaming-safe). */
	setLocale(locale: string): Promise<void>;
	/** 删除一个子代理模板。 */
	deleteSubagentTemplate(name: string): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	activeConversations(): number;
	pendingMessages(): number;
}

/** 引擎无关的服务接口（index.ts attach 流程 + 插件扩展点所需）。 */
export interface EngineService {
	attach(clientId: string, send: (msg: ServerMessage) => void): Promise<DispatchSession>;
	detach(clientId: string, send: (msg: ServerMessage) => void): void;
	get(clientId: string): DispatchSession | undefined;
	disposeAll(): Promise<void>;
	/** Snapshot still-streaming conversations for post-restart resume (pi
	 *  engine records them). Called from graceful shutdown. */
	recordInterruptedRuns(): void;
	noteSocketOpen(): void;
	noteSocketClose(): void;
	isQuiesced(): boolean;
	quiesce(): void;
	unquiesce(): void;
	quiesceInfo(): { quiesced: boolean; quiescedSince?: number };
	serviceStatus(): {
		pid: number;
		version: string;
		cwd: string;
		quiesced: boolean;
		quiescedSince?: number;
		connectedClients: number;
		activeConversations: number;
		pendingMessages: number;
	};
	activeConversations(): number;
	pendingMessages(): number;
	applyPluginAgentTools(): void;
	applyPluginCommandCatalog(): void;
	refreshBackgroundServers(): void;
	/** Browser UI locale report (hello.locale / set_locale) — persist per
	 *  client and refresh lang-aware prompts (streaming-safe). */
	setLocale(clientId: string, locale: string): Promise<void>;
	/** 手动过户（pi 引擎实现；DSH 未实现 → dispatch 回落提示）。 */
	takeOverConversation?(targetId: string, ownerId: string, convId: string): Promise<void>;
	/** 跨页作答预告 + 答案转交（pi 引擎实现；DSH 未实现 → dispatch 回落提示）。 */
	peekElsewhereQuestion?(targetId: string, ownerId: string, convId: string): Promise<void>;
	answerElsewhereQuestion?(
		targetId: string,
		ownerId: string,
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
	): Promise<void>;
	onQuit?: (() => boolean) | undefined;
	onToolEvent?:
		| ((ev: {
				phase: "start" | "end";
				toolName: string;
				conversationId: string;
				durationMs?: number;
				isError?: boolean;
		  }) => void)
		| undefined;
	/** bash/read 插件拦截（P1-5，pi 引擎；dsh 引擎无 customTool 注册面，不接）。 */
	toolGuard?:
		| {
				pre: (
					req: ToolPreRequest,
					lang: string,
				) => Promise<{
					verdict:
						| { decision: "allow" }
						| { decision: "deny"; reason?: string; reasonEn?: string }
						| { decision: "ask"; reason?: string; reasonEn?: string };
					pluginId?: string;
				}>;
				post: (
					req: ToolPostRequest,
					lang: string,
				) => Promise<{ content?: Array<{ type: string; text?: string }>; pluginIds: string[] } | undefined>;
		  }
		| undefined;
	/** 运行轨迹事件转发（pi 引擎发射；dsh 引擎暂不发射，插件收不到即无轨迹）。 */
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
	/** 请求前插件低信任上下文（pi 引擎；dsh 引擎暂无时插件返回空）。 */
	requestContextCollector?:
		((snapshot: PluginRequestSnapshot) => { text: string; pluginIds?: string[]; ids?: string[] } | null) | undefined;
	/** 对话切换通知（切历史会话/切 running 对话/新对话/切项目，pi 引擎）。 */
	onConversationChanged?: (() => void) | undefined;
	/** 当前打开对话的快照（pi 引擎；dsh 引擎无此方法，插件回退空态）。 */
	readConversationForPlugins?: (() => PluginConversationSnapshot | null) | undefined;
	/** 按 clientId + conversationId + messageId 精确读取消息（仅标准 pi 引擎）。 */
	getConversationMessageForPlugins?: (
		conversationId: string,
		messageId: string,
		clientId?: string,
	) => import("./plugins.js").PluginConversationMessage | null;
	/** 插件无头调用 agent（pi 引擎；dsh 引擎暂无，host.chat 明确拒绝）。 */
	chatFromPlugin?:
		((pluginId: string, req: PluginChatRequest) => Promise<{ conversationId: string; clientId: string }>) | undefined;
	pluginToolsProvider?: (() => unknown[]) | undefined;
	pluginCommandsProvider?: (() => unknown[]) | undefined;
	pluginBgTasksProvider?: (() => BgServer[]) | undefined;
	pluginStopBgTask?: ((taskId: string) => boolean) | undefined;
	/** 把「界面插件」停用名单交给引擎侧（pi 引擎写全局停用表，见 plugins 停用语义）。 */
	pluginsDisabledWriter?: ((ids: string[]) => void) | undefined;
	/** 读全局停用表（设置快照里与客户端设置取并集，保证开关显示 = 实际激活状态）。 */
	pluginsDisabledReader?: (() => string[]) | undefined;
	/** 当前客户端 UI 语言（插件列表/诊断文案用；dsh 引擎不必有）。 */
	getLang?: (() => string) | undefined;
	onClientCwdChanged?: ((cwd: string, roots: string[]) => void) | undefined;
}

const service: EngineService = new AgentService(
	CWD,
	// Per-client persisted UI state: last-used workspace + recent projects.
	join(DATA_DIR, "client-state.json"),
);
initAttachmentStore(DATA_DIR);
loadServerStrings(DATA_DIR);
// 内置插件：每次启动把随包发行的副本同步到 <dataDir>/plugins/（插件代码永远跟应用版本一致；
// 插件自己的 data/ 不动）。必须在 new PluginManager 之前 —— 它构造时就要读停用表。
syncBundledPlugins(DATA_DIR);
// Optional UI plugins (<dataDir>/plugins/<id>/): scanned on every client
// attach so freshly dropped plugins appear without a server restart.
const pluginMgr = new PluginManager(DATA_DIR, CWD, BUNDLED_PLUGIN_IDS);
/** Session collaboration service (host-authoritative; shared across all clients). */
const collabService =
	service instanceof AgentService
		? service.initCollaboration({
				dataDir: DATA_DIR,
				isEnabled: () => !pluginMgr.disabledIds().includes("session-collab"),
				dispatchMode: () => pluginMgr.collaborationDispatchMode,
			})
		: undefined;
function broadcastCollabMessage(msg: ServerMessage): void {
	let payload: string;
	try {
		payload = JSON.stringify(msg);
	} catch {
		return;
	}
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		try {
			client.send(payload);
		} catch {
			/* dead socket cleaned up elsewhere */
		}
	}
}
if (collabService) {
	collabService.onUpdate((ev) => {
		broadcastCollabMessage({ type: "collab_update", ...ev });
	});
}

function sendCollabAck(send: (msg: ServerMessage) => void, requestId: string, r: CollabResult): void {
	send({
		type: "collab_ack",
		requestId,
		ok: r.ok,
		...(r.revision !== undefined ? { revision: r.revision } : {}),
		...(r.errorCode ? { errorCode: r.errorCode } : {}),
		...(r.error ? { error: r.error } : {}),
		result: toAckPayload(r),
	});
}

async function handleCollabCommand(
	clientId: string,
	send: (msg: ServerMessage) => void,
	requestId: string,
	command: CollabCommand,
): Promise<void> {
	const cs = service.get(clientId);
	const collab = service instanceof AgentService ? service.collaboration : undefined;
	if (!collab || !cs || typeof cs.isKnownProject !== "function") {
		sendCollabAck(send, requestId, { ok: false, errorCode: "DISABLED", error: "会话协作不可用" });
		return;
	}
	const actor: CollabActor = { kind: "user", clientId };
	const ack = (r: CollabResult): void => sendCollabAck(send, requestId, r);
	try {
		if (command.kind === "snapshot") {
			if (!cs.isKnownProject(command.projectCwd)) {
				ack({ ok: false, errorCode: "FORBIDDEN", error: "未授权的项目" });
				return;
			}
			const snap = collab.snapshot(command.projectCwd);
			send({ type: "collab_snapshot", ...snap });
			send({ type: "collab_ack", requestId, ok: true, revision: snap.revision });
			return;
		}
		const want = "projectCwd" in command && typeof command.projectCwd === "string" ? command.projectCwd : "";
		const cwd = want ? (cs.isKnownProject(want) ? want : "") : cs.cwd;
		if (!cwd) {
			ack({ ok: false, errorCode: "FORBIDDEN", error: "未授权的项目" });
			return;
		}
		switch (command.kind) {
			case "works": {
				const client = service instanceof AgentService ? service.get(clientId) : undefined;
				if (!client?.collabPromptTarget(cwd, command.conversationId, command.parentSessionId))
					return ack({ ok: false, errorCode: "FORBIDDEN" });
				return ack(collab.works(cwd, command.parentSessionId, command.offset));
			}
			case "set_enabled": {
				const client = service instanceof AgentService ? service.get(clientId) : undefined;
				if (!client || !Object.is(client, cs)) return ack({ ok: false, errorCode: "FORBIDDEN" });
				return ack(
					await collab.setParentEnabled(cwd, command.parentSessionId, command.enabled, () =>
						service.get(clientId) !== client
							? { ok: false, errorCode: "FORBIDDEN" }
							: client.collabSwitchGuard(cwd, command.conversationId, command.parentSessionId),
					),
				);
			}
			case "create": {
				if (!String(command.instruction ?? "").trim()) {
					ack({ ok: false, errorCode: "INVALID", error: "请填写首个任务内容" });
					return;
				}
				const r = await collab.createMember({
					cwd,
					parentSessionId: command.parentSessionId,
					name: command.name,
					instruction: command.instruction ?? "",
					title: command.name,
					model: command.model,
					thinkingLevel: command.thinkingLevel,
					requestKey: `ui:${requestId}`,
					actor,
				});
				ack(r);
				return;
			}
			case "attach": {
				const r = await collab.attach({
					cwd,
					parentSessionId: command.parentSessionId,
					childSessionId: command.childSessionId,
					...(command.expectedRevision !== undefined ? { expectedRevision: command.expectedRevision } : {}),
					actor,
				});
				ack(r);
				return;
			}
			case "detach": {
				const r = await collab.detach({
					cwd,
					linkId: command.linkId,
					...(command.expectedRevision !== undefined ? { expectedRevision: command.expectedRevision } : {}),
					actor,
				});
				ack(r);
				return;
			}
			case "dispatch": {
				if ("reply" in command)
					return ack({
						ok: false,
						errorCode: "INVALID",
						error: pick(cs.getLang(), "请刷新页面后重新指定成员。", "Reload and select the member again."),
					});
				const r = await collab.dispatch({
					cwd,
					parentSessionId: command.parentSessionId,
					childSessionId: command.childSessionId,
					linkId: command.linkId,
					instruction: command.instruction,
					...(command.title ? { title: command.title } : {}),
					requestKey: `ui:${requestId}`,
					actor,
				});
				ack(r);
				return;
			}
			case "steer": {
				const r = await collab.steer({
					cwd,
					taskId: command.taskId,
					instruction: command.instruction,
					actor,
					lang: cs.getLang(),
				});
				ack(r);
				return;
			}
			case "cancel_await": {
				const client = service instanceof AgentService ? service.get(clientId) : undefined;
				if (!client?.collabFindConv(command.parentSessionId))
					return ack({ ok: false, errorCode: "FORBIDDEN", error: "Parent session is not open." });
				return ack(await collab.awaitService.cancel(cwd, command.parentSessionId, command.waitId));
			}
			case "stop": {
				const r = await collab.stop({ cwd, taskId: command.taskId, actor });
				ack(r);
				return;
			}
			case "task": {
				const r = await collab.taskDetail({ cwd, taskId: command.taskId, actor });
				ack(r);
				return;
			}
			case "progress": {
				const r = await collab.status({ cwd, taskId: command.taskId, actor });
				if (r.ok && r.task?.status === "running" && service instanceof AgentService) {
					r.text = service.collabProgress(cwd, r.task.targetSessionId, r.task.taskId);
				}
				ack(r);
				return;
			}
			case "mention":
			case "send_work":
			case "send_results": {
				const client = service instanceof AgentService ? service.get(clientId) : undefined;
				const target = () => client?.collabPromptTarget(cwd, command.conversationId, command.parentSessionId);
				const origin = target();
				const stale = () =>
					ack({ ok: false, errorCode: "INVALID", error: "主会话已切换，请重新发送 / Parent session changed" });
				if (!client || !origin || !Object.is(client, cs)) return stale();
				if (command.kind === "send_work") {
					if (!collab.isParentEnabled(cwd, command.parentSessionId)) return ack({ ok: false, errorCode: "DISABLED" });
					const r = collab.works(cwd, command.parentSessionId, 0, command.workId);
					if (!r.ok || !r.works?.length || !command.text.trim()) return ack({ ok: false, errorCode: "INVALID" });
					const w = r.works[0];
					return ack(
						await client.promptWithReceipt(
							"User-selected work reference: " +
								JSON.stringify({ workId: w.workId, title: w.title }) +
								"\n" +
								command.text,
							command.attachments,
							command.queue,
						),
					);
				}
				if (command.kind === "mention") {
					if (!collab.isParentEnabled(cwd, command.parentSessionId))
						return ack({ ok: false, errorCode: "DISABLED", error: "Session collaboration is off." });
					const { members, text, parentSessionId } = command;
					if (
						!Array.isArray(members) ||
						!members.length ||
						members.length > 8 ||
						members.some((m) => !m || typeof m.linkId !== "string" || typeof m.childSessionId !== "string") ||
						new Set(members.map((m) => m.linkId)).size !== members.length ||
						typeof text !== "string" ||
						!text.trim()
					)
						return ack({
							ok: false,
							errorCode: "INVALID",
							error: pick(cs.getLang(), "请选择成员并输入要求。", "Select members and enter a request."),
						});
					const list = await collab.list({ cwd, parentSessionId, actor });
					if (service.get(clientId) !== client || target() !== origin) return stale();
					const selected = members.flatMap(
						(m) =>
							list.members?.filter((row) => row.linkId === m.linkId && row.childSessionId === m.childSessionId) ?? [],
					);
					if (selected.length !== members.length)
						return ack({
							ok: false,
							errorCode: "RELATION_CONFLICT",
							error: pick(cs.getLang(), "成员已变更，请重新选择。", "Membership changed. Select the member again."),
						});
					const inline = selected.map((row, i) => {
						const token = members[i]?.token;
						return {
							...row,
							token:
								typeof token === "string" && /^@[^\r\n]{1,256}$/.test(token) && text.includes(token)
									? token
									: undefined,
						};
					});
					if (
						inline.some((m, i) => members[i]?.token !== m.token) ||
						new Set(inline.filter((m) => m.token).map((m) => m.token)).size !== inline.filter((m) => m.token).length
					)
						return ack({
							ok: false,
							errorCode: "INVALID",
							error: pick(cs.getLang(), "请重新选择 @ 成员。", "Select the mentioned members again."),
						});
					return ack(await client.promptWithMentions(inline, text.trim(), command.attachments));
				}
				const r = await collab.prepareResultPrompt(cwd, command.parentSessionId, command.taskIds, command.text);
				if (!r.ok || !r.text) return ack(r);
				if (service.get(clientId) !== client || target() !== origin) return stale();
				// prompt captures its target synchronously. Never wait for model completion in the composer.
				ack(await client.promptWithReceipt(r.text, command.attachments, command.queue));
				return;
			}
			case "result": {
				const r = await collab.result({ cwd, taskId: command.taskId, actor });
				ack(r);
				return;
			}
		}
	} catch (err) {
		ack({ ok: false, errorCode: "STORAGE_ERROR", error: (err as Error).message });
	}
}
// ---------------------------------------------------------------------------
// 插件目录授权（issue #146）：插件要访问**工作区之外**的目录时，向所有在线客户端推一条
// plugin_path_request，等第一个答复；同意则写进全局授权表（设置面板可撤销），超时=拒绝。
// 这条流程只解决「用户知情 + 可撤销」——插件的服务端代码本来就是全权 Node 代码，
// 想真正限制得靠 OS 沙箱（不在本项目范围），所以这里的价值是让受支持路径覆盖更多场景。
// ---------------------------------------------------------------------------
interface PendingPathRequest {
	resolve: (ok: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
}
const pendingPathRequests = new Map<string, PendingPathRequest>();
/** 把授权表推给所有在线客户端（设置面板展示 + 撤销后刷新）。 */
function pushPluginGrants(): void {
	const grants = pluginMgr.grants.list();
	const payload = JSON.stringify({ type: "plugin_grants", grants });
	for (const client of wss.clients) {
		if (client.readyState === WebSocket.OPEN) {
			try {
				client.send(payload);
			} catch {
				/* 死连接：index.ts 自己会清理 */
			}
		}
	}
}
pluginMgr.pathAccessRequester = (pluginId, dir, reason) =>
	new Promise<boolean>((resolve) => {
		const id = randomUUID();
		const timer = setTimeout(() => {
			pendingPathRequests.delete(id);
			resolve(false);
		}, 120_000);
		pendingPathRequests.set(id, { resolve, timer });
		const payload = JSON.stringify({
			type: "plugin_path_request",
			id,
			pluginId,
			path: dir,
			...(reason ? { reason } : {}),
		});
		for (const client of wss.clients) {
			if (client.readyState === WebSocket.OPEN) {
				try {
					client.send(payload);
				} catch {
					/* 死连接 */
				}
			}
		}
	});

// 用户点了「允许」→ 授权表变了 → 立刻重推给所有在线客户端（设置面板「已授权目录」即时可见）。
pluginMgr.onGrantsChanged = () => pushPluginGrants();
// ---------------------------------------------------------------------------
// 插件能力授权（host.requestPermission）：向所有在线客户端推一条
// plugin_permission_request，等第一个答复；remember=true 落盘，否则只记内存。
// 超时 120s 视为拒绝（与目录授权同窗口）。
// ---------------------------------------------------------------------------
interface PendingPermissionRequest {
	resolve: (ans: { ok: boolean; remember: boolean }) => void;
	timer: ReturnType<typeof setTimeout>;
}
const pendingPermissionRequests = new Map<string, PendingPermissionRequest>();
/** 把能力授权表推给所有在线客户端（设置面板展示 + 撤销后刷新）。 */
function pushPluginPermissions(): void {
	const payload = JSON.stringify({ type: "plugin_permissions", grants: pluginMgr.permGrants.list() });
	for (const client of wss.clients) {
		if (client.readyState === WebSocket.OPEN) {
			try {
				client.send(payload);
			} catch {
				/* 死连接 */
			}
		}
	}
}
pluginMgr.permissionRequester = (pluginId, req) =>
	new Promise<{ ok: boolean; remember: boolean }>((resolve) => {
		const id = randomUUID();
		const resolved = JSON.stringify({ type: "plugin_permission_resolved", id });
		const timer = setTimeout(() => {
			pendingPermissionRequests.delete(id);
			for (const client of wss.clients) {
				if (client.readyState === WebSocket.OPEN) {
					try {
						client.send(resolved);
					} catch {
						/* 死连接 */
					}
				}
			}
			resolve({ ok: false, remember: false });
		}, 120_000);
		pendingPermissionRequests.set(id, { resolve, timer });
		const ask = JSON.stringify({
			type: "plugin_permission_request",
			id,
			pluginId,
			family: req.family,
			...(req.hosts ? { hosts: req.hosts } : {}),
			...(req.models ? { models: req.models } : {}),
			...(req.reason ? { reason: req.reason } : {}),
		});
		for (const client of wss.clients) {
			if (client.readyState === WebSocket.OPEN) {
				try {
					client.send(ask);
				} catch {
					/* 死连接 */
				}
			}
		}
	});
pluginMgr.onPermGrantsChanged = () => pushPluginPermissions();

// 内置定时任务（issue #184）：全局 <dataDir>/scheduler-tasks.json，TTL 与
// client-state 同级；Agent 工具建的任务优先唤醒发起对话（issue #193：
// wakeConversation steer 投递，不切用户当前对话），原对话不在先回落同项目
// 活跃对话（issue #231：视口兜底＋自动重绑定＋明确降级提示），都没有才无头伪
// 客户端（chatFromScheduler）；单次任务触发后自动删除。DSH 引擎无这俩方法时
// executor 回 not-supported（历史里记失败，不炸进程）。
const scheduler = new SchedulerStore(DATA_DIR, {
	executor: async (task) => {
		let result: { ok: boolean; conversationId?: string; error?: string };
		try {
			const svc = service as unknown as {
				chatFromScheduler?: (t: {
					id: string;
					cwd: string;
					prompt: string;
					model?: string;
					thinkingLevel?: string;
				}) => Promise<{ ok: boolean; conversationId?: string; error?: string }>;
				wakeConversation?: (
					id: string,
					text: string,
					opts?: { sessionFile?: string; cwd?: string },
				) => Promise<{
					ok: boolean;
					conversationId?: string;
					sessionFile?: string;
					clientId?: string;
					busy?: boolean;
					error?: string;
				}>;
				wakeViewportInCwd?: (
					cwd: string,
					text: string,
				) => Promise<{
					ok: boolean;
					conversationId?: string;
					sessionFile?: string;
					clientId?: string;
					busy?: boolean;
					error?: string;
				}>;
			};
			if (typeof svc.chatFromScheduler !== "function" && typeof svc.wakeConversation !== "function") {
				result = { ok: false, error: "当前引擎不支持定时任务（仅标准 pi 引擎）" };
			} else {
				const runHeadless = (): Promise<{ ok: boolean; conversationId?: string; error?: string }> =>
					svc.chatFromScheduler!({
						id: task.id,
						cwd: task.cwd,
						prompt: task.prompt,
						model: task.model,
						thinkingLevel: task.thinkingLevel,
					});
				const target = String(task.conversationId ?? "").trim();
				const taskFile = String((task as { sessionFile?: unknown }).sessionFile ?? "").trim();
				const text = `[定时任务 ${task.name}] ${task.prompt}`;
				if (!target && !taskFile) {
					// 面板建的任务：创建时就没绑对话，保持无头语义（不抢占用户视口）。
					result = await runHeadless();
				} else if (typeof svc.wakeConversation === "function") {
					// 原绑定对话还在（含压缩/重启后按会话文件重认）→ steer 唤醒，报告落原对话。
					let w: {
						ok: boolean;
						conversationId?: string;
						sessionFile?: string;
						busy?: boolean;
						error?: string;
					};
					try {
						w = await svc.wakeConversation(target, text, { sessionFile: taskFile, cwd: task.cwd });
					} catch (err) {
						w = { ok: false, error: (err as Error).message };
					}
					if (w.ok) {
						// 会话继承（issue #231）：压缩/重启后同文件对话换了新 id → 任务跟过去，
						// 下次触发直达，不再误判 closed/gone。单次任务随后自删，免一次写盘。
						if (!task.oneShot) {
							try {
								if (w.conversationId && w.conversationId !== target)
									scheduler.rebind(task.id, { conversationId: w.conversationId });
								if (w.sessionFile && w.sessionFile !== taskFile)
									scheduler.rebind(task.id, { sessionFile: w.sessionFile });
							} catch {
								// 重绑失败不影响本次已投递的唤醒
							}
						}
						result = { ok: true, conversationId: w.conversationId };
					} else if (typeof svc.wakeViewportInCwd === "function") {
						// 活跃视口兜底（issue #231）：原句柄断开（切走释放/过户改名/重启），
						// 只要同项目还有用户正看着的对话，报告落那里 —— 不静默吞结果。
						const fallbackText = `[定时任务 ${task.name}｜原对话不在，已转到本窗口继续] ${task.prompt}`;
						let f: {
							ok: boolean;
							conversationId?: string;
							sessionFile?: string;
							busy?: boolean;
							error?: string;
						};
						try {
							f = await svc.wakeViewportInCwd(task.cwd, fallbackText);
						} catch (err) {
							f = { ok: false, error: (err as Error).message };
						}
						if (f.ok) {
							if (!task.oneShot) {
								try {
									scheduler.rebind(task.id, {
										conversationId: f.conversationId ?? "",
										sessionFile: f.sessionFile ?? "",
									});
								} catch {
									// 重绑失败不影响本次已投递的唤醒
								}
							}
							pushNoticeToAll(
								"info",
								`定时任务「${task.name}」原对话不在，已转到同项目的活跃对话继续（原绑定 ${target || "（未知）"}）。报告直接落在当前对话。`,
								`Scheduled task "${task.name}" moved to the project's active conversation (was ${target || "unknown"}). The report lands in the current chat.`,
							);
							result = { ok: true, conversationId: f.conversationId };
						} else {
							// 降级可见性（issue #231）：必须无头时明确广播去向，不静默。
							pushNoticeToAll(
								"warning",
								`定时任务「${task.name}」原对话不在、同项目也无存活对话，已转后台执行（无头）。报告在后台任务面板的调度历史中查看。`,
								`Scheduled task "${task.name}" found no live conversation and runs headless; see its report in the background-tasks panel history.`,
							);
							result = await runHeadless();
						}
					} else {
						result = await runHeadless();
					}
				} else {
					result = await runHeadless();
				}
			}
		} catch (err) {
			result = { ok: false, error: (err as Error).message };
		}
		// 单次任务：触发一次后自动删除（历史随任务一起走，成败已由上面的 notify 播报）。
		if (task.oneShot) {
			try {
				scheduler.remove(task.id);
			} catch {
				// 删除失败不影响已记录的执行结果
			}
		}
		return result;
	},
	onChange: () => pushSchedulerTasks(),
	notify: (level, text, textEn) => pushNoticeToAll(level, text, textEn ?? text),
	// issue #291：任务删除（含单次任务跑完自删）后回收其伪客户端，
	// 否则 scheduler:<taskId> 会话会永久占据其他客户端的 elsewhere 列表。
	onTaskRemoved: (taskId) => {
		const svc = service as unknown as { releaseSchedulerClient?: (id: string) => void };
		try {
			svc.releaseSchedulerClient?.(taskId);
		} catch {
			// 回收失败不影响任务删除
		}
	},
});
scheduler.start();
/** 把调度器任务列表推给所有在线客户端（设置面板展示 + 变更后刷新）。 */
function pushSchedulerTasks(): void {
	try {
		const payload = JSON.stringify({ type: "scheduler_tasks", tasks: scheduler.list() });
		for (const client of wss.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			try {
				client.send(payload);
			} catch {
				/* 死连接：index.ts 自己会清理 */
			}
		}
	} catch {
		/* 序列化失败不影响调度 */
	}
}

/** 广播通知条给全部在线客户端（全局事件，不属于某个 ClientSession —— 如 mcp.json 坏）。 */
function pushNoticeToAll(level: "info" | "warning" | "error", text: string, textEn: string): void {
	const payload = JSON.stringify({ type: "notice", level, text, textEn });
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		try {
			client.send(payload);
		} catch {
			/* 死连接：index.ts 自己会清理 */
		}
	}
}

function mcpServersMessage() {
	return {
		type: "mcp_servers" as const,
		servers: mcpBridge.getServerSnapshots(),
		configPath: join(DATA_DIR, "mcp.json"),
	};
}

function pushMcpServersToAll(): void {
	const payload = JSON.stringify(mcpServersMessage());
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		try {
			client.send(payload);
		} catch {
			/* 死连接由 socket 清理 */
		}
	}
}

// MCP 工具桥：读取 <dataDir>/mcp.json 启动外部 MCP 服务器（stdio），把它们的
// 工具并入与插件工具相同的 customTools 管线；单服务器失败不炸进程。
const mcpBridge = new McpBridge(DATA_DIR, (...a) => console.log("[mcp]", ...a));
// mcp.json 热加载：保存文件即生效，改完不必再重启服务。两半都在这里收口 —— reload 换入
// 新的服务器集合（只重启规格真变了的），applyPluginAgentTools 把新工具推给已有会话。
const mcpHotReload = createMcpHotReload({
	dataDir: DATA_DIR,
	reload: () => mcpBridge.reload(),
	onToolsChanged: () => {
		service.applyPluginAgentTools();
		pushMcpServersToAll();
	},
	onNotice: (level, text, textEn) => pushNoticeToAll(level, text, textEn),
	log: (...a) => console.log(...a),
});
void mcpBridge.load().then(() => {
	if (mcpBridge.getTools().length) service.applyPluginAgentTools();
	// 播种在 load 之后：否则指纹可能记在 load 读到的版本之前，白重载一次。
	mcpHotReload.start();
});
// 插件扩展点：SDK 工具执行事件（bash/读文件等 start+end）转发给已注册的插件。
service.onToolEvent = (ev) => pluginMgr.emitToolEvent(ev);
// 插件扩展点（P1-5）：bash/read 执行前后的拦截（pre 拒/问即拦、post 脱敏补上下文；
// 只覆盖已接管的这两处，DSH 引擎无 customTool 注册面不接）。
service.toolGuard = {
	pre: (req, lang) => pluginMgr.evaluateToolPre(req, lang),
	post: (req, lang) => pluginMgr.evaluateToolPost(req, lang),
};
service.onRunEvent = (ev) => pluginMgr.emitRunEvent(ev);
// 插件扩展点 V3：请求前低信任上下文 + 工具/会话绑定 + 受限历史片段检索。
service.requestContextCollector = (snapshot) => pluginMgr.collectRequestContext(snapshot);
pluginMgr.toolBindingProvider = (toolCallId) =>
	service instanceof AgentService ? service.getToolBindingForPlugins(toolCallId) : null;
/** Collaboration host API for the session-collab plugin: every call is scoped to
 *  the calling runtime's binding (never a model-supplied parent id). */
pluginMgr.collaborationProvider = (() => {
	const ctxOf = (binding: PluginToolBinding | undefined, toolCallId?: string) => {
		const selectedLinks =
			binding?.clientId && service instanceof AgentService
				? service.get(binding.clientId)?.mentionLinks(binding)
				: undefined;
		if (
			!collabService ||
			pluginMgr.disabledIds().includes("session-collab") ||
			!binding?.cwd ||
			!binding.sessionId ||
			!collabService.isParentEnabled(binding.cwd, binding.sessionId)
		)
			return { fail: { ok: false, errorCode: "DISABLED", error: "AI 协作派遣未启用" } as CollabResult };
		if (!binding || !binding.conversationId || !binding.sessionId || !binding.cwd) {
			return { fail: { ok: false, errorCode: "FORBIDDEN", error: "缺少调用者身份" } as CollabResult };
		}
		if (binding.temporary) {
			return { fail: { ok: false, errorCode: "FORBIDDEN", error: "临时会话不能使用协作" } as CollabResult };
		}
		if (binding.subagent || binding.parentConversationId) {
			return { fail: { ok: false, errorCode: "FORBIDDEN", error: "临时子代理不能使用协作" } as CollabResult };
		}
		if (
			binding.collabResuming &&
			(!(service instanceof AgentService) ||
				!binding.clientId ||
				!service.get(binding.clientId)?.validateAutoBinding(binding))
		)
			return { fail: { ok: false, errorCode: "FORBIDDEN", error: "Stale automatic run binding." } as CollabResult };
		const actor: CollabActor = {
			kind: "agent",
			...(binding.collabWaitId ? { autoWaitId: binding.collabWaitId } : {}),
			parentSessionId: binding.sessionId,
			selectedLinks,
			...(binding.clientId ? { clientId: binding.clientId } : {}),
			conversationId: binding.conversationId,
			...(binding.runId ? { runId: binding.runId } : {}),
			...(toolCallId ? { toolCallId } : {}),
		};
		const requestKey = `agent:${binding.sessionId}:${binding.runId ?? "-"}:${toolCallId ?? "-"}`;
		return { collab: collabService, cwd: binding.cwd, actor, requestKey, parentSessionId: binding.sessionId };
	};
	return {
		list: async (binding, _toolCallId, query) => {
			const c = ctxOf(binding);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			const input = { cwd: x.cwd, parentSessionId: x.parentSessionId, actor: x.actor };
			if (query?.workId || query?.works) return x.collab.works(x.cwd, x.parentSessionId, 0, query.workId, x.actor);
			if (query?.linkId !== undefined)
				return x.collab.history({ ...input, linkId: query.linkId, beforeTaskId: query.beforeTaskId });
			if (query?.beforeTaskId !== undefined)
				return { ok: false, errorCode: "INVALID", error: "查询历史需要成员关系 ID" };
			return await x.collab.list(input);
		},
		create: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			return await x.collab.createMember({
				cwd: x.cwd,
				parentSessionId: x.parentSessionId,
				name: args.name,
				instruction: args.instruction,
				title: args.title ?? args.name,
				model: args.model,
				thinkingLevel: args.thinkingLevel,
				followUp: args.followUp,
				workId: args.workId,
				issueOnly: args.issueOnly,
				requestKey: x.requestKey,
				actor: x.actor,
			});
		},
		dispatch: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			if (!args.linkId) return { ok: false, errorCode: "INVALID", error: "请先用 collab_list 取得当前成员的 linkId" };
			return await x.collab.dispatch({
				cwd: x.cwd,
				linkId: args.linkId,
				parentSessionId: x.parentSessionId,
				childSessionId: args.childSessionId,
				instruction: args.instruction,
				...(args.title ? { title: args.title } : {}),
				followUp: args.followUp,
				workId: args.workId,
				issueOnly: args.issueOnly,
				requestKey: x.requestKey,
				actor: x.actor,
			});
		},
		steer: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			return await x.collab.steer({ cwd: x.cwd, taskId: args.taskId, instruction: args.instruction, actor: x.actor });
		},
		status: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			const result = await x.collab.status({ cwd: x.cwd, taskId: args.taskId, actor: x.actor });
			if (result.ok && result.task?.status === "running" && service instanceof AgentService) {
				result.text = service.collabProgress(x.cwd, result.task.targetSessionId, result.task.taskId);
			}
			return result;
		},
		result: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			return await x.collab.result({ cwd: x.cwd, taskId: args.taskId, actor: x.actor });
		},
		awaitTasks: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			if (binding?.collabResuming)
				return { ok: false, errorCode: "FORBIDDEN", error: "Automatic resume cannot register another wait." };
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			const result = await x.collab.registerAwait({
				cwd: x.cwd,
				parentSessionId: x.parentSessionId,
				...args,
				actor: x.actor,
			});
			if (result.ok && service instanceof AgentService) service.requestAwaitResume(x.cwd, x.parentSessionId);
			return result.waitId && result.waitStatus
				? { ok: result.ok, waitId: result.waitId, status: result.waitStatus, workId: result.workId }
				: result;
		},
		wait: async (binding, toolCallId, args, signal) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			if (x.actor.kind === "agent" && (x.actor.selectedLinks || x.actor.autoWaitId))
				return { ok: false, errorCode: "FORBIDDEN", error: "@ 不等待后台任务 / No blocking waits for mentions" };
			const mark = (waiting: boolean): void => {
				if (args.timeoutMs === 0) return;
				if (service instanceof AgentService) {
					service.setCollabWaitingForPlugins(binding?.conversationId, binding?.clientId, waiting);
				}
			};
			mark(true);
			try {
				return await x.collab.wait({
					cwd: x.cwd,
					taskIds: args.taskIds,
					...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
					...(signal ? { signal } : {}),
					actor: x.actor,
				});
			} finally {
				mark(false);
			}
		},
		stop: async (binding, toolCallId, args) => {
			const c = ctxOf(binding, toolCallId);
			if ("fail" in c && c.fail) return c.fail;
			const x = c as Exclude<typeof c, { fail: CollabResult }>;
			return await x.collab.stop({ cwd: x.cwd, taskId: args.taskId, actor: x.actor });
		},
	};
})();
pluginMgr.conversationBindingProvider = (conversationId, clientId) =>
	service instanceof AgentService ? service.getConversationBindingForPlugins(conversationId, clientId) : null;
pluginMgr.messageSearcher = async (query, opts) => {
	if (!(service instanceof AgentService)) return [];
	const bind = service.getConversationBindingForPlugins(opts?.requesterConversationId);
	if (!bind || bind.temporary || bind.subagent) return [];
	return service.searchMessagesForPlugins(query, { ...opts, cwd: bind.cwd });
};
// 插件扩展点：对话切换通知（轨迹视图切会话后即重拉；dsh 引擎暂无）。
service.onConversationChanged = () => pluginMgr.emitConversationChanged();
// 插件扩展点：当前打开对话的快照（轨迹视图直接显示打开对话的时间线；
// dsh 引擎无此方法时回退 null，插件显示空态）。
pluginMgr.conversationProvider = () => service.readConversationForPlugins?.() ?? null;
pluginMgr.conversationMessageProvider = (conversationId, messageId, clientId) =>
	service instanceof AgentService
		? service.getConversationMessageForPlugins(conversationId, messageId, clientId)
		: null;
// 插件扩展点：无头调用 agent（微信通道等经 host.chat 投递外部消息，无浏览器也能跑）。
pluginMgr.chatProvider = (pluginId, req) =>
	service.chatFromPlugin?.(pluginId, req) ?? Promise.reject(new Error("当前引擎不支持无头调用（仅标准 pi 引擎）"));
// 插件扩展点：插件注册的 AI 工具（registerAgentTool）+ MCP 桥工具 → 会话创建时
// 带上 + 变化时动态注入/移除已有会话。
service.pluginToolsProvider = () => [...pluginMgr.getAgentTools(), ...mcpBridge.getTools()];
pluginMgr.onAgentToolsChanged = () => {
	service.applyPluginAgentTools();
	void pluginMgr.pushToAll().catch(() => {});
};
// 「界面插件」停用开关：以前只在前端隐藏，插件在服务端照跑（工具照样能用）。
// 现在写进全局停用表并让插件真正反激活/重新激活——数据都在磁盘上，开关不碰它。
service.pluginsDisabledReader = () => pluginMgr.disabledIds();
service.pluginsDisabledWriter = (ids) => {
	const collabWasDisabled = pluginMgr.disabledIds().includes("session-collab");
	pluginMgr.setDisabled(ids);
	if (!collabWasDisabled && ids.includes("session-collab")) void collabService?.awaitService.cancelAllWaiting();
	void pluginMgr
		.reload(() => service.getLang?.() ?? "en")
		.then(() => {
			service.applyPluginAgentTools?.();
			return pluginMgr.pushToAll();
		})
		.catch((err) => console.error("[plugin] 应用停用名单失败：", err));
};
// 插件扩展点：插件斜杠命令（registerCommand）→ 命令选择器目录 + prompt 拦截执行。
pluginMgr.onCommandsChanged = () => service.applyPluginCommandCatalog();
service.pluginCommandsProvider = () => pluginMgr.listCommands();
// 插件扩展点：插件常驻后台任务（registerBackgroundTask）→ 并入「后台任务」面板。
pluginMgr.onBgTasksChanged = () => service.refreshBackgroundServers();
service.pluginBgTasksProvider = () => pluginMgr.bgTasks();
service.pluginStopBgTask = (taskId) => pluginMgr.stopPluginBgTask(taskId);
// 定时任务 Agent 工具的数据源（schedule_task/list/cancel）：标准 pi 引擎的
// AgentService 才有 schedulerStore 字段，DSH service 没有 —— 有才设。
if ("schedulerStore" in service) {
	(service as unknown as { schedulerStore: typeof scheduler }).schedulerStore = scheduler;
}
// ---------------------------------------------------------------------------
// 插件扩展点 v2（并行任务在 server/plugins.ts 加 host.conversations/prompt/
// steer/abortRun/chatWait/fs.watch/scm/bash/schedule/models/onStats/onStreaming/
// net.fetch/events + conversationLister/conversationSearcher/conversationWriter/
// runSteerer/runAborter/modelLister + emitStats/emitStreaming 注入点，web/ 侧加
// plugin-host v8 与新 slot/kind/messageWidget）。本文件只做接线，不实现宿主方法
// 本身：下面全是注入函数（读 service 现有逻辑组装数据），PluginManager 那边
// 存在即用、不存在即跳过。约束：全部用 (pm as any).xxx 赋值 + typeof 防御，绝不
// 假设 PluginManager 已有这些字段（并行任务可能还没合入）；每个注入内部再
// try/catch，DSH 引擎（无 pluginClient/各 ForPlugins 方法）回退空列表或
// {ok:false}，绝不抛错炸进程。
// ---------------------------------------------------------------------------
{
	// SAFETY: This compatibility bridge only assigns optional plugin hooks; consumers test their presence.
	const pm = pluginMgr as unknown as Record<string, unknown>;
	/** 注入函数间复用的对话条目形状（与 agent-service 的 *ForPlugins 方法对齐）。 */
	type PluginConvListItem = { id: string; title: string; cwd: string; kind: string; isStreaming: boolean };
	type PluginListerClient = {
		listRunningForPlugins?: () => PluginConvListItem[];
		listHistoryForPlugins?: (limit?: number) => Promise<PluginConvListItem[]>;
	};
	type PluginSearchClient = {
		searchForPlugins?: (q: string, n?: number) => Promise<{ id: string; title: string }[]>;
	};
	type PluginWriteClient = {
		writeForPlugins?: (cid: string, t: string) => Promise<{ ok: boolean; error?: string }>;
	};
	type PluginModelsClient = {
		listModelsForPlugins?: () => Promise<{ id: string; provider: string; vision: boolean }[]>;
	};
	type PluginAbortClient = {
		abortForPlugins?: (cid: string) => Promise<{ ok: boolean; error?: string }>;
	};
	type PluginSteerClient = {
		steerForPlugins?: (cid: string, t: string) => Promise<{ ok: boolean; error?: string }>;
	};
	/** 挑一个客户端会话：标准 pi 引擎走 service.pluginClient()，DSH/未知引擎无此方法即 undefined。 */
	const pickClient = (): ReturnType<AgentService["pluginClient"]> => {
		try {
			return service instanceof AgentService ? service.pluginClient() : undefined;
		} catch {
			return undefined;
		}
	};
	// conversationLister：本客户端运行中对话 + 当前项目历史会话摘要，只读组装
	// {id,title,cwd,kind,isStreaming}。无客户端/方法缺失回空数组（插件显示空态）。
	(pm as any).conversationLister = async () => {
		try {
			const cs = pickClient() as PluginListerClient | undefined;
			if (!cs) return [];
			const running = typeof cs.listRunningForPlugins === "function" ? cs.listRunningForPlugins() : [];
			const history = typeof cs.listHistoryForPlugins === "function" ? await cs.listHistoryForPlugins(50) : [];
			return [...running, ...history];
		} catch {
			return [];
		}
	};
	// conversationSearcher：复用 search_sessions 逻辑，返回前 N 个 {id,title}。
	(pm as any).conversationSearcher = async (query: string, limit?: number) => {
		try {
			const cs = pickClient() as PluginSearchClient | undefined;
			if (!cs || typeof cs.searchForPlugins !== "function") return [];
			return await cs.searchForPlugins(query, limit ?? 20);
		} catch {
			return [];
		}
	};
	// conversationWriter：向指定对话投递 prompt（复用 prompt 路径）；找不到对话回 {ok:false,error}。
	(pm as any).conversationWriter = async (id: string, text: string) => {
		try {
			const cs = pickClient() as PluginWriteClient | undefined;
			if (!cs || typeof cs.writeForPlugins !== "function")
				return { ok: false, error: "当前引擎不支持对话投递（仅标准 pi 引擎）" };
			return await cs.writeForPlugins(id, text);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
	// modelLister：复用现有模型列表，映射 {id,provider,vision}。
	(pm as any).modelLister = async () => {
		try {
			const cs = pickClient() as PluginModelsClient | undefined;
			if (!cs || typeof cs.listModelsForPlugins !== "function") return [];
			return await cs.listModelsForPlugins();
		} catch {
			return [];
		}
	};
	// runSteerer：复用 ClientSession.steerForPlugins（sendUserMessage + deliverAs:'steer'，
	// 跨客户端查找由方法内部兜底）；DSH/未知引擎无此方法即 not supported。
	(pm as any).runSteerer = async (id: string, text: string) => {
		try {
			const cs = pickClient() as PluginSteerClient | undefined;
			if (!cs || typeof cs.steerForPlugins !== "function") return { ok: false, error: "not supported" };
			return await cs.steerForPlugins(id, text);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
	// runAborter：有现成 abort 路径（interruptRun，卡住/空转强制重置语义继承）。
	(pm as any).runAborter = async (id: string) => {
		try {
			const cs = pickClient() as PluginAbortClient | undefined;
			if (!cs || typeof cs.abortForPlugins !== "function") return { ok: false, error: "not supported" };
			return await cs.abortForPlugins(id);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
	// llmProvider：插件直调模型（孤立无工具的一次性补全，不建对话）。
	// 标准 pi 引擎走 service.completeForPlugins；DSH/未知引擎回 {ok:false}，绝不抛错。
	(pm as any).llmProvider = async (pluginId: string, req: unknown) => {
		try {
			// SAFETY: Only invoked after the optional method is checked; request fields are narrowed below.
			const svc = service as unknown as {
				completeForPlugins?: (
					pluginId: string,
					req: { prompt?: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number },
				) => Promise<{ ok: boolean; text?: string; model?: string; error?: string }>;
			};
			if (typeof svc.completeForPlugins !== "function")
				return { ok: false, error: "当前引擎不支持 LLM 直调（仅标准 pi 引擎）" };
			return await svc.completeForPlugins(pluginId, (req ?? {}) as { prompt?: string });
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	};
}
// 插件宿主工作区实时跟随当前项目：任意客户端 set_cwd 成功后同步给
// PluginManager，编辑器等工作区跟随型插件随即切根（详见 plugins.ts notifyCwd）。
service.onClientCwdChanged = (cwd, roots) => {
	pluginMgr.notifyCwd(cwd);
	// 工作区根（宿主侧多根，issue #146）：插件宿主的「工作区内」判定要跟着变。
	pluginMgr.notifyWorkspaceRoots(roots);
};

// ---------------------------------------------------------------------------

function scheduleQuit(): boolean {
	const isLaunchd = process.platform === "darwin" && process.ppid === 1;
	const isSystemd = process.platform === "linux" && !!process.env.INVOCATION_ID;
	const inDocker = existsSync("/.dockerenv");
	if (isLaunchd || isSystemd || inDocker) {
		setTimeout(() => {
			console.log("ccui:quit — shutting down (supervisor will restart)…");
			if (isSystemd) process.exit(3);
			void shutdown();
		}, 300);
		return true;
	}
	setTimeout(() => {
		console.log("ccui:quit — shutting down (restart to reload)…");
		void shutdown();
	}, 300);
	return true;
}
service.onQuit = scheduleQuit;

/** 背压相对倍数：socket 未发送积压超过「最近一份 snapshot 大小 × 此倍数」时丢弃
 *  （issue #11 及其评论区的自适应建议）。固定 1MB 阈值在长会话下单份 snapshot 可达
 *  ~10MB——连半份都没发完就丢，前端频繁跳帧；短会话又太迟钝。相对阈值语义稳定在
 *  「缓冲堆了约 N 份快照」，不随会话长短漂移。 */
const SNAPSHOT_BACKPRESSURE_FACTOR = 3;
/** 背压绝对下限：低于此积压永不丢快照（小会话的相对阈值只有几 KB，会被
 *  正常的消息突发误伤，见 send() 内注释）。 */
const SNAPSHOT_BACKPRESSURE_MIN_BYTES = 262_144;
/** 背压丢弃后的延迟重发间隔。 */
const SNAPSHOT_RETRY_MS = 250;
/** Reliable navigation-ack snapshots wait for queued image/other bytes to drain
 * below this low-water mark instead of being dropped with ordinary snapshots. */
const SNAPSHOT_ACK_DRAIN_BYTES = 256 * 1024;
const SNAPSHOT_ACK_RETRY_MS = 8;
/** issue #295：attach（会话初始化）超过此时长未完成，先给浏览器一句可见提示，
 *  避免界面永久停在「正在连接」而用户不知发生了什么。attach 本体继续等（不取消），
 *  完成后照常走快照流程。 */
const ATTACH_SLOW_NOTICE_MS = 8_000;

/**
 * Multi-tab serialization sharing: emit() hands the SAME message object to
 * every socket of a client, but each send() used to JSON.stringify it
 * separately — N open tabs serialized the same multi-MB snapshot N times per
 * push. Keyed by object identity (WeakMap): a new snapshot is a new object,
 * so the cache self-invalidates and never grows.
 */
const serializedCache = new WeakMap<ServerMessage, Map<string, string>>();
/** Scope prevents a cached legacy string from being reused for a reference-capable
 * connection (or vice versa) even when the message object is shared by emit(). */
function serializeShared(msg: ServerMessage, scope = "legacy"): string {
	let byScope = serializedCache.get(msg);
	if (!byScope) {
		byScope = new Map();
		serializedCache.set(msg, byScope);
	}
	let s = byScope.get(scope);
	if (s === undefined) {
		s = JSON.stringify(msg);
		byScope.set(scope, s);
	}
	return s;
}

const imageRefRegistry = new ImageRefRegistry();

wss.on("connection", (ws) => {
	// Count attached sockets (the control socket reports REAL sockets, not
	// cached client-session objects).
	service.noteSocketOpen();
	let clientId: string | null = null;
	let closed = false;
	/** 最近一份全量 snapshot 的估算字节数（UTF-16 ×2），供背压相对阈值用（issue #11）。 */
	let lastSnapshotBytes = 0;
	/** Commands received while the session is still being created — replayed after attach. */
	let pending: ClientMessage[] = [];
	/** 背压丢快照后的延迟重发定时器（去重：一次只排一个）。 */
	let snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;
	/** Latest navigation-ack snapshot waiting for socket drain (replaced by newer ack). */
	let pendingAckDelivery: { msg: ServerMessage; scope: string } | null = null;
	let pendingAckTimer: ReturnType<typeof setTimeout> | null = null;
	let deferredAckRefresh = false;
	const imageConn = imageRefRegistry.createConnection();

	// 协议层错误（非法帧/未 masked 帧等）：不注册 handler 会作为 uncaught
	// exception 打崩整个进程（issue #11 附带发现）。记日志并按坏连接关闭。
	ws.on("error", (err) => {
		console.error(`[ws] socket error${clientId ? ` (${clientId})` : ""}:`, err.message);
		try {
			ws.close();
		} catch {
			/* already closing */
		}
	});

	const drainPendingAck = (): void => {
		pendingAckTimer = null;
		if (closed || ws.readyState !== WebSocket.OPEN || !pendingAckDelivery) return;
		if (ws.bufferedAmount > SNAPSHOT_ACK_DRAIN_BYTES) {
			schedulePendingAck();
			return;
		}
		const item = pendingAckDelivery;
		pendingAckDelivery = null;
		const wire = serializeShared(item.msg, item.scope);
		if (item.msg.type === "snapshot") lastSnapshotBytes = wire.length * 2;
		ws.send(wire);
		if (deferredAckRefresh) {
			deferredAckRefresh = false;
			// A dropped ordinary snapshot occurred while waiting for the ack drain;
			// send a fresh authoritative full state AFTER the matching ack.
			service.get(clientId ?? "")?.flushSnapshot(true);
		}
	};
	const schedulePendingAck = (): void => {
		if (pendingAckTimer || closed) return;
		pendingAckTimer = setTimeout(drainPendingAck, SNAPSHOT_ACK_RETRY_MS);
	};
	const deliverWire = (msg: ServerMessage, scope: string, onSent?: (ok: boolean) => void): void => {
		if (closed || ws.readyState !== WebSocket.OPEN) {
			onSent?.(false);
			return;
		}
		// Image frames bypass snapshot backpressure and use ws's send callback so
		// the image transfer can throttle on actual buffer drain.
		if (msg.type === "image_data" || msg.type === "image_error") {
			const wire = serializeShared(msg, scope);
			if (onSent) ws.send(wire, (err) => onSent(!err));
			else ws.send(wire);
			return;
		}
		const isAckSnapshot = msg.type === "snapshot" && !!msg.switchAck;
		if (isAckSnapshot) {
			// Latest navigation ack is never dropped. If the socket is congested,
			// hold/replace the authoritative full snapshot and deliver after drain.
			if (ws.bufferedAmount > SNAPSHOT_ACK_DRAIN_BYTES) {
				pendingAckDelivery = { msg, scope };
				schedulePendingAck();
				return;
			}
			// Not congested: supersede any older pending ack and send immediately.
			pendingAckDelivery = null;
			if (pendingAckTimer) {
				clearTimeout(pendingAckTimer);
				pendingAckTimer = null;
			}
			const wire = serializeShared(msg, scope);
			if (msg.type === "snapshot") lastSnapshotBytes = wire.length * 2;
			ws.send(wire);
			return;
		}
		if (pendingAckDelivery) {
			if (msg.type === "snapshot" || msg.type === "snapshot_delta") {
				// Only disposable ordinary snapshots are merged/dropped while the
				// authoritative ack snapshot waits for buffer drain.
				deferredAckRefresh = true;
				return;
			}
		}
		// 发送背压（issue #11）：socket 消费不过来时（前端慢/网络差），堆里会堆积
		// 每份可达 ~10MB 的全量 snapshot 字符串，低内存主机直接 OOM。snapshot 是全量
		// 幂等的且稍后必有更新的一份，可以安全丢弃——在序列化之前丢，连
		// stringify 的分配都省掉。ready/notice/error/tool_delta 等消息必须送达。
		// 阈值相对化（评论区建议）：用「最近一份 snapshot 的字节数 × 倍数」做基准，
		// 首份无基准不丢（首次必达）。wire.length 是 UTF-16 字符数，×2 估算字节。
		// 下限保护（小会话误伤修复）：小会话一份 snapshot 才 ~1KB，相对阈值只有几
		// KB——前面一批 settings_state/slash_commands 的正常突发就能把 bufferedAmount
		// 抬过阈值，把紧随其后的 snapshot_delta 静默丢掉；而丢弃后若无后续事件就
		// 再也没有快照，客户端永远停在旧状态（前端靠 rev 缺口 get_state 自愈，
		// 协议测试则直接卡死）。绝对下限保证小会话永不触发背压。
		if (
			(msg.type === "snapshot" || msg.type === "snapshot_delta") &&
			lastSnapshotBytes > 0 &&
			ws.bufferedAmount > Math.max(SNAPSHOT_BACKPRESSURE_MIN_BYTES, SNAPSHOT_BACKPRESSURE_FACTOR * lastSnapshotBytes)
		) {
			// 真正的慢客户端：丢弃是安全的，但不能「丢完就没了」——安排一次延迟
			// 重发，等缓冲排空后快照最终必达（否则若此后再无事件，客户端将永久
			// 停留在旧快照）。重发仍走 flushSnapshot：缓冲未排空则再次顺延。
			if (!snapshotRetryTimer) {
				snapshotRetryTimer = setTimeout(() => {
					snapshotRetryTimer = null;
					service.get(clientId ?? "")?.flushSnapshot();
				}, SNAPSHOT_RETRY_MS);
			}
			return;
		}
		const wire = serializeShared(msg, scope);
		if (msg.type === "snapshot") lastSnapshotBytes = wire.length * 2;
		ws.send(wire);
		onSent?.(true);
	};
	const send = (msg: ServerMessage): void => {
		const projected = imageConn.capable ? imageRefRegistry.projectMessage(msg, imageConn) : msg;
		deliverWire(projected, imageConn.capable ? `img:${imageConn.id}` : "legacy");
	};
	imageConn.send = (msg, onSent) => deliverWire(msg, `raw:${imageConn.id}`, onSent);
	imageConn.bufferedAmount = () => ws.bufferedAmount;

	// Plugins broadcast to every open socket; unregister on close below.
	// Plugins broadcast to every open socket; unregister on close below. The
	// cid getter lets plugins target THIS socket via host.sendTo(clientId).
	const removePluginSender = pluginMgr.addSender(send, () => clientId);

	const dispatch = (msg: ClientMessage): void => {
		if (!clientId) {
			pending.push(msg);
			return;
		}
		const cs = service.get(clientId);
		if (!cs) {
			// Session not ready yet (hello processing) — hold the command.
			pending.push(msg);
			return;
		}
		// Tabs this instance does not offer stay closed. The refusal lives here, on the
		// server, because hiding them in the client would still leave the message
		// reachable to anything that can open the socket. See tabs.ts.
		const refusal = tabsRefusal(msg.type, TABS);
		if (refusal) {
			send({ type: "notice", level: "error", text: refusal });
			return;
		}
		// Navigation starts cancel pending image transfers immediately. Other
		// mutations (edit/fork/rollback/new chat/cwd) rely on snapshot projection:
		// a failed fork/edit must NOT revoke the current conversation's refs, while
		// a successful conversation/block change revokes/prunes them on projection.
		if (msg.type === "switch_session" || msg.type === "switch_conversation") {
			imageRefRegistry.revokeConnection(imageConn);
		}
		switch (msg.type) {
			case "prompt":
				void cs.prompt(msg.text, msg.attachments, msg.queue);
				break;
			case "queue_remove":
				cs.removeQueued(msg.kind, msg.text, msg.index);
				break;
			case "draft_update":
				cs.saveDraft?.(msg.sessionId, msg.text, msg.ts);
				break;
			case "abort":
				void cs.abort();
				break;
			case "abort_bash":
				void cs.abortBash();
				break;
			case "retry_last":
				void cs.retryLast();
				break;
			case "kill_background_server":
				void cs.killBackgroundServer(msg.port, msg.taskId);
				break;
			case "kill_background_servers":
				void cs.killAllBackgroundServers();
				break;
			case "list_bg_servers":
				void cs.listBgServers();
				break;
			case "new_chat":
				void cs.newChat(msg.preset, msg.ephemeral);
				break;
			case "new_task":
				if (cs.promptNewTask) void cs.promptNewTask(msg.cwd, msg.text, msg.attachments);
				else
					send({
						type: "notice",
						level: "error",
						text: "当前引擎不支持新建任务",
						textEn: "New tasks are not supported by this engine",
					});
				break;
			case "edit_message":
				void cs.editMessage(msg.messageId, msg.text, msg.attachments, {
					conversationId: msg.conversationId,
					sessionFile: msg.sessionFile,
					sessionId: msg.sessionId,
				});
				break;
			case "fork_session":
				void cs.forkSession?.(msg.messageId, msg.position, msg.conversationId);
				break;
			case "rollback_session":
				void cs.rollbackSession?.(msg.messageId, msg.conversationId, msg.restoreWorkspace);
				break;
			case "cycle_model":
				void cs.cycleModel();
				break;
			case "cycle_thinking":
				cs.cycleThinking();
				break;
			case "get_state":
				// Always a FULL snapshot: the client is (re)connecting or detected
				// a rev/seq gap — it needs an authoritative state to rebuild from.
				cs.flushSnapshot(true);
				break;
			case "get_commands":
				void cs.pushSlashCommands();
				break;
			case "get_tool_info":
				// 工具卡右键菜单的「显示工具详细信息」：按需取一次工具定义（不进快照）。
				// 引擎没实现（或旧版服务端）时回一条 unsupported，前端据此显示「不支持」
				// 而不是永远转圈。
				if (typeof cs.getToolInfo === "function") {
					void cs.getToolInfo(msg.name);
				} else {
					send({ type: "tool_info", name: msg.name, found: false, unsupported: true });
				}
				break;
			case "get_image":
				imageRefRegistry.requestImage(imageConn, msg.requestId, msg.imageRef, msg.priority);
				break;
			case "list_sessions":
				void cs.refreshSessions();
				void cs.refreshPinnedSessions();
				break;
			case "list_project_sessions":
				if (cs.refreshProjectSessions) void cs.refreshProjectSessions(msg.path);
				else if (msg.path === cs.cwd) void cs.refreshSessions();
				break;
			case "list_projects":
				void cs.pushProjects();
				break;
			case "list_mcp_servers":
				send(mcpServersMessage());
				break;
			case "remove_project":
				void cs.removeProject(msg.path);
				break;
			case "reorder_projects":
				void cs.reorderProjects(msg.paths);
				break;
			case "delete_session":
				void cs.deleteSession(msg.path);
				break;
			case "delete_sessions":
				void cs.deleteSessions?.(msg.paths);
				break;
			case "archive_session":
				if (cs.archiveSession) void cs.archiveSession(msg.path, msg.archived);
				break;
			case "pin_session":
				if (cs.pinSession) void cs.pinSession(msg.path, msg.pinned);
				break;
			case "list_archived_sessions":
				if (cs.refreshArchivedSessions) void cs.refreshArchivedSessions();
				break;
			case "rename_session":
				void cs.renameSession(msg.path, msg.name);
				break;
			case "rename_conversation":
				void cs.renameConversation(msg.id, msg.name);
				break;
			case "dismiss_conversation":
				void cs.dismissConversation(msg.id, msg.withFinishedSubagents, msg.force);
				break;
			case "persist_conversation":
				if (typeof cs.persistConversation === "function") {
					void cs.persistConversation(msg.id);
				}
				break;
			case "dismiss_finished_subagents":
				void cs.dismissFinishedSubagents(msg.parentId);
				break;
			case "subagent_handoff":
				void cs.handoffSubagent?.(msg.fromRunId, msg.toRunId, msg.payload);
				break;
			case "switch_session": {
				const navOpts =
					msg.traceId || msg.requestId !== undefined ? { traceId: msg.traceId, requestId: msg.requestId } : undefined;
				if (!msg.path && msg.sessionId && typeof cs.switchPendingMemberSession === "function") {
					void cs.switchPendingMemberSession(msg.sessionId, navOpts);
				} else {
					void cs.switchSession(msg.path, navOpts);
				}
				break;
			}
			case "switch_conversation":
				void cs.switchConversation(
					msg.id,
					msg.traceId || msg.requestId !== undefined ? { traceId: msg.traceId, requestId: msg.requestId } : undefined,
				);
				break;
			case "take_over_conversation":
				if (typeof service.takeOverConversation === "function") {
					void service.takeOverConversation(clientId, msg.owner, msg.id);
				} else {
					send({
						type: "notice",
						level: "error",
						text: "当前引擎不支持过户（take over），请用 pi 引擎",
						textEn: "Takeover is not supported by the current engine; use the pi engine.",
					});
				}
				break;
			case "peek_elsewhere_question":
				if (typeof service.peekElsewhereQuestion === "function") {
					void service.peekElsewhereQuestion(clientId, msg.owner, msg.id);
				} else {
					send({
						type: "notice",
						level: "error",
						text: "当前引擎不支持跨页作答，请用 pi 引擎",
						textEn: "Cross-page answering is not supported by the current engine; use the pi engine.",
					});
				}
				break;
			case "list_files":
				void cs.listFiles(msg.path);
				break;
			case "search_files":
				void cs.searchFiles(msg.query, msg.reqId);
				break;
			case "search_sessions":
				void cs.searchSessions(msg.query, msg.reqId);
				break;
			case "scm_status":
				void cs.scmQuery("status", msg.reqId);
				break;
			case "scm_history":
				void cs.scmQuery("history", msg.reqId);
				break;
			case "scm_filediff":
				void cs.scmQuery("filediff", msg.reqId, { path: msg.path });
				break;
			case "scm_commit":
				void cs.scmQuery("commit", msg.reqId, { hash: msg.hash });
				break;
			case "scm_commitmsg":
				if (typeof cs.scmGenCommitMessage === "function") {
					void cs.scmGenCommitMessage(msg.reqId);
				} else {
					// DSH 等引擎没有 pi 的 ModelRuntime——照样应答一次（ok:false），
					// 前端按钮不能因引擎差异卡在转圈。
					send({
						type: "scm_data",
						reqId: msg.reqId,
						kind: "commitmsg",
						ok: false,
						error: "当前引擎不支持 AI 生成提交信息（请用 pi 引擎）/ AI commit messages need the pi engine",
					});
				}
				break;
			case "read_file":
				void cs.readFile(msg.path);
				break;
			case "write_file":
				void cs.writeFile(msg.path, msg.text);
				break;
			case "upload_file":
				void cs.uploadFile(msg.dirPath, msg.name, msg.data);
				break;
			case "file_create":
				void cs.createEntry(msg.dir, msg.name, msg.kind);
				break;
			case "file_rename":
				void cs.renameEntry(msg.path, msg.newName);
				break;
			case "file_delete":
				void cs.deleteEntry(msg.path);
				break;
			case "file_copy":
				void cs.copyEntry(msg.src, msg.destDir, msg.move);
				break;
			case "file_reveal":
				void cs.revealEntry(msg.path);
				break;
			case "file_open_default":
				void cs.openDefaultEntry(msg.path);
				break;
			case "list_models":
				void cs.listModels();
				break;
			case "set_model":
				void cs.setModel(msg.modelId);
				break;
			case "set_default_model":
				void cs.setDefaultModel?.(msg.modelId);
				break;
			case "clear_default_model":
				cs.clearDefaultModel?.();
				break;
			case "set_thinking":
				cs.setThinking(msg.level);
				break;
			case "set_cwd":
				void cs.setCwd(msg.path);
				break;
			case "set_workspace_roots":
				// 宿主侧多根（issue #146）：只改「哪些路径算工作区内」与右栏文件树的根，
				// 不动 cwd（AI 仍只在主 cwd 里干活）。
				void cs.setWorkspaceRoots(msg.roots);
				break;
			case "set_locale":
				// UI language report — per-client persist + lang-aware prompt
				// refresh (streaming-safe). Engine-agnostic via DispatchSession.
				void service.setLocale(clientId, msg.locale);
				break;
			case "complete_path":
				void cs.completePath(msg.path);
				break;
			case "make_dir":
				void cs.makeDir(msg.path, msg.setAsCwd === true);
				break;
			case "dialog_response":
				cs.resolveDialog(msg.id, msg.value);
				break;
			case "install_pi_agent":
				void cs.installPiAgent();
				break;
			case "set_provider_api_key":
				void cs.setProviderApiKey(msg.provider, msg.apiKey);
				break;
			case "clear_provider_api_key":
				void cs.clearProviderApiKey(msg.provider);
				break;
			case "provider_oauth_start":
				cs.startProviderOAuth(msg.provider);
				break;
			case "provider_oauth_reply":
				cs.replyProviderOAuth(msg.flowId, msg.promptId, msg.value);
				break;
			case "provider_oauth_cancel":
				cs.cancelProviderOAuth(msg.flowId);
				break;
			case "list_provider_oauth_flows":
				cs.listProviderOAuthFlows();
				break;
			case "provider_oauth_logout":
				void cs.logoutProviderOAuth(msg.provider);
				break;
			case "list_models_config":
				void cs.listModelsConfig();
				break;
			case "reload_models_config":
				void cs.reloadModelsConfig();
				break;
			case "save_model_config":
				void cs.saveModelConfig(msg.providerId, msg.config);
				break;
			case "delete_model_config":
				void cs.deleteModelConfig(msg.providerId);
				break;
			case "list_providers":
				void cs.listProviders();
				break;
			case "fetch_models":
				void cs.fetchModelsList(msg.reqId, msg.baseUrl, msg.apiKey, msg.authHeader, msg.api);
				break;
			case "test_model_connection":
				void cs.testModelConnection?.(msg.reqId, msg.baseUrl, msg.apiKey, msg.authHeader, msg.api);
				break;
			case "refresh_provider_models":
				void cs.refreshProviderModels(msg.providerId, msg.reqId);
				break;
			case "refresh_builtin_models":
				void cs.refreshBuiltinModels(msg.reqId);
				break;
			case "append_builtin_model":
				void cs.appendBuiltinModel(msg.providerId, msg.model, msg.reqId);
				break;
			case "clone_provider":
				void cs.cloneProvider(msg.provider, msg.reqId);
				break;
			case "list_provider_keys":
				cs.listProviderKeys();
				break;
			case "add_provider_key":
				void cs.addProviderKey(msg.provider, msg.apiKey, msg.name);
				break;
			case "activate_provider_key":
				void cs.activateProviderKey(msg.provider, msg.keyName);
				break;
			case "remove_provider_key":
				void cs.removeProviderKey(msg.provider, msg.keyName);
				break;
			case "terminal_create": {
				const tm = cs.getTerminalManager(msg.conversationId);
				if (tm) {
					// agentBash 透传：前端重建已退出的 AI 终端时保留其身份（issue #147）；
					// 字段缺省（旧前端）时 create() 再从 history 继承。
					const createOpts =
						msg.locale !== undefined || msg.agentBash !== undefined
							? { locale: msg.locale, agentBash: msg.agentBash }
							: undefined;
					tm.create(
						msg.terminalId,
						msg.cwd,
						msg.cols,
						msg.rows,
						cs.getTerminalCwd(msg.conversationId),
						msg.title,
						createOpts,
					);
				}
				break;
			}
			case "terminal_input":
				cs.getTerminalManager(msg.conversationId)?.input(msg.terminalId, msg.data);
				break;
			case "terminal_resize":
				cs.getTerminalManager(msg.conversationId)?.resize(msg.terminalId, msg.cols, msg.rows);
				break;
			case "terminal_kill":
				cs.getTerminalManager(msg.conversationId)?.kill(msg.terminalId);
				break;
			case "rename_terminal":
				cs.getTerminalManager(msg.conversationId)?.rename(msg.terminalId, msg.title);
				break;
			case "run_command":
				cs.getTerminalManager(msg.conversationId)?.runCommand(
					msg.terminalId,
					msg.command,
					msg.cols,
					msg.rows,
					cs.getTerminalCwd(msg.conversationId),
				);
				break;
			case "list_commands":
				void cs.listCommands();
				break;
			case "save_commands":
				void cs.saveCommands(msg.commands);
				break;
			case "set_goal":
				void cs.setGoal(msg.goal, {
					reviewModel: msg.reviewModel,
					maxRounds: msg.maxRounds,
					locked: msg.locked,
				});
				break;
			case "clear_goal":
				void cs.clearGoal();
				break;
			case "start_goal_wizard":
				void cs.startGoalWizard(msg.text, {
					wizardModel: msg.wizardModel,
					maxRounds: msg.maxRounds,
					locked: msg.locked,
				});
				break;
			case "set_goal_prefs":
				void cs.setGoalPrefs({
					reviewModel: msg.reviewModel,
					maxRounds: msg.maxRounds,
					locked: msg.locked,
				});
				break;
			case "get_settings":
				cs.pushSettings();
				break;
			case "check_lsp_availability": {
				// 工具设置页按需异步检查：cwd 固定取请求连接当前授权目录，不接收客户端传入的路径/命令。
				// 仅向请求连接回送状态（不含可执行文件路径、PATH 或异常信息），期间不广播设置/刷新快照。
				const reqId = typeof msg.reqId === "number" && Number.isFinite(msg.reqId) ? msg.reqId : 0;
				const cwd = typeof cs.cwd === "string" ? cs.cwd : "";
				void checkLspAvailability(cwd).then((status) => {
					if (closed) return;
					send({ type: "lsp_availability", reqId, cwd, status });
				});
				break;
			}
			case "set_settings":
				// SAFETY: Both dispatch engines validate the explicitly enumerated settings fields below.
				void (cs as unknown as { setSettings: (p: Record<string, unknown>) => Promise<void> }).setSettings({
					promptMode: msg.promptMode,
					customSystemPrompt: msg.customSystemPrompt,
					promptTemplate: (msg as { promptTemplate?: string }).promptTemplate,
					promptOverrides: (msg as { promptOverrides?: Record<string, string> }).promptOverrides,
					disabledSkills: msg.disabledSkills,
					disabledExtensions: msg.disabledExtensions,
					disabledAgentTools: msg.disabledAgentTools,
					disabledPluginTools: (msg as { disabledPluginTools?: string[] }).disabledPluginTools,
					disabledPlugins: msg.disabledPlugins,
					terminalToolsEnabled: msg.terminalToolsEnabled,
					terminalBash: msg.terminalBash,
					terminalBashIdleMs: msg.terminalBashIdleMs,
					terminalBashMaxForegroundMs: (msg as { terminalBashMaxForegroundMs?: number }).terminalBashMaxForegroundMs,
					toolWatchdogTimeoutMs: (msg as { toolWatchdogTimeoutMs?: number }).toolWatchdogTimeoutMs,
					readDirEnabled: (msg as { readDirEnabled?: boolean }).readDirEnabled,
					titleSource: (msg as { titleSource?: "first" | "ai" }).titleSource,
					toolApprovalEnabled: (msg as { toolApprovalEnabled?: boolean }).toolApprovalEnabled,
					editSoftEnabled: (msg as { editSoftEnabled?: boolean }).editSoftEnabled,
					questionnaireEnabled: (msg as { questionnaireEnabled?: boolean }).questionnaireEnabled,
					tokenPolicy: msg.tokenPolicy,
					parallelReminderEnabled: (msg as { parallelReminderEnabled?: boolean }).parallelReminderEnabled,
					goalModeEnabled: (msg as { goalModeEnabled?: boolean }).goalModeEnabled,
					thinkingWrap: msg.thinkingWrap,
					toolsWrap: msg.toolsWrap,
					toolImagesEnabled: (msg as { toolImagesEnabled?: boolean }).toolImagesEnabled,
					devNoCache: (msg as { devNoCache?: boolean }).devNoCache,
					autoReload: (msg as { autoReload?: boolean }).autoReload,
					skillsFullText: (msg as { skillsFullText?: string[] }).skillsFullText,
					visionBridgeEnabled: msg.visionBridgeEnabled,
					visionBridgeModel: msg.visionBridgeModel,
					visionBridgePromptMode: msg.visionBridgePromptMode,
					visionBridgePrompt: msg.visionBridgePrompt,
					subagentDefaultModel: (msg as { subagentDefaultModel?: string | null }).subagentDefaultModel,
					retryMaxAttempts: (msg as { retryMaxAttempts?: number }).retryMaxAttempts,
					softCapTokens: (msg as { softCapTokens?: number }).softCapTokens,
					softCapByModel: (msg as { softCapByModel?: Record<string, number> }).softCapByModel,
					reviewPrompt: msg.reviewPrompt,
					reviewDisabledSkills: msg.reviewDisabledSkills,
					markersEnabled: (msg as { markersEnabled?: boolean }).markersEnabled,
					disabledMarkers: (msg as { disabledMarkers?: string[] }).disabledMarkers,
					quickPhrases: (msg as { quickPhrases?: string[] }).quickPhrases,
					quickPhrasesEnabled: (msg as { quickPhrasesEnabled?: boolean }).quickPhrasesEnabled,
					quickPhrasesSeeded: (msg as { quickPhrasesSeeded?: boolean }).quickPhrasesSeeded,
					uiLayout: (msg as { uiLayout?: UiLayoutPrefs }).uiLayout,
				});
				break;
			case "extensions_reload":
				void cs.reloadExtensions();
				break;
			case "collab_command":
				void handleCollabCommand(clientId, send, msg.requestId, msg.command);
				break;
			case "plugin_message":
				pluginMgr.handleMessage(msg.pluginId, msg.payload, clientId ?? undefined);
				break;
			case "plugin_settings": {
				const r = pluginMgr.savePluginSettings(msg.pluginId, msg.values ?? {}, () => cs?.getLang() ?? "en");
				if (r.error) {
					cs?.emitNotice("error", `插件设置保存失败：${r.error}`, `Failed to save plugin settings: ${r.error}`);
				} else {
					cs?.emitNotice("info", "插件设置已保存", "Plugin settings saved");
				}
				break;
			}
			case "plugins_reload":
				void pluginMgr.reload(() => cs?.getLang() ?? "en").then(() => pluginMgr.pushToAll());
				break;
			case "plugins_uninstall": {
				const id = String(msg.id ?? "");
				void pluginMgr.uninstall(id).then(async (r) => {
					if (r.ok) {
						cs?.emitNotice("info", "插件已卸载（含其数据目录）", "Plugin uninstalled (including its data)");
					} else {
						cs?.emitNotice("error", `卸载失败：${r.error ?? "未知原因"}`, `Uninstall failed: ${r.error ?? "unknown"}`);
					}
					await pluginMgr.pushToAll();
				});
				break;
			}
			// 注册面目录（DSH P2-7）：只读装配（slot/工具/宿主方法表+当前占用者），按需拉取。
			case "plugin_api_catalog": {
				const requestId = String(msg.requestId ?? "");
				send({ type: "plugin_api_catalog_result", requestId, catalog: pluginMgr.getApiCatalog() });
				break;
			}
			// -- 插件目录授权（issue #146）------------------------------------------
			case "plugin_path_response": {
				const pending = pendingPathRequests.get(String(msg.id ?? ""));
				if (pending) {
					clearTimeout(pending.timer);
					pendingPathRequests.delete(String(msg.id ?? ""));
					pending.resolve(msg.ok === true);
				}
				break;
			}
			// -- 插件能力授权（host.requestPermission）-------------------------------
			case "plugin_permission_response": {
				const id = String(msg.id ?? "");
				const pending = pendingPermissionRequests.get(id);
				if (pending) {
					clearTimeout(pending.timer);
					pendingPermissionRequests.delete(id);
					// 先答复者胜：通知其它在线端收起同一条请求（与目录授权不同，这里要显式 resolved）。
					const resolved = JSON.stringify({ type: "plugin_permission_resolved", id });
					for (const client of wss.clients) {
						if (client.readyState === WebSocket.OPEN) {
							try {
								client.send(resolved);
							} catch {
								/* 死连接 */
							}
						}
					}
					pending.resolve({ ok: msg.ok === true, remember: msg.remember === true });
				}
				break;
			}
			case "plugin_dom_consent": {
				void pluginMgr
					.setDomConsent(msg.pluginId, msg.granted === true)
					.then((r) => {
						if (r.error) cs?.emitNotice("warning", `DOM 授权失败：${r.error}`, `DOM consent failed: ${r.error}`);
						else if (r.changed)
							cs?.emitNotice(
								"info",
								msg.granted === true
									? `已授权插件「${msg.pluginId}」完全 DOM 访问`
									: `已撤销插件「${msg.pluginId}」完全 DOM 访问`,
								msg.granted === true
									? `Granted full DOM access to plugin "${msg.pluginId}"`
									: `Revoked full DOM access from plugin "${msg.pluginId}"`,
							);
					})
					.catch(() => {});
				break;
			}
			case "plugin_path_revoke": {
				const removed = pluginMgr.grants.revoke(
					typeof msg.pluginId === "string" ? msg.pluginId : undefined,
					typeof msg.path === "string" ? msg.path : undefined,
				);
				cs?.emitNotice("info", `已撤销 ${removed} 条插件目录授权`, `Revoked ${removed} plugin path grant(s)`);
				pushPluginGrants();
				break;
			}
			case "plugin_permission_revoke": {
				const family = msg.family === "net" || msg.family === "llm" ? msg.family : undefined;
				const removed = pluginMgr.permGrants.revoke(
					typeof msg.pluginId === "string" ? msg.pluginId : undefined,
					family,
					typeof msg.host === "string" || typeof msg.model === "string"
						? {
								...(typeof msg.host === "string" ? { host: msg.host } : {}),
								...(typeof msg.model === "string" ? { model: msg.model } : {}),
							}
						: undefined,
				);
				cs?.emitNotice("info", `已撤销 ${removed} 条能力授权`, `Revoked ${removed} permission grant(s)`);
				pushPluginPermissions();
				break;
			}
			case "agent_preset_list":
				void cs.refreshAgentPresets?.();
				break;
			case "agent_preset_select":
				void cs.selectAgentPreset?.(msg.preset);
				break;
			case "agent_preset_default":
				void cs.setDefaultAgentPreset?.(msg.preset);
				break;
			case "permission_set":
				void cs.setPermissionPreset?.(msg.preset);
				break;
			case "permission_default":
				void cs.setDefaultPermissionPreset?.(msg.preset);
				break;
			case "question_answer":
				if (msg.owner) {
					// 跨页作答：答案转交持有方会话（本页不持有该问卷）。
					if (typeof service.answerElsewhereQuestion === "function") {
						void service.answerElsewhereQuestion(clientId, msg.owner, msg.id, msg.answers, msg.cancelled);
					} else {
						send({
							type: "notice",
							level: "error",
							text: "当前引擎不支持跨页作答，请用 pi 引擎",
							textEn: "Cross-page answering is not supported by the current engine; use the pi engine.",
						});
					}
				} else {
					void cs.answerQuestion?.(msg.id, msg.answers, msg.cancelled);
				}
				break;
			case "tool_approval_response":
				cs.resolveToolApproval?.(msg.id, msg.decision, msg.editedParams, msg.reason, msg.scope);
				break;
			case "set_approval_policy":
				cs.setApprovalPolicy?.({
					conversationId: msg.conversationId,
					allowAll: msg.allowAll,
					categories: msg.categories,
				});
				break;
			case "plan_update":
				cs.updatePlan?.(msg.steps, msg.activeStepId, msg.conversationId);
				break;
			case "page_response":
				// 浏览器（page-picker 扩展经前端）对 browser_page 的回包：恢复挂起的
				// pageCall；id 不匹配（超时后迟到/页面刷新）由 resolvePageCall 静默忽略。
				cs.resolvePageCall?.(msg.id, msg.ok, msg.result, msg.error);
				break;
			case "save_preset":
				void cs.savePreset(msg.name);
				break;
			case "save_subagent_template":
				void cs.saveSubagentTemplate(msg.template);
				break;
			case "delete_subagent_template":
				void cs.deleteSubagentTemplate(msg.name);
				break;
			case "save_approval_rule":
				void cs.saveApprovalRule?.(msg.rule);
				break;
			case "save_approval_rules":
				void cs.saveApprovalRules?.(msg.rules);
				break;
			case "delete_approval_rule":
				void cs.deleteApprovalRule?.(msg.id);
				break;
			case "reset_builtin_approval_rule":
				void cs.resetBuiltinApprovalRule?.(msg.id);
				break;
			case "apply_preset":
				void cs.applyPreset(msg.name);
				break;
			case "delete_preset":
				void cs.deletePreset(msg.name);
				break;
			case "schedule_list":
				try {
					send({ type: "scheduler_tasks", tasks: scheduler.list() });
				} catch (err) {
					send({
						type: "notice",
						level: "error",
						text: `读取定时任务失败：${(err as Error).message}`,
						textEn: `Failed to list scheduled tasks: ${(err as Error).message}`,
					});
				}
				break;
			case "schedule_save":
				try {
					scheduler.upsert(msg.task);
				} catch (err) {
					send({
						type: "notice",
						level: "error",
						text: `保存定时任务失败：${(err as Error).message}`,
						textEn: `Failed to save scheduled task: ${(err as Error).message}`,
					});
				}
				break;
			case "schedule_delete":
				if (!scheduler.remove(msg.id)) {
					send({
						type: "notice",
						level: "warning",
						text: `定时任务不存在：${msg.id}`,
						textEn: `No such scheduled task: ${msg.id}`,
					});
				}
				break;
			case "schedule_run":
				void scheduler.runNow(msg.id).then((r) => {
					if (!r.ok)
						send({
							type: "notice",
							level: "warning",
							text: `定时任务手动触发失败：${r.error ?? "未知错误"}`,
							textEn: `Manual scheduled-task run failed: ${r.error ?? "unknown error"}`,
						});
				});
				break;
			case "schedule_toggle":
				if (!scheduler.setEnabled(msg.id, msg.enabled === true)) {
					send({
						type: "notice",
						level: "warning",
						text: `定时任务不存在：${msg.id}`,
						textEn: `No such scheduled task: ${msg.id}`,
					});
				}
				break;
			default: {
				// 未知 type 只计数 + 节流 warn，不改变已知类型行为。
				// default 分支里 msg 已收窄成 never，type 需从宽化后取。
				const raw = (msg as unknown as { type?: unknown }).type;
				const name = typeof raw === "string" ? raw : String(raw);
				const r = recordUnknownWsType(name);
				if (r.warn) console.warn(`[ws] unknown message type "${name}" (x${r.count})`);
				break;
			}
		}
	};

	ws.on("message", (data) => {
		let msg: ClientMessage;
		try {
			msg = JSON.parse(data.toString()) as ClientMessage;
		} catch {
			return;
		}

		if (msg.type === "hello") {
			const cid = msg.clientId || randomUUID();
			clientId = cid;
			imageRefRegistry.configure(imageConn, cid, msg.imageRefs === true);
			// issue #295：ready 先行 —— 传输握手不等待会话初始化。attach 会进 SDK 的
			// resourceLoader.reload 等同步目录扫描，坏挂载/家目录下可能阻塞数十秒；
			// ready 在握手里先发，前端立刻离开「正在连接」（快照随后到）。
			if (!closed) {
				send({
					type: "ready",
					clientId: cid,
					serverVersion: VERSION,
					protocolVersion: PROTOCOL_VERSION,
					// This package's own version. `serverVersion` is the pi SDK's.
					appVersion: appVersion(),
					buildId: buildId(),
					tabs: TABS ? [...TABS] : undefined,
					imageRefs: imageConn.capable ? true : undefined,
				});
			}
			// attach 慢提示：本体继续等，不取消；完成后照常走快照流程。
			const slowTimer = setTimeout(() => {
				if (closed) return;
				send({
					type: "notice",
					level: "warning",
					text: "会话初始化耗时较长（可能在扫描工作区目录），请稍候…",
					textEn: "Session init is taking a while (possibly scanning the workspace) — hang on…",
				});
			}, ATTACH_SLOW_NOTICE_MS);
			service
				.attach(cid, send)
				.then((cs) => {
					clearTimeout(slowTimer);
					if (closed) return;
					// Plugin catalog: re-scan + activate new dirs on every attach so
					// freshly dropped plugins show up without a server restart.
					pluginMgr
						.ensureLoaded(() => service.get(cid)?.getLang() ?? "en")
						.then((plugins) => {
							if (closed) return;
							send({ type: "plugins", plugins, epoch: pluginMgr.epoch });
							// 让各插件向新接入的客户端推送自身初始状态（onAttach 钩子）——
							// 插件不要依赖客户端挂载后自己拉（见 plugins.ts onAttach 注释）。
							pluginMgr.notifyAttach(cid);
							// 插件目录授权表（设置面板展示 + 可撤销）
							send({ type: "plugin_grants", grants: pluginMgr.grants.list() });
							// 插件能力授权表（设置面板展示 + 可撤销；session 授权带标记）
							send({ type: "plugin_permissions", grants: pluginMgr.permGrants.list() });
							// 插件命令可能在本客户端 attach 过程中才注册（首载竞态）——
							// 重推一次目录，保证选择器完整。
							service.applyPluginCommandCatalog();
							// 插件清单【先于】快照推送：前端渲染历史消息前就拿到 renderer
							// 注册表（plugin-fence.ts），`` ```lang `` 围栏才能立即命中插件；
							// 否则消息先落成普通代码块，清单后到也不会重渲。
							cs.flushSnapshot();
							// 会话协作：初始项目树快照（轻量摘要，无聊天内容）。
							try {
								const collabSvc = service instanceof AgentService ? service.collaboration : undefined;
								if (collabSvc) send({ type: "collab_snapshot", ...collabSvc.snapshot(cs.cwd) });
							} catch {
								/* snapshot push failure must not break attach */
							}
							// 内置定时任务列表随附推一次（后续变更经 pushSchedulerTasks 广播）。
							try {
								send({ type: "scheduler_tasks", tasks: scheduler.list() });
							} catch {
								/* 推送失败不挡快照 */
							}
						})
						.catch(() => {
							if (closed) return;
							// ensureLoaded 失败（如磁盘读错）不能卡死快照——前端 30s 无消息
							// 会重连，重连又失败会陷入循环。至少把状态推下去。
							cs.flushSnapshot();
						});
					// hello may carry the UI locale — persist it before replaying
					// anything queued during startup (issue #91).
					if (msg.locale) void service.setLocale(cid, msg.locale);
					// Replay anything that arrived while the session was starting.
					const queued = pending;
					pending = [];
					for (const m of queued) dispatch(m);
				})
				.catch((err: unknown) => {
					// Admission refused (quiesce): close the socket so the browser
					// reconnect loop keeps retrying until admission reopens. Do NOT
					// leave a half-alive connection that can only show an error.
					clearTimeout(slowTimer);
					if (err instanceof QuiesceRejectedError) {
						closed = true;
						if (ws.readyState === WebSocket.OPEN) {
							ws.close(4403, "quiesced");
						}
						ws.terminate?.();
						return;
					}
					// Real init failure (bad agent dir etc.) — keep the connection
					// open so the user can see the error and fix it.
					send({
						type: "notice",
						level: "error",
						text: `会话初始化失败：${(err as Error).message}`,
						textEn: `Failed to initialize session: ${(err as Error).message}`,
					});
				});
			return;
		}

		dispatch(msg);
	});

	ws.on("close", () => {
		service.noteSocketClose();
		closed = true;
		imageRefRegistry.closeConnection(imageConn);
		pending = [];
		removePluginSender();
		if (snapshotRetryTimer) {
			clearTimeout(snapshotRetryTimer);
			snapshotRetryTimer = null;
		}
		if (pendingAckTimer) {
			clearTimeout(pendingAckTimer);
			pendingAckTimer = null;
		}
		pendingAckDelivery = null;
		imageConn.bufferedAmount = null;
		if (clientId) service.detach(clientId, send);
	});
});

httpServer.listen(PORT, HOST, () => {
	console.log("");
	console.log("  ⚡ ccui — web chat for the pi coding agent");
	console.log(`    http://localhost:${PORT}`);
	console.log(`    workspace   : ${CWD}`);
	console.log(`    session dir : ${SESSION_DIR_ROOT}`);
	console.log(`    pi SDK      : v${VERSION}`);
	// issue #260：全局那份 pi SDK 不是服务在用的那份（自带副本赢在 Node 解析顺序上）。
	// 不提示的话，用户会以为 `npm i -g @earendil-works/pi-coding-agent@latest` 生效了。
	const sdkNote = sdkOriginNote(sdkCopies(), VERSION);
	if (sdkNote) {
		console.log(`    pi SDK note : ${sdkNote}`);
		console.log(`                  Upgrading the global pi CLI does not change this server — upgrade ccui instead.`);
	}
	console.log(`    bind        : ${HOST}:${PORT}`);
	console.log("");
});

// 上传文件保留期清理：启动扫一次 + 每 6 小时一次（best-effort，见 uploads.ts）
scheduleUploadCleanup();

// Local control socket (status / quiesce / unquiesce) — same data dir the
// CLI uses, so `ccui server status|quiesce|unquiesce` just works.
const stopControl = startControlServer({ service, dataDir: DATA_DIR, port: PORT });

/**
 * Graceful shutdown budget (issue #172): disposeAll() can hang forever on a
 * stuck session runtime / PTY / pending handle, and the process would then
 * sit forever with no way out. The watchdog guarantees the process is gone
 * within this long no matter what — unref'd so a clean shutdown never
 * waits on it.
 */
const SHUTDOWN_FORCE_EXIT_MS = 5000;

let shuttingDown = false;
/**
 * SIGINT / SIGTERM handler. A second signal while a shutdown is already
 * running exits immediately (130 = killed by SIGINT, 143 = SIGTERM) instead
 * of being swallowed by the shuttingDown guard — previously a hung first
 * shutdown made Ctrl+C look completely dead (issue #172).
 */
async function shutdown(signal: "SIGINT" | "SIGTERM" = "SIGINT"): Promise<void> {
	if (shuttingDown) {
		console.log("\n再次收到中断信号，强制退出…");
		process.exit(signal === "SIGTERM" ? 143 : 130);
	}
	shuttingDown = true;
	console.log("\nshutting down…");
	// Windows ConPTY 兜底看门狗（issue #215）：主线程若死锁在 native
	// ClosePseudoConsole 里，事件循环冻结，进程内的 forceExitTimer 永远触发不了 ——
	// 只能靠外部进程收尾。超时取 forceExit + 余量（只在进程内兜底失效时才开火）；
	// 正常退出在 finally 里取消，避免误杀 + PID 复用竞态。
	// taskkill 必须带 /T（树杀）：只杀单个 node.exe 会留下 node-pty 派生的
	// conhost --headless / bash，控制台永远不回提示符；/T 连它们一起收走。
	// 不用 detached：Windows 会给 detached 子进程分配可见控制台窗口（黑框一闪），
	// 而看门狗根本不需要脱离——父进程死锁时它照样能跑，父进程正常退出时 finally
	// 里会取消它；父进程崩掉时看门狗也没了，但那时本来就不需要收尾。
	// cmd.exe 是无 GUI 的控制台宿主，windowsHide 藏的是它一闪而过的黑窗口。
	let disarmKiller: (() => void) | null = null;
	if (process.platform === "win32") {
		try {
			const { spawn } = await import("node:child_process");
			const killer = spawn(
				"cmd.exe",
				[
					"/c",
					`timeout /t ${Math.ceil((SHUTDOWN_FORCE_EXIT_MS + 5000) / 1000)} /nobreak >nul && taskkill /F /T /PID ${process.pid}`,
				],
				{ stdio: "ignore", windowsHide: true },
			);
			killer.unref();
			disarmKiller = () => {
				try {
					killer.kill();
				} catch {
					// 已退出/杀不掉：看门狗使命本来就是收尾，无需上报
				}
			};
		} catch {
			// 看门狗起不来：回落进程内 forceExitTimer，不阻断关机
		}
	}
	const forceExitTimer = setTimeout(() => {
		console.error("shutdown 超时仍未完成，强制退出…");
		process.exit(1);
	}, SHUTDOWN_FORCE_EXIT_MS);
	forceExitTimer.unref();
	let code = 0;
	try {
		clearInterval(heartbeatTimer);
		stopControl();
		scheduler.stop();
		pluginMgr.dispose();
		mcpHotReload.dispose();
		mcpBridge.dispose();
		await globalLspPool.shutdownAll();
		await service.disposeAll();
		// Don't let dead browsers hold the exit open: half-open WebSocket /
		// keep-alive HTTP connections (e.g. test clients killed without
		// closing) would otherwise keep close() from ever finishing — drop
		// them first so shutdown stays prompt.
		for (const ws of wss.clients) {
			try {
				ws.terminate();
			} catch {
				/* already gone */
			}
		}
		wss.close();
		httpServer.closeAllConnections();
		httpServer.close();
	} catch (err) {
		code = 1;
		console.error("shutdown 释放资源时出错:", err);
	} finally {
		clearTimeout(forceExitTimer);
		disarmKiller?.();
		process.exit(code);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
