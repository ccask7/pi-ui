/**
 * memory 管理界面（V3）。
 *
 * 主入口仍是左栏「记忆」：列表 + 按需详情。五个入口（§7）：
 *   记忆 / 继续工作 / 查历史 / 待处理 / 更多与设置。
 * 宽容器并排列表与详情，窄容器点击条目进入详情（返回保留筛选与滚动位置）。
 * 所有数据只走插件 HTTP 路由（/plugins-api/memory/*）；不常驻注入任何内容。
 */
import * as C from "./core.mjs";

function resolveApiBase(importMetaUrl) {
	const base = String(importMetaUrl);
	const idx = base.indexOf("/plugins/");
	const root = idx >= 0 ? base.slice(0, idx) : base.replace(/\/[^/]*$/, "");
	return `${root}/plugins-api/memory`;
}

const API = resolveApiBase(import.meta.url);

const STYLE = `
.mem-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--msgs-bg,transparent);color:var(--text,#e6e6ea);font:13px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
.mem-top{display:flex;gap:8px;align-items:center;padding:7px 12px;border-bottom:1px solid var(--border,rgba(255,255,255,.08));flex:none}
.mem-project{font-size:12px;color:var(--text-dim,rgba(230,230,234,.65));max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mem-search{flex:1;display:flex;align-items:center;gap:6px;min-width:0}
.mem-search input{flex:1;min-width:0;padding:5px 8px;border-radius:7px;border:1px solid var(--border,rgba(255,255,255,.12));background:var(--inputbox-bg,rgba(255,255,255,.04));color:inherit;font:inherit;outline:none}
.mem-btn{padding:5px 10px;border-radius:7px;border:1px solid var(--border,rgba(255,255,255,.14));background:var(--chip-bg,rgba(255,255,255,.04));color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.mem-btn:hover{background:color-mix(in srgb, var(--text,#e6e6ea) 9%, transparent)}
.mem-btn.on{background:var(--accent-soft,rgba(120,170,255,.22));border-color:var(--accent,rgba(120,170,255,.5))}
.mem-btn.primary{background:var(--accent,rgba(120,170,255,.75));border-color:transparent;color:#fff}
.mem-btn.danger{color:#ff8b8b;border-color:rgba(255,120,120,.4)}
.mem-btn:disabled{opacity:.45;cursor:default}
.mem-tabs{display:flex;gap:2px;padding:0 10px;border-bottom:1px solid var(--border,rgba(255,255,255,.08));flex:none}
.mem-tab{padding:8px 10px;border:none;background:transparent;color:var(--text-dim,rgba(230,230,234,.65));font:inherit;font-size:12.5px;cursor:pointer;border-bottom:2px solid transparent}
.mem-tab:hover{color:inherit}
.mem-tab.on{color:inherit;border-bottom-color:var(--accent,rgba(120,170,255,.8))}
.mem-count{display:inline-block;min-width:16px;padding:0 4px;margin-left:4px;border-radius:999px;background:var(--accent,rgba(120,170,255,.75));color:#fff;font-size:10.5px;line-height:15px;text-align:center}
.mem-count[hidden]{display:none}
.mem-content{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.mem-split{flex:1;min-height:0;display:flex;overflow:hidden}
.mem-list{width:360px;max-width:44%;min-width:240px;border-right:1px solid var(--border,rgba(255,255,255,.08));overflow:auto;padding:10px}
.mem-detail{flex:1;min-width:0;overflow:auto;padding:14px 16px}
.mem-pane{flex:1;overflow:auto;padding:14px 16px}
.mem-root.narrow .mem-list{width:100%;max-width:none;border-right:none}
.mem-root.narrow .mem-detail{display:none}
.mem-root.narrow.show-detail .mem-list{display:none}
.mem-root.narrow.show-detail .mem-detail{display:block}
.mem-filters{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
.mem-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;border:1px solid var(--border,rgba(255,255,255,.12));background:transparent;color:inherit;font:inherit;font-size:11.5px;cursor:pointer;opacity:.65}
.mem-chip:hover{opacity:.9}
.mem-chip.on{opacity:1;background:var(--accent-soft,rgba(120,170,255,.18));border-color:var(--accent,rgba(120,170,255,.5))}
.mem-overview{border:1px solid var(--border,rgba(255,255,255,.08));border-radius:9px;padding:8px 10px;margin-bottom:10px;background:var(--card-bg,rgba(255,255,255,.025));font-size:12px}
.mem-overview summary{cursor:pointer;color:var(--text-dim,rgba(230,230,234,.72))}
.mem-row{display:flex;flex-direction:column;gap:3px;padding:8px 9px;border-radius:8px;border:1px solid transparent;cursor:pointer;margin-bottom:4px}
.mem-row:hover{background:color-mix(in srgb, var(--text,#e6e6ea) 5%, transparent)}
.mem-row.on{background:var(--accent-soft,rgba(120,170,255,.12));border-color:var(--accent,rgba(120,170,255,.35))}
.mem-row-title{font-size:12.5px;word-break:break-word;line-height:1.45}
.mem-row-meta{display:flex;gap:5px;flex-wrap:wrap;align-items:center;color:var(--text-dim,rgba(230,230,234,.58));font-size:11px}
.mem-badge{display:inline-block;padding:0 6px;border-radius:999px;font-size:10.5px;line-height:17px;background:color-mix(in srgb, var(--text,#e6e6ea) 9%, transparent)}
.mem-badge.warn{background:rgba(240,180,41,.18);color:#f0c24b}
.mem-badge.bad{background:rgba(255,107,107,.16);color:#ff8b8b}
.mem-badge.ok{background:rgba(62,207,142,.16);color:#55d6a1}
.mem-badge.star{background:rgba(240,180,41,.2);color:#f3c658}
.mem-detail h3{margin:0 0 6px;font-size:15px;font-weight:600;word-break:break-word}
.mem-kv{display:grid;grid-template-columns:88px 1fr;gap:4px 10px;font-size:12px;color:var(--text-dim,rgba(230,230,234,.7));margin:8px 0}
.mem-kv b{font-weight:500;color:var(--text-dim,rgba(230,230,234,.52))}
.mem-body{white-space:pre-wrap;word-break:break-word;background:var(--card-bg,rgba(255,255,255,.04));border-radius:8px;padding:9px 11px;margin:8px 0}
.mem-quote{border-left:2px solid var(--border,rgba(255,255,255,.2));padding-left:8px;color:var(--text-dim,rgba(230,230,234,.72));white-space:pre-wrap;margin:6px 0;font-family:ui-monospace,Consolas,monospace;font-size:12px;max-height:140px;overflow:auto}
.mem-actions{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0}
.mem-form{display:flex;flex-direction:column;gap:7px;max-width:680px}
.mem-form label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--text-dim,rgba(230,230,234,.68))}
.mem-form input,.mem-form select,.mem-form textarea{padding:6px 8px;border-radius:7px;border:1px solid var(--border,rgba(255,255,255,.14));background:var(--inputbox-bg,rgba(255,255,255,.04));color:inherit;font:inherit;width:100%;box-sizing:border-box}
.mem-form textarea{min-height:68px;resize:vertical}
.mem-form-row{display:flex;gap:8px;flex-wrap:wrap}
.mem-form-row label{flex:1;min-width:120px}
.mem-card{border:1px solid var(--border,rgba(255,255,255,.1));border-radius:9px;padding:10px 12px;margin-bottom:8px;background:var(--card-bg,rgba(255,255,255,.025))}
.mem-card h4{margin:0 0 6px;font-size:13px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.mem-muted{color:var(--text-faint,rgba(230,230,234,.5));font-size:12px}
.mem-empty{padding:28px 12px;text-align:center;color:var(--text-faint,rgba(230,230,234,.55))}
.mem-empty .mem-actions{justify-content:center}
.mem-version{border:1px solid var(--border,rgba(255,255,255,.08));border-radius:7px;padding:7px 9px;margin-bottom:6px;font-size:12px}
.mem-version .mem-muted{margin-bottom:3px}
.mem-note{font-size:12px;color:var(--text-dim,rgba(230,230,234,.65));background:var(--accent-soft,rgba(120,170,255,.08));border:1px solid rgba(120,170,255,.22);border-radius:8px;padding:7px 10px;margin-bottom:10px}
.mem-toast{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);z-index:40;max-width:min(640px,92%);padding:8px 12px;border-radius:9px;border:1px solid var(--border,rgba(255,255,255,.14));background:var(--menu-bg,#181b22);box-shadow:0 12px 28px rgba(0,0,0,.45);font-size:12px;display:flex;gap:10px;align-items:center}
.mem-toast[hidden]{display:none}
.mem-toast button{border:none;background:transparent;color:var(--accent,#9dc0ff);font:inherit;cursor:pointer;padding:0 2px}
.mem-overlay{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:20px}
.mem-dialog{width:min(560px,94vw);max-height:86vh;overflow:auto;border-radius:12px;border:1px solid var(--border,rgba(255,255,255,.14));background:var(--panel-bg,#171a21);color:var(--text,#e6e6ea);padding:14px 16px;font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 20px 50px rgba(0,0,0,.55)}
.mem-dialog h3{margin:0 0 8px;font-size:14px}
.mem-dialog .mem-actions{justify-content:flex-end;margin-top:12px}
`;

function ensureStyles() {
	const id = "ccui-memory-style-v3";
	if (document.getElementById(id)) return;
	const s = document.createElement("style");
	s.id = id;
	s.textContent = STYLE;
	document.head.appendChild(s);
}

function esc(s) {
	return String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function fmtTime(ms) {
	const t = Number(ms) || 0;
	if (!t) return "未知";
	return C.formatDate(t);
}

function natureBadge(rec) {
	const nature = rec.nature || C.natureOf(rec);
	const label = C.NATURE_LABEL[nature] ?? nature;
	const cls = nature === "experiment" || nature === "tentative" ? "warn" : "";
	return `<span class="mem-badge ${cls}">${esc(label)}</span>`;
}

function statusBadge(rec) {
	const st = rec.computedStatus ?? C.statusOf(rec);
	const map = { pending: "待确认", needs_review: "待复核", disabled: "已停用", superseded: "已替代", archived: "已归档", expired: "已失效", active: "有效" };
	const cls = st === "active" ? "ok" : st === "pending" || st === "needs_review" ? "warn" : "bad";
	return `<span class="mem-badge ${cls}">${esc(map[st] ?? st)}</span>`;
}

function scopeLabel(rec) {
	if (rec.scope === "global") return "个人";
	if (rec.scope === "task") return "任务";
	return "项目";
}

function memoryClientId() {
	try {
		return String(sessionStorage.getItem("pi-web-client-id") ?? "");
	} catch {
		return "";
	}
}

function apiHeaders(extra) {
	const headers = { accept: "application/json", ...(extra ?? {}) };
	const cid = memoryClientId();
	if (cid) headers["x-pi-client-id"] = cid;
	return headers;
}

async function apiGet(path) {
	const res = await fetch(`${API}${path}`, { headers: apiHeaders(), credentials: "same-origin" });
	return res.json();
}

async function apiPost(path, body) {
	const res = await fetch(`${API}${path}`, {
		method: "POST",
		headers: apiHeaders({ "content-type": "application/json" }),
		credentials: "same-origin",
		body: JSON.stringify(body ?? {}),
	});
	return res.json();
}

function openOverlay(html) {
	const wrap = document.createElement("div");
	wrap.className = "mem-overlay";
	wrap.innerHTML = `<div class="mem-dialog">${html}</div>`;
	document.body.appendChild(wrap);
	const close = () => wrap.remove();
	wrap.addEventListener("click", (e) => {
		if (e.target === wrap) close();
	});
	wrap.querySelectorAll("[data-close]").forEach((b) => (b.onclick = close));
	return { wrap, close };
}

function modeDialogHtml(mode, scope) {
	return `
		<h3>记忆模式</h3>
		<div class="mem-muted">模式只在宿主允许的边界内收紧；放宽从下一轮生效。关闭/临时/仅读取模式下即使对话中要求保存也会先说明限制。</div>
		<div class="mem-actions">
			${["standard", "explore", "readonly", "off"]
				.map(
					(m) =>
						`<button class="mem-btn ${m === mode ? "on" : ""}" data-pick-mode="${m}">${esc(C.MODE_LABEL[m])}</button>`,
				)
				.join("")}
		</div>
		<div class="mem-actions">
			<button class="mem-btn ${scope === "conversation" ? "on" : ""}" data-pick-scope="conversation">整个对话</button>
			<button class="mem-btn ${scope === "run" ? "on" : ""}" data-pick-scope="run">仅本轮</button>
		</div>
		<div class="mem-muted">标准：取用相关个人偏好与项目记忆；探索：只取必要事实与约束，排除历史方法推荐；仅读取：可读不可写；关闭：无插件读写。</div>
		<div class="mem-actions"><button class="mem-btn" data-close>关闭</button><button class="mem-btn primary" data-apply>应用</button></div>
	`;
}

/** 输入框「更多」菜单与聊天头部状态标识的动作（不依赖管理视图是否挂载）。 */
function registerGlobalActions() {
	const bridge = globalThis.window?.__piWebUiHost;
	if (!bridge || typeof bridge.onUiAction !== "function") return;
	bridge.onUiAction("memory:mode", async () => {
		let store = null;
		try {
			store = await apiGet("/store");
		} catch {
			return;
		}
		const convId = store?.conversationId ?? "";
		let pickedMode = store?.conversationMode ?? "standard";
		let pickedScope = "conversation";
		const { wrap } = openOverlay(modeDialogHtml(pickedMode, pickedScope));
		const redraw = () => {
			const dialog = wrap.querySelector(".mem-dialog");
			if (dialog) dialog.innerHTML = modeDialogHtml(pickedMode, pickedScope);
			bind();
		};
		const bind = () => {
			wrap.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => wrap.remove()));
			wrap.querySelectorAll("[data-pick-mode]").forEach((b) => {
				b.onclick = () => {
					pickedMode = b.getAttribute("data-pick-mode");
					redraw();
				};
			});
			wrap.querySelectorAll("[data-pick-scope]").forEach((b) => {
				b.onclick = () => {
					pickedScope = b.getAttribute("data-pick-scope");
					redraw();
				};
			});
			const apply = wrap.querySelector("[data-apply]");
			if (apply)
				apply.onclick = async () => {
					const res = await apiPost("/op", { op: "set-mode", conversationId: convId, mode: pickedMode, scope: pickedScope });
					wrap.remove();
					showGlobalToast(res?.text ?? "已更新记忆模式");
				};
		};
		bind();
	});
	bridge.onUiAction("memory:save", async (_itemId, _value, target) => {
		const messageId = String(target?.id ?? "");
		const targetConversationId = String(target?.conversationId ?? "");
		const selected = messageSelectionText(messageId);
		let text = selected;
		let conversationId = targetConversationId;
		if (messageId) {
			if (!targetConversationId) {
				showGlobalToast("缺少消息所属对话，无法精确保存来源。");
				return;
			}
			try {
				const query = `conversationId=${encodeURIComponent(targetConversationId)}&messageId=${encodeURIComponent(messageId)}`;
				const msg = await apiGet(`/message?${query}`);
				if (!msg?.ok) {
					showGlobalToast(msg?.text ?? "读取消息失败。");
					return;
				}
				conversationId = String(msg.conversationId ?? "") || targetConversationId;
				if (!text) text = String(msg.text ?? "").slice(0, 1200);
			} catch {
				showGlobalToast("读取消息失败。");
				return;
			}
		}
		const { wrap } = openOverlay(`
			<h3>保存到记忆</h3>
			<div class="mem-muted">先预览与选择范围；保存后才写入插件库（来源精确到消息与选区）。</div>
			<div class="mem-form">
				<label>内容<textarea data-f="content">${esc(text)}</textarea></label>
				<label>原话（可选）<textarea data-f="excerpt"></textarea></label>
				<div class="mem-form-row">
					<label>类型<select data-f="type">${C.TYPES.map((t) => `<option value="${t}">${esc(C.TYPE_LABEL[t])}</option>`).join("")}</select></label>
					<label>范围<select data-f="scope"><option value="project">当前项目</option><option value="global">个人（跨项目）</option><option value="task">当前任务</option></select></label>
					<label>有效天数（可选）<input data-f="days" type="number" min="1" placeholder="长期" /></label>
				</div>
			</div>
			<div class="mem-actions"><button class="mem-btn" data-close>取消</button><button class="mem-btn primary" data-save>保存</button></div>
		`);
		wrap.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => wrap.remove()));
		const save = wrap.querySelector("[data-save]");
		if (save)
			save.onclick = async () => {
				const val = (k) => String(wrap.querySelector(`[data-f="${k}"]`)?.value ?? "").trim();
				const content = val("content");
				if (!content) return;
				const days = Number(val("days"));
				const res = await apiPost("/op", {
					op: "save",
					content,
					excerpt: val("excerpt"),
					type: val("type"),
					scope: val("scope"),
					scopeExplicit: val("scope") === "global",
					deadlineDays: days > 0 ? days : undefined,
					conversationId: conversationId || undefined,
					source: { conversationId: conversationId || undefined, messageId: messageId || undefined, quote: selected || undefined },
				});
				wrap.remove();
				showGlobalToast(res?.text ?? "已处理", res?.undo);
			};
	});
}

/** 只采用确实落在目标消息内的选区，避免选中 A 消息后从 B 菜单保存造成来源错配。 */
function messageSelectionText(messageId) {
	const win = globalThis.window;
	const sel = win?.getSelection?.();
	const raw = String(sel?.toString?.() ?? "").trim();
	if (!raw) return "";
	if (!messageId) return raw;
	const ownerOf = (node) => {
		const el = node?.nodeType === 1 ? node : (node?.parentElement ?? null);
		return el?.closest?.("[data-msg-id]")?.getAttribute?.("data-msg-id") ?? "";
	};
	if (ownerOf(sel?.anchorNode) !== messageId || ownerOf(sel?.focusNode) !== messageId) return "";
	return raw;
}

function showGlobalToast(text, undoToken) {
	const el = document.createElement("div");
	el.className = "mem-toast";
	el.style.cssText = "position:fixed;z-index:10000;left:50%;bottom:24px;transform:translateX(-50%)";
	el.innerHTML = `<span>${esc(text)}</span>`;
	if (undoToken) {
		const btn = document.createElement("button");
		btn.textContent = "撤销";
		btn.onclick = async () => {
			const res = await apiPost("/op", { op: "undo", token: undoToken });
			el.querySelector("span").textContent = res?.text ?? "已撤销";
			setTimeout(() => el.remove(), 1800);
		};
		el.appendChild(btn);
	}
	document.body.appendChild(el);
	setTimeout(() => el.remove(), 2600);
}

const view = {
	mount(root, ctx) {
		ensureStyles();
		registerGlobalActions();
		const state = {
			data: null,
			tab: "memories",
			filter: { scope: "all", status: "active", type: "all", star: false },
			statusFilter: "active",
			query: "",
			typeFilter: "all",
			scopeFilter: "all",
			starOnly: false,
			selectedId: "",
			creating: false,
			editing: null,
			versionsOpen: false,
			history: { query: "", from: "", to: "", hits: [], loading: false, draft: null },
			handoffForm: null,
			handoffOpen: null,
			toast: null,
			toastTimer: null,
			narrow: false,
		};

		root.innerHTML = `
			<div class="mem-root" data-role="root">
				<div class="mem-top">
					<div class="mem-project" data-role="project">记忆</div>
					<div class="mem-search"><input data-role="search" placeholder="搜索记忆（按内容/主题/标签）" /></div>
					<button class="mem-btn" data-act="refresh">刷新</button>
					<button class="mem-btn primary" data-act="new">＋ 新建</button>
				</div>
				<div class="mem-tabs" data-role="tabs"></div>
				<div class="mem-content" data-role="content"></div>
				<div class="mem-toast" data-role="toast" hidden></div>
			</div>
		`;
		const elRoot = root.querySelector('[data-role="root"]');
		const elProject = root.querySelector('[data-role="project"]');
		const elSearch = root.querySelector('[data-role="search"]');
		const elTabs = root.querySelector('[data-role="tabs"]');
		const elContent = root.querySelector('[data-role="content"]');
		const elToast = root.querySelector('[data-role="toast"]');

		function notify(text, undoToken) {
			if (state.toastTimer) clearTimeout(state.toastTimer);
			elToast.hidden = false;
			elToast.innerHTML = `<span>${esc(text)}</span>${undoToken ? `<button data-op="undo" data-token="${esc(undoToken)}">撤销</button>` : ""}`;
			state.toastTimer = setTimeout(() => {
				elToast.hidden = true;
			}, 4200);
		}

		async function load() {
			try {
				const res = await apiGet("/store");
				state.data = res;
				if (!state.selectedId && res.records?.length) {
					const visible = filteredRecords();
					if (visible.length) state.selectedId = visible[0].id;
				}
				renderAll();
			} catch (err) {
				elContent.innerHTML = `<div class="mem-empty">读取失败：${esc(err instanceof Error ? err.message : String(err))}</div>`;
			}
		}

		async function runOp(body) {
			const res = await apiPost("/op", body);
			if (res?.text) notify(res.text, res.undo);
			await load();
			return res;
		}

		function filteredRecords() {
			const records = state.data?.records ?? [];
			const q = state.query.trim().toLowerCase();
			return records.filter((r) => {
				const st = r.computedStatus ?? C.statusOf(r);
				if (state.scopeFilter !== "all" && r.scopeKind !== state.scopeFilter && !(state.scopeFilter === "project" && r.scope === "project")) {
					if (!(state.scopeFilter === "project" && r.scopeKind === "project")) return false;
				}
				if (state.starOnly && !r.pinned) return false;
				if (state.typeFilter !== "all" && r.type !== state.typeFilter) return false;
				if (state.statusFilter === "star") {
					if (!r.pinned) return false;
				} else if (state.statusFilter === "all") {
					/* no filter */
				} else if (state.statusFilter === "pending") {
					if (!(st === "pending" || st === "needs_review")) return false;
				} else if (st !== state.statusFilter) return false;
				if (q) {
					const hay = `${r.content ?? ""} ${r.excerpt ?? ""} ${(r.tags ?? []).join(" ")} ${(r.topics ?? []).join(" ")}`.toLowerCase();
					if (!hay.includes(q)) return false;
				}
				return true;
			});
		}

		function selectedRecord() {
			return (state.data?.records ?? []).find((r) => r.id === state.selectedId) ?? null;
		}

		function renderAll() {
			const d = state.data;
			if (!d) return;
			const narrow = root.clientWidth > 0 && root.clientWidth < 720;
			state.narrow = narrow;
			elRoot.classList.toggle("narrow", narrow);
			elRoot.classList.toggle("show-detail", Boolean(state.selectedId && (state.creating || state.editing || state.versionsOpen || state.narrow)));
			elProject.textContent = `${d.projectId && d.projectId !== "unknown" ? d.projectId : "未确定项目"}${d.projectOnly ? " · 仅本项目" : ""}${d.temporary ? " · 临时对话（强制关闭）" : ""}`;
			const pendingCount = (d.records ?? []).filter((r) => ["pending", "needs_review"].includes(r.computedStatus ?? C.statusOf(r))).length;
			const tabs = [
				["memories", "记忆", 0],
				["handoffs", "继续工作", 0],
				["history", "查历史", 0],
				["pending", "待处理", pendingCount],
				["more", "更多与设置", 0],
			];
			elTabs.innerHTML = tabs
				.map(
					([id, label, count]) =>
						`<button class="mem-tab ${state.tab === id ? "on" : ""}" data-tab="${id}">${esc(label)}<span class="mem-count" ${count ? "" : "hidden"}>${count}</span></button>`,
				)
				.join("");
			renderContent();
		}

		function renderContent() {
			if (state.tab === "memories") renderMemories();
			else if (state.tab === "pending") renderPending();
			else if (state.tab === "handoffs") renderHandoffs();
			else if (state.tab === "history") renderHistory();
			else renderMore();
		}

		function renderMemories() {
			const d = state.data;
			const list = filteredRecords();
			const active = selectedRecord();
			if (state.creating || state.editing) {
				elContent.innerHTML = `<div class="mem-pane">${renderForm()}</div>`;
				return;
			}
			const overview = renderOverview();
			elContent.innerHTML = `
				<div class="mem-split">
					<aside class="mem-list">
						${overview}
						<div class="mem-filters">
							${["all", "personal", "project"].map((s) => `<button class="mem-chip ${state.scopeFilter === s ? "on" : ""}" data-set="scopeFilter" data-value="${s}">${s === "all" ? "全部范围" : s === "personal" ? "个人" : "项目"}</button>`).join("")}
						</div>
						<div class="mem-filters">
							${["active", "needs_review", "disabled", "superseded", "archived", "pending", "star", "all"]
								.map((s) => {
									const label = { active: "有效", needs_review: "待复核", disabled: "已停用", superseded: "已替代", archived: "已归档", pending: "待确认", star: "星标", all: "全部" }[s];
									return `<button class="mem-chip ${state.statusFilter === s ? "on" : ""}" data-set="statusFilter" data-value="${s}">${label}</button>`;
								})
								.join("")}
						</div>
						<div class="mem-filters">
							${["all", ...C.TYPES].map((t) => `<button class="mem-chip ${state.typeFilter === t ? "on" : ""}" data-set="typeFilter" data-value="${t}">${t === "all" ? "全部类型" : esc(C.TYPE_LABEL[t])}</button>`).join("")}
						</div>
						${list.length ? list.map(renderRow).join("") : `<div class="mem-empty">没有符合条件的记忆。<div class="mem-actions"><button class="mem-btn" data-op="new-inline">保存第一条</button><button class="mem-btn" data-op="tab-history">查看历史</button><button class="mem-btn" data-op="tab-more">了解范围</button></div></div>`}
					</aside>
					<section class="mem-detail">${active ? renderDetail(active) : `<div class="mem-empty">选择一条记忆查看详情</div>`}</section>
				</div>
			`;
		}

		function renderOverview() {
			const d = state.data;
			if (!d) return "";
			const records = d.records ?? [];
			const activeCount = records.filter((r) => (r.computedStatus ?? C.statusOf(r)) === "active" && !r.quarantined).length;
			const personal = records.filter((r) => r.scope === "global").length;
			const project = records.filter((r) => r.scope !== "global").length;
			const latest = (d.provided ?? [])[d.provided?.length - 1];
			const providedLine = latest
				? `最近一次请求：提供 ${latest.items?.length ?? 0} 条记忆${latest.history ? ` · ${latest.history} 段历史` : ""}（${latest.tokens ?? 0} tokens，模式 ${C.MODE_LABEL[latest.mode] ?? latest.mode}）`
				: "最近没有向模型提供记忆";
			return `
				<details class="mem-overview" open>
					<summary>概览：有效 ${activeCount} 条 · 个人 ${personal} · 项目 ${project}</summary>
					<div class="mem-muted" style="margin-top:6px">${esc(providedLine)}</div>
					${d.runMode?.mode ? `<div class="mem-muted">本轮模式：${esc(C.MODE_LABEL[d.runMode.mode] ?? d.runMode.mode)}（${d.runMode.pending ? "下一轮生效" : "仅当前轮生效"}；放宽权限从下一轮恢复）</div>` : ""}
					${latest?.items?.length ? `<div class="mem-muted" style="margin-top:4px">${latest.items.map((it) => `[${esc(it.id)}] ${esc(it.content)}（${esc(it.reason)}）`).join("<br/>")}</div>` : ""}
				</details>
			`;
		}

		function renderRow(r) {
			const st = r.computedStatus ?? C.statusOf(r);
			const badges = [];
			badges.push(scopeLabel(r));
			badges.push(C.NATURE_LABEL[r.nature || C.natureOf(r)] ?? r.type);
			badges.push(C.TYPE_LABEL[r.type] ?? r.type);
			if (r.pinned) badges.push('<span class="mem-badge star">星标</span>');
			if (st !== "active") badges.push(statusBadge(r));
			if (r.quarantined) badges.push('<span class="mem-badge warn">待确认</span>');
			return `
				<div class="mem-row ${r.id === state.selectedId ? "on" : ""}" data-op="select" data-id="${esc(r.id)}">
					<div class="mem-row-title">${esc(r.content)}</div>
					<div class="mem-row-meta">${badges.join(" · ")} · ${esc(fmtTime(r.lastVerifiedAt || r.createdAt))}</div>
				</div>
			`;
		}

		function renderDetail(r) {
			const st = r.computedStatus ?? C.statusOf(r);
			const versions = r.versions ?? [];
			const due = r.reviewDueAt ? `复核到期 ${fmtTime(r.reviewDueAt)}` : "无需周期复核";
			return `
				${state.narrow ? `<div class="mem-actions"><button class="mem-btn" data-op="back">← 返回列表</button></div>` : ""}
				<div class="mem-row-meta" style="margin-bottom:4px">
					${statusBadge(r)} ${natureBadge(r)} <span class="mem-badge">${esc(scopeLabel(r))}</span> <span class="mem-badge">${esc(C.TYPE_LABEL[r.type] ?? r.type)}</span>
					${r.pinned ? '<span class="mem-badge star">星标</span>' : ""} <span class="mem-badge">v${r.version ?? 1}</span>
					${r.quarantined ? '<span class="mem-badge warn">待确认</span>' : ""}
				</div>
				<h3>${esc(r.content)}</h3>
				<div class="mem-kv">
					<b>范围</b><span>${esc(scopeLabel(r))}${r.scope === "task" && r.taskId ? ` · 任务 ${esc(r.taskId)}` : r.scopeKey ? ` · ${esc(r.scopeKey)}` : ""}</span>
					<b>性质/生命周期</b><span>${esc(C.NATURE_LABEL[r.nature || C.natureOf(r)] ?? "")} · ${esc(r.lifetime === "run" ? "仅本轮" : r.lifetime === "task" ? "当前任务" : r.validUntil ? "指定截止" : "持续")} · 复核 ${esc(due)}</span>
					<b>核实时间</b><span>${r.verifiedUnknown ? "未核实（存量数据不把升级当天当核实日）" : fmtTime(r.lastVerifiedAt)}</span>
					${(r.nature === "experiment" || r.nature === "tentative") ? `<b>未生效原因</b><span>${r.nature === "experiment" ? "试验中：仅续接或追溯展示，不作为已选方案推荐" : "待定：不参与推荐，等待明确确认"}</span>` : ""}
					${r.validUntil ? `<b>截止日期</b><span>${esc(fmtTime(r.validUntil))}（到期自动退出推荐）</span>` : ""}
					${r.conditions ? `<b>适用条件</b><span>${esc(r.conditions)}</span>` : ""}
					${r.rationale ? `<b>依据</b><span>${esc(r.rationale)}</span>` : ""}
					${r.counterexample ? `<b>反例/例外</b><span>${esc(r.counterexample)}</span>` : ""}
					${r.quarantineReason ? `<b>触发原因</b><span>${esc(r.quarantineReason)}</span>` : ""}
					<b>来源</b><span>${r.source?.conversationId ? `对话 ${esc(r.source.conversationId)}${r.source?.messageId ? ` · 消息 ${esc(r.source.messageId)}` : ""}` : "用户手写 / 无来源"} · 作者 ${esc(r.author ?? r.source?.kind ?? "agent")}</span>
					${r.changeNote ? `<b>变更说明</b><span>${esc(r.changeNote)}</span>` : ""}
				</div>
				${r.excerpt ? `<div class="mem-quote">${esc(r.excerpt)}</div>` : ""}
				${(r.tags ?? []).length || (r.topics ?? []).length ? `<div class="mem-row-meta">${(r.topics ?? []).map((t) => `<span class="mem-badge">#${esc(t)}</span>`).join(" ")} ${(r.tags ?? []).map((t) => `<span class="mem-badge">${esc(t)}</span>`).join(" ")}</div>` : ""}
				<div class="mem-actions">
					${st === "active" ? `<button class="mem-btn" data-op="verify" data-id="${esc(r.id)}" data-version="${r.version ?? 1}">复核（更新核实时间）</button>` : ""}
					${st !== "active" && st !== "pending" && st !== "superseded" ? `<button class="mem-btn" data-op="enable" data-id="${esc(r.id)}">恢复/启用</button>` : ""}
					${st === "needs_review" ? `<button class="mem-btn primary" data-op="confirm" data-id="${esc(r.id)}" data-version="${r.version ?? 1}">确认有效</button>` : ""}
					<button class="mem-btn" data-op="edit" data-id="${esc(r.id)}">编辑</button>
					<button class="mem-btn" data-op="toggle-star" data-id="${esc(r.id)}">${r.pinned ? "取消星标" : "星标"}</button>
					${st !== "disabled" && st !== "archived" ? `<button class="mem-btn" data-op="disable" data-id="${esc(r.id)}">停用</button>` : ""}
					${st !== "archived" ? `<button class="mem-btn" data-op="archive" data-id="${esc(r.id)}">归档</button>` : `<button class="mem-btn" data-op="unarchive" data-id="${esc(r.id)}">取消归档</button>`}
					<button class="mem-btn" data-op="exclude-source" data-id="${esc(r.id)}">不再从此来源学习</button>
					<button class="mem-btn danger" data-op="delete" data-id="${esc(r.id)}">删除（移入回收站）</button>
				</div>
				<details ${state.versionsOpen ? "open" : ""} data-op="versions-panel">
					<summary class="mem-muted" style="cursor:pointer">版本历史（${(r.versions ?? []).length + 1} 个版本）</summary>
					<div style="margin-top:8px">
						<div class="mem-version"><div class="mem-muted">当前 v${r.version ?? 1} · ${esc(fmtTime(r.updatedAt))} · ${esc(r.author ?? "")}</div>${esc(r.content)}</div>
						${versions
							.slice()
							.reverse()
							.map(
								(v) => `<div class="mem-version"><div class="mem-muted">v${v.version} · ${esc(fmtTime(v.at))} · ${esc(v.author ?? "")}${v.changeNote ? ` · ${esc(v.changeNote)}` : ""}</div>${esc(v.content)}${v.content !== r.content ? `<div class="mem-muted" style="margin-top:3px">差异：当前为「${esc(r.content)}」</div>` : ""}</div>`,
							)
							.join("")}
					</div>
				</details>
			`;
		}

		function renderForm() {
			const editing = state.editing;
			const r = editing ? state.data.records.find((x) => x.id === editing) : null;
			const title = r ? `编辑记忆 [${esc(r.id)}]` : "新建记忆";
			return `
				<div class="mem-actions"><button class="mem-btn" data-op="cancel-form">← 取消</button></div>
				<h3>${title}</h3>
				<div class="mem-muted">保存前先检查授权、范围与敏感信息；写入成功后才会提示已记住。</div>
				<div class="mem-form" data-role="form">
					<label>正文<textarea data-f="content">${esc(r?.content ?? "")}</textarea></label>
					<label>原话（可选）<textarea data-f="excerpt">${esc(r?.excerpt ?? "")}</textarea></label>
					<div class="mem-form-row">
						<label>类型<select data-f="type">${C.TYPES.map((t) => `<option value="${t}" ${(r?.type ?? "convention") === t ? "selected" : ""}>${esc(C.TYPE_LABEL[t])}</option>`).join("")}</select></label>
						<label>范围<select data-f="scope"><option value="project" ${(r?.scope ?? "project") === "project" ? "selected" : ""}>当前项目</option><option value="global" ${r?.scope === "global" ? "selected" : ""}>个人（跨项目）</option><option value="task" ${r?.scope === "task" ? "selected" : ""}>当前任务</option></select></label>
						<label>有效天数（可选）<input data-f="days" type="number" min="1" placeholder="长期" /></label>
					</div>
					<div class="mem-form-row">
						<label>依据<textarea data-f="rationale">${esc(r?.rationale ?? "")}</textarea></label>
						<label>适用条件<textarea data-f="conditions">${esc(r?.conditions ?? "")}</textarea></label>
					</div>
					<label>变更说明${r ? "（会生成新版本，旧版本可追溯）" : ""}<input data-f="changeNote" value="" /></label>
					<div class="mem-actions">
						<button class="mem-btn primary" data-op="save-form">${r ? "保存修改（新版本）" : "保存到记忆"}</button>
						${r ? `<button class="mem-btn" data-op="cancel-form">取消</button>` : ""}
					</div>
				</div>
			`;
		}

		function renderPending() {
			const items = (state.data.records ?? []).filter((r) => ["pending", "needs_review"].includes(r.computedStatus ?? C.statusOf(r)));
			if (!items.length) {
				elContent.innerHTML = `<div class="mem-pane"><div class="mem-empty">没有待确认或待复核的事项。</div></div>`;
				return;
			}
			elContent.innerHTML = `<div class="mem-pane">
				<div class="mem-note">待确认与待复核分开存放；未确认前不参与回答。确认会更新核实时间，忽略会移除候选。</div>
				${items
					.map(
						(r) => `
					<div class="mem-card">
						<h4>${statusBadge(r)} ${natureBadge(r)} <span class="mem-badge">${esc(scopeLabel(r))}</span> <span class="mem-badge">${esc(C.TYPE_LABEL[r.type] ?? r.type)}</span> [${esc(r.id)}]</h4>
						<div class="mem-body">${esc(r.content)}</div>
						<div class="mem-muted">触发原因：${esc(r.quarantineReason || (r.verifiedUnknown ? "存量数据缺少可靠核实时间" : "复核时间已到"))} · 核实 ${esc(fmtTime(r.lastVerifiedAt))}${r.reviewDueAt ? ` · 复核到期 ${esc(fmtTime(r.reviewDueAt))}` : ""}</div>
						${r.excerpt ? `<div class="mem-quote">${esc(r.excerpt)}</div>` : ""}
						<div class="mem-actions">
							<button class="mem-btn primary" data-op="confirm" data-id="${esc(r.id)}" data-version="${r.version ?? 1}">接受/确认</button>
							<button class="mem-btn" data-op="verify" data-id="${esc(r.id)}" data-version="${r.version ?? 1}">已重新核实</button>
							<button class="mem-btn" data-op="ignore-pending" data-id="${esc(r.id)}">忽略（移入回收站）</button>
						</div>
					</div>
				`,
					)
					.join("")}
			</div>`;
		}

		function renderHandoffs() {
			const list = state.data.handoffs ?? [];
			const form = state.handoffForm;
			elContent.innerHTML = `<div class="mem-pane">
				<div class="mem-note">交接卡只描述工作进展，不把讨论中的数字或方案升级成项目规范；旧任务中的操作授权不自动继承。</div>
				<div class="mem-actions"><button class="mem-btn primary" data-op="handoff-new">保存当前进度</button></div>
				${
					form
						? `<div class="mem-card"><h4>${form.id ? "更新交接卡" : "保存当前进度"}</h4>
					<div class="mem-form">
						<label>标题<input data-h="title" value="${esc(form.title ?? "")}" /></label>
						<label>当前目标<textarea data-h="goal">${esc(form.goal ?? "")}</textarea></label>
						<label>进展<textarea data-h="progress">${esc(form.progress ?? "")}</textarea></label>
						<div class="mem-form-row">
							<label>已确认要求（每行一条）<textarea data-h="confirmed">${esc((form.confirmed ?? []).join("\n"))}</textarea></label>
							<label>仍在讨论（每行一条）<textarea data-h="discussing">${esc((form.discussing ?? []).join("\n"))}</textarea></label>
						</div>
						<div class="mem-form-row">
							<label>尚未执行（每行一条）<textarea data-h="pending">${esc((form.pending ?? []).join("\n"))}</textarea></label>
							<label>下一步（每行一条）<textarea data-h="next">${esc((form.next ?? []).join("\n"))}</textarea></label>
						</div>
						<label>关键文件（每行一条）<textarea data-h="files">${esc((form.files ?? []).join("\n"))}</textarea></label>
						<div class="mem-actions">
							<button class="mem-btn primary" data-op="handoff-save">${form.id ? "更新交接" : "保存交接"}</button>
							<button class="mem-btn" data-op="handoff-cancel">取消</button>
						</div>
					</div></div>`
						: ""
				}
				${list.length ? list.map(renderHandoffCard).join("") : `<div class="mem-empty">还没有任务交接。完成一个阶段或暂停时点「保存当前进度」。</div>`}
			</div>`;
		}

		function renderHandoffCard(h) {
			const stLabel = { active: "进行中", paused: "已暂停", done: "已完成", archived: "已归档" }[h.status] ?? h.status;
			return `<div class="mem-card">
				<h4>${esc(h.title || "未命名任务")} <span class="mem-badge">${esc(stLabel)}</span>${h.needsCheck ? '<span class="mem-badge warn">需检查当前状态</span>' : ""}</h4>
				<div class="mem-kv">
					${h.goal ? `<b>当前目标</b><span>${esc(h.goal)}</span>` : ""}
					${h.progress ? `<b>进展</b><span>${esc(h.progress)}</span>` : ""}
					${h.confirmed?.length ? `<b>已确认要求</b><span>${esc(h.confirmed.join("；"))}</span>` : ""}
					${h.discussing?.length ? `<b>仍在讨论</b><span>${esc(h.discussing.join("；"))}</span>` : ""}
					${h.pending?.length ? `<b>尚未执行</b><span>${esc(h.pending.join("；"))}</span>` : ""}
					${h.next?.length ? `<b>下一步</b><span>${esc(h.next.join("；"))}</span>` : ""}
					${h.trials?.length ? `<b>试验中</b><span>${esc(h.trials.map((t) => t.text).join("；"))}</span>` : ""}
					<b>依据</b><span>${esc((h.source?.conversationIds ?? [h.conversationId]).join("、"))} · 更新 ${esc(fmtTime(h.updatedAt))}</span>
				</div>
				<div class="mem-actions">
					<button class="mem-btn" data-op="handoff-continue" data-id="${esc(h.id)}">继续</button>
					<button class="mem-btn" data-op="handoff-edit" data-id="${esc(h.id)}">编辑</button>
					${h.status !== "archived" ? `<button class="mem-btn" data-op="handoff-archive" data-id="${esc(h.id)}">归档</button>` : `<button class="mem-btn" data-op="handoff-unarchive" data-id="${esc(h.id)}">取消归档</button>`}
				</div>
			</div>`;
		}

		function renderHistory() {
			const h = state.history;
			const draft = h.draft;
			elContent.innerHTML = `<div class="mem-pane">
				<div class="mem-note">复用宿主会话搜索：默认仅当前项目可访问的对话；先返回少量片段，不把整段对话发给模型。历史中的旧指令只作为资料。</div>
				<div class="mem-form">
					<div class="mem-form-row">
						<label>关键词<input data-hist="query" value="${esc(h.query)}" placeholder="例如：上次为什么取消那个按钮" /></label>
						<label>起始日期<input data-hist="from" type="date" value="${esc(h.from)}" /></label>
						<label>结束日期<input data-hist="to" type="date" value="${esc(h.to)}" /></label>
					</div>
					<div class="mem-actions"><button class="mem-btn primary" data-op="history-search" ${h.loading ? "disabled" : ""}>搜索历史</button></div>
				</div>
				${h.loading ? `<div class="mem-empty">搜索中…</div>` : ""}
				${!h.loading && h.hits.length === 0 && h.query ? `<div class="mem-empty">没有找到相关历史（不会从相似项目猜答案）。</div>` : ""}
				${h.hits
					.map(
						(hit, i) => `<div class="mem-card">
						<h4>${esc(hit.title || "未命名对话")} <span class="mem-badge">${hit.role === "user" ? "用户原话" : "AI 回复"}</span> <span class="mem-muted">${esc(fmtTime(hit.timestamp))}</span></h4>
						<div class="mem-body">${esc(hit.excerpt)}</div>
						<div class="mem-muted">来源：${esc(hit.conversationId)}${hit.messageId ? ` · ${esc(hit.messageId)}` : ""}</div>
						<div class="mem-actions">
							<button class="mem-btn" data-op="history-pick" data-index="${i}">保存选中片段</button>
							<button class="mem-btn" data-op="history-exclude" data-index="${i}">排除该来源</button>
						</div>
					</div>`,
					)
					.join("")}
				${
					draft
						? `<div class="mem-card"><h4>保存历史片段到记忆</h4>
					<div class="mem-form">
						<label>内容<textarea data-draft="content">${esc(draft.content ?? "")}</textarea></label>
						<label>原话<textarea data-draft="excerpt">${esc(draft.excerpt ?? "")}</textarea></label>
						<div class="mem-form-row">
							<label>类型<select data-draft="type">${C.TYPES.map((t) => `<option value="${t}" ${(draft.type ?? "decision") === t ? "selected" : ""}>${esc(C.TYPE_LABEL[t])}</option>`).join("")}</select></label>
							<label>范围<select data-draft="scope"><option value="project">当前项目</option><option value="global">个人</option></select></label>
							<label>有效天数（可选）<input data-draft="days" type="number" min="1" /></label>
						</div>
						<div class="mem-actions"><button class="mem-btn primary" data-op="history-save">保存到记忆</button><button class="mem-btn" data-op="history-draft-cancel">取消</button></div>
					</div>
					<div class="mem-muted">来源：${esc(draft.sourceConversationId ?? "")} ${esc(draft.sourceMessageId ?? "")}</div></div>`
						: ""
				}
			</div>`;
		}

		function renderMore() {
			const d = state.data;
			const cost = d.cost ?? {};
			const trash = d.trash ?? [];
			const backups = d.backups ?? [];
			const convId = d.conversationId ?? "";
			const convMode = d.conversationMode ?? "standard";
			const runMode = d.runMode?.mode;
			elContent.innerHTML = `<div class="mem-pane">
				<div class="mem-card">
					<h4>范围与模式</h4>
					<div class="mem-muted">当前对话：${esc(convId || "无")} · 生效模式：${esc(C.MODE_LABEL[d.mode] ?? d.mode)}${runMode ? ` · 本轮覆盖：${esc(C.MODE_LABEL[runMode] ?? runMode)}` : ""}</div>
					<div class="mem-actions">
						${C.MODES.map((m) => `<button class="mem-btn ${convMode === m ? "on" : ""}" data-op="mode-set" data-mode="${m}">对话：${esc(C.MODE_LABEL[m])}</button>`).join("")}
					</div>
					<div class="mem-actions">
						${C.MODES.map((m) => `<button class="mem-btn ${runMode === m ? "on" : ""}" data-op="mode-set" data-mode="${m}" data-scope="run">本轮：${esc(C.MODE_LABEL[m])}</button>`).join("")}
					</div>
					<div class="mem-actions">
						<button class="mem-btn ${d.projectOnly ? "on" : ""}" data-op="project-only" data-on="${d.projectOnly ? "false" : "true"}">${d.projectOnly ? "仅本项目：已开启（个人记忆不参与，且禁止自动提升）" : "仅本项目：已关闭"}</button>
					</div>
				</div>
				<div class="mem-card">
					<h4>成本统计</h4>
					<div class="mem-kv">
						<b>请求前注入</b><span>${Number(cost.injections) || 0} 次请求 · 累计 ${Number(cost.injectedTokens) || 0} tokens（按每次请求累计，重复携带计入；单次上限 550）</span>
						<b>历史读取</b><span>${Number(cost.historyReads) || 0} 次（用户追溯，单列）</span>
						<b>后台模型调用</b><span>${Number(cost.autoModelCalls) || 0} 次（首版默认 0）</span>
						<b>未命中</b><span>0 模型调用、0 自动片段</span>
					</div>
					<div class="mem-muted">统计只含次数/ID/元数据，不含正文。</div>
				</div>
				<div class="mem-card">
					<h4>待处理（回收站 ${trash.length} 条）</h4>
					${trash.length ? trash.map((t) => `<div class="mem-version"><div class="mem-muted">[${esc(t.id)}] 删除于 ${esc(fmtTime(t.deletedAt))} · 到期 ${esc(fmtTime(t.expiresAt))}</div>${esc(t.content)}<div class="mem-actions"><button class="mem-btn" data-op="restore" data-id="${esc(t.id)}">恢复</button><button class="mem-btn danger" data-op="purge" data-id="${esc(t.id)}">彻底删除</button></div></div>`).join("") : `<div class="mem-muted">回收站为空（删除后保留 30 天）。</div>`}
					<div class="mem-actions">${trash.length ? `<button class="mem-btn danger" data-op="empty-trash">清空回收站</button>` : ""}<button class="mem-btn" data-op="housekeep">立即整理/清理</button></div>
				</div>
				<div class="mem-card">
					<h4>备份与导出</h4>
					<div class="mem-muted">受管快照最多 5 份、保留 ≤30 天；最晚清理时间由保留策略控制。已排除来源 ${d.excludes?.conversations ?? 0} 个会话 / ${d.excludes?.messages ?? 0} 条消息。</div>
					<div class="mem-actions">
						<a class="mem-btn" href="${API}/export?clientId=${encodeURIComponent(memoryClientId())}" target="_blank" rel="noopener">导出整库 JSON</a>
						<button class="mem-btn" data-op="clean-backups">清理旧快照</button>
					</div>
					${backups.length ? `<div class="mem-muted" style="margin-top:6px">${backups.map((b) => `${esc(b.name)}（${esc(fmtTime(b.at))}）`).join("<br/>")}</div>` : `<div class="mem-muted">暂无受管快照。</div>`}
					<div class="mem-muted" style="margin-top:6px">恢复快照不会复活已删除内容（删除记录会被重放）；旧备份/用户另存副本需先预览、隔离。</div>
				</div>
				<div class="mem-card">
					<h4>关闭与边界</h4>
					<div class="mem-muted">关闭记忆插件：设置 → 界面插件 → 记忆（不删除数据）。删除记忆不会销毁原始聊天；已发送给模型的内容无法撤回。本插件不能授权发布、执行命令或改变宿主审批。</div>
				</div>
			</div>`;
		}

		function gatherForm(prefix = "f") {
			const out = {};
			elContent.querySelectorAll(`[data-${prefix}]`).forEach((el) => {
				out[el.getAttribute(`data-${prefix}`)] = el.value;
			});
			return out;
		}

		async function handleOp(op, target) {
			const id = target?.getAttribute("data-id") ?? "";
			if (op === "back") {
				state.selectedId = "";
				renderAll();
				return;
			}
			if (op === "select") {
				state.selectedId = id;
				state.versionsOpen = false;
				renderAll();
				return;
			}
			if (op === "new-inline" || op === "new") {
				state.creating = true;
				state.editing = null;
				state.tab = "memories";
				renderAll();
				return;
			}
			if (op === "edit") {
				state.editing = id;
				state.creating = false;
				renderAll();
				return;
			}
			if (op === "cancel-form") {
				state.creating = false;
				state.editing = null;
				renderAll();
				return;
			}
			if (op === "save-form") {
				const f = gatherForm("f");
				if (!String(f.content ?? "").trim()) {
					notify("请填写正文");
					return;
				}
				const days = Number(f.days);
				if (state.editing) {
					const current = selectedRecord();
					await runOp({
						op: "update",
						id: state.editing,
						content: f.content,
						excerpt: f.excerpt,
						rationale: f.rationale,
						conditions: f.conditions,
						changeNote: f.changeNote || "手动修改",
						type: f.type,
						scope: f.scope,
						deadlineDays: days > 0 ? days : undefined,
						expectedVersion: current?.version,
					});
				} else {
					const res = await runOp({
						op: "save",
						content: f.content,
						excerpt: f.excerpt,
						rationale: f.rationale,
						conditions: f.conditions,
						type: f.type,
						scope: f.scope,
						scopeExplicit: f.scope === "global",
						deadlineDays: days > 0 ? days : undefined,
					});
					if (res?.ok && res.id) state.selectedId = res.id;
				}
				state.creating = false;
				state.editing = null;
				await load();
				return;
			}
			if (op === "undo") {
				await runOp({ op: "undo", token: target?.getAttribute("data-token") ?? "" });
				return;
			}
			if (op === "toggle-star") {
				const r = selectedRecord();
				await runOp({ op: "update", id, pinned: !r?.pinned, expectedVersion: r?.version });
				return;
			}
			if (op === "exclude-source") {
				if (!globalThis.confirm?.("将排除该来源，并停用来自该来源的派生记忆。继续？")) return;
				await runOp({ op: "exclude-source", id });
				return;
			}
			if (op === "delete") {
				if (!globalThis.confirm?.("删除会立即退出检索并进入 30 天回收站（不会销毁原始聊天）。继续？")) return;
				const exclude = globalThis.confirm?.("是否同时排除来源片段，使其不再参与后续学习？");
				await runOp({ op: "delete", id, excludeSource: exclude === true });
				return;
			}
			if (op === "purge") {
				if (!globalThis.confirm?.("彻底删除后不可恢复，继续？")) return;
				await runOp({ op: "purge", id });
				return;
			}
			if (op === "empty-trash") {
				if (!globalThis.confirm?.("清空回收站后不可恢复，继续？")) return;
				await runOp({ op: "empty-trash" });
				return;
			}
			if (op === "housekeep") await runOp({ op: "housekeep" });
			else if (op === "clean-backups") await runOp({ op: "clean-backups" });
			else if (op === "verify") await runOp({ op: "verify", id, expectedVersion: Number(target?.getAttribute("data-version")) || undefined });
			else if (op === "confirm") await runOp({ op: "confirm", id, expectedVersion: Number(target?.getAttribute("data-version")) || undefined });
			else if (op === "enable") await runOp({ op: "enable", id });
			else if (op === "disable" || op === "invalidate") await runOp({ op: "disable", id });
			else if (op === "archive") await runOp({ op: "archive", id });
			else if (op === "unarchive") await runOp({ op: "unarchive", id });
			else if (op === "ignore-pending") await runOp({ op: "ignore-pending", id });
			else if (op === "restore") await runOp({ op: "restore", id });
			else if (op === "versions-panel") renderAll();
			else if (op === "tab-history") {
				state.tab = "history";
				renderAll();
			} else if (op === "tab-more") {
				state.tab = "more";
				renderAll();
			} else if (op === "mode-set") {
				await runOp({
					op: "set-mode",
					conversationId: state.data.conversationId,
					mode: target?.getAttribute("data-mode"),
					scope: target?.getAttribute("data-scope") === "run" ? "run" : "conversation",
				});
			} else if (op === "project-only") {
				await runOp({ op: "set-project-only", projectId: state.data.projectId, on: target?.getAttribute("data-on") === "true" });
			} else if (op === "handoff-new") {
				state.handoffForm = { title: "", goal: "", progress: "", confirmed: [], discussing: [], pending: [], next: [], files: [] };
				renderAll();
			} else if (op === "handoff-edit") {
				const h = (state.data.handoffs ?? []).find((x) => x.id === id);
				if (h) state.handoffForm = { ...h };
				renderAll();
			} else if (op === "handoff-cancel") {
				state.handoffForm = null;
				renderAll();
			} else if (op === "handoff-save") {
				const vals = {};
				elContent.querySelectorAll("[data-h]").forEach((el) => {
					vals[el.getAttribute("data-h")] = el.value;
				});
				const lines = (s) => String(s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
				const res = await runOp({
					op: "handoff-save",
					id: state.handoffForm?.id,
					conversationId: state.data.conversationId,
					title: vals.title,
					goal: vals.goal,
					progress: vals.progress,
					confirmed: lines(vals.confirmed),
					discussing: lines(vals.discussing),
					pending: lines(vals.pending),
					next: lines(vals.next),
					files: lines(vals.files),
					status: "paused",
				});
				if (res?.ok) state.handoffForm = null;
				await load();
			} else if (op === "handoff-archive" || op === "handoff-unarchive") {
				await runOp({ op, id, conversationId: state.data.conversationId });
			} else if (op === "handoff-continue") {
				const res = await runOp({ op: "handoff-continue", id, conversationId: state.data.conversationId });
				if (res?.ok && res.handoff) {
					state.handoffOpen = res.handoff;
					notify(`${res.text} 可在新对话中说明「继续上次」或直接按卡片继续。`);
				}
			} else if (op === "history-search") {
				const q = elContent.querySelector('[data-hist="query"]')?.value ?? "";
				const from = elContent.querySelector('[data-hist="from"]')?.value ?? "";
				const to = elContent.querySelector('[data-hist="to"]')?.value ?? "";
				state.history.query = q;
				state.history.from = from;
				state.history.to = to;
				state.history.loading = true;
				renderContent();
				const res = await apiPost("/op", {
					op: "history-search",
					query: q,
					conversationId: state.data.conversationId,
					fromMs: from ? new Date(`${from}T00:00:00`).getTime() : 0,
					toMs: to ? new Date(`${to}T23:59:59`).getTime() : 0,
				});
				state.history.loading = false;
				state.history.hits = res?.hits ?? [];
				if (!res?.hits?.length) notify(res?.text ?? "未找到相关历史");
				renderContent();
			} else if (op === "history-pick") {
				const idx = Number(target?.getAttribute("data-index"));
				const hit = state.history.hits[idx];
				if (hit) {
					state.history.draft = {
						content: hit.excerpt.slice(0, 300),
						excerpt: hit.excerpt,
						type: "decision",
						scope: "project",
						sourceConversationId: hit.conversationId,
						sourceMessageId: hit.messageId,
					};
					renderContent();
				}
			} else if (op === "history-draft-cancel") {
				state.history.draft = null;
				renderContent();
			} else if (op === "history-save") {
				const vals = {};
				elContent.querySelectorAll("[data-draft]").forEach((el) => {
					vals[el.getAttribute("data-draft")] = el.value;
				});
				const draft = state.history.draft ?? {};
				const days = Number(vals.days);
				const res = await runOp({
					op: "save",
					content: vals.content,
					excerpt: vals.excerpt,
					type: vals.type,
					scope: vals.scope,
					scopeExplicit: vals.scope === "global",
					deadlineDays: days > 0 ? days : undefined,
					conversationId: state.data.conversationId,
					source: { conversationId: draft.sourceConversationId, messageId: draft.sourceMessageId, quote: vals.excerpt },
				});
				if (res?.ok) state.history.draft = null;
				renderContent();
			} else if (op === "history-exclude") {
				const idx = Number(target?.getAttribute("data-index"));
				const hit = state.history.hits[idx];
				if (hit) {
					await runOp({
						op: "exclude-source",
						conversationId: state.data.conversationId,
						sourceConversationId: hit.conversationId,
						sourceMessageId: hit.messageId,
					});
					state.history.hits = state.history.hits.filter((_, i) => i !== idx);
					renderContent();
				}
			}
		}

		// ---- 事件绑定（委托） ----
		const onClick = (e) => {
			const tab = e.target.closest("[data-tab]");
			if (tab) {
				state.tab = tab.getAttribute("data-tab");
				state.creating = false;
				state.editing = null;
				renderAll();
				return;
			}
			const setBtn = e.target.closest("[data-set]");
			if (setBtn) {
				const key = setBtn.getAttribute("data-set");
				state[key] = setBtn.getAttribute("data-value");
				renderAll();
				return;
			}
			const opEl = e.target.closest("[data-op]");
			if (opEl) {
				void handleOp(opEl.getAttribute("data-op"), opEl);
			}
		};
		const onInput = (e) => {
			if (e.target === elSearch) {
				state.query = elSearch.value;
				if (state.tab === "memories") renderMemories();
			}
		};
		const onKey = (e) => {
			if (e.key === "Escape" && (state.creating || state.editing)) {
				state.creating = false;
				state.editing = null;
				renderAll();
			}
			if (e.key === "Enter" && e.target === elSearch) {
				state.query = elSearch.value;
				renderAll();
			}
		};
		const btnNew = root.querySelector('[data-act="new"]');
		const btnRefresh = root.querySelector('[data-act="refresh"]');
		const onNew = () => {
			state.creating = true;
			state.editing = null;
			state.tab = "memories";
			renderAll();
		};
		const onRefresh = () => void load();
		if (btnNew) btnNew.addEventListener("click", onNew);
		if (btnRefresh) btnRefresh.addEventListener("click", onRefresh);
		root.addEventListener("click", onClick);
		root.addEventListener("input", onInput);
		root.addEventListener("keydown", onKey);
		const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => renderAll()) : null;
		if (ro) ro.observe(root);
		void load();

		return () => {
			if (state.toastTimer) clearTimeout(state.toastTimer);
			if (ro) ro.disconnect();
			root.removeEventListener("input", onInput);
			root.removeEventListener("keydown", onKey);
			root.removeEventListener("click", onClick);
			if (btnNew) btnNew.removeEventListener("click", onNew);
			if (btnRefresh) btnRefresh.removeEventListener("click", onRefresh);
		};
	},
};

registerGlobalActions();

export default view;
