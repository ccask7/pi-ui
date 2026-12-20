/**
 * memory · 纯逻辑层（服务端 index.mjs 与浏览器视图共用同一份，零依赖、不碰 fs）。
 *
 * V3 记忆模型：
 *   - 每条正式记忆回答四个问题：对谁适用（scope/scopeKey/taskId）、是什么（type）、
 *     还能否使用（status + 有效期 + 复核时间）、为什么相信它（source/author/依据/版本）。
 *   - 过期不再用"强度衰减"：按类型设复核时间（环境/端口 7 天、方法/坑/决定 30 天、
 *     偏好与约定默认持续），到期退出默认推荐但可追溯；明确截止日期到点自动失效。
 *   - 建议（quarantined / pending）与正式内容分开存放，未确认前不参与推荐。
 *   - 相关性/关键词只做本地筛选，不调用模型。
 */

/** 7 类记忆。类型决定复核周期与排序偏好，不决定生死。 */
export const TYPES = ["task", "pitfall", "decision", "convention", "fact", "glossary", "preference"];

export const TYPE_LABEL = {
	task: "任务",
	pitfall: "坑",
	decision: "决定",
	convention: "约定",
	fact: "事实",
	glossary: "术语",
	preference: "偏好",
};

/** 范围：global = 个人（跨项目），project = 当前项目，task = 当前任务。 */
export const SCOPES = ["global", "project", "task"];

/** 作用域展示名。 */
export const SCOPE_LABEL = { global: "个人", project: "项目", task: "任务" };

/** 记忆状态（正式）。待确认/隔离区单独用 quarantined 标记。 */
export const STATUS = {
	active: "active",
	needs_review: "needs_review",
	disabled: "disabled",
	superseded: "superseded",
	archived: "archived",
	expired: "expired",
};

export const STATUS_LABEL = {
	active: "有效",
	needs_review: "待复核",
	disabled: "已停用",
	superseded: "已替代",
	archived: "已归档",
	expired: "已失效",
	pending: "待确认",
};

/** 对话记忆模式（§5.1）。 */
export const MODES = ["standard", "explore", "readonly", "off"];
export const MODE_LABEL = {
	standard: "标准",
	explore: "探索",
	readonly: "仅读取",
	off: "关闭",
};

/** 复核周期（天）。0 = 默认持续（偏好/约定/术语/任务）。 */
export const REVIEW_DAYS = {
	fact: 7,
	pitfall: 30,
	decision: 30,
	convention: 0,
	preference: 0,
	glossary: 0,
	task: 0,
};

export const PREFERENCE_REVIEW_REMIND_DAYS = 90;
/** 任务交接/建议默认时间参数。 */
export const DAY_MS = 86_400_000;

/** V3.1 内容性质：生命周期由 nature 决定（type 仅用于展示与兼容）。 */
export const NATURES = [
	"experiment",
	"tentative",
	"env_fact",
	"method",
	"decision",
	"technical_fact",
	"fact",
	"constraint",
	"preference",
	"glossary",
	"exception",
	"unknown",
];
export const NATURE_LABEL = {
	experiment: "试验",
	tentative: "待定",
	env_fact: "环境事实",
	method: "技术方法",
	decision: "架构决定",
	technical_fact: "技术事实",
	fact: "事实",
	constraint: "明确约束",
	preference: "稳定偏好",
	glossary: "术语",
	exception: "项目例外",
	unknown: "未分类",
};
/** 各性质默认复核周期（天）；0 = 持续至撤销/截止；-1 = 无长期生效资格。 */
export const REVIEW_DAYS_BY_NATURE = {
	env_fact: 7,
	method: 30,
	decision: 30,
	technical_fact: 30,
	fact: 30,
	constraint: 0,
	preference: 0,
	glossary: 0,
	exception: 30,
	unknown: 30,
	experiment: -1,
	tentative: -1,
};
export function isRecommendableNature(nature) {
	return nature !== "experiment" && nature !== "tentative";
}

/** 根据正文与提示分类内容性质（本地规则，不调用模型）。 */
export function classifyNature(text, opts = {}) {
	const s = String(text ?? "");
	const type = opts.type;
	const env =
		/(端口|版本号?|路径|目录|地址|环境|依赖版本|工具版本|服务地址|localhost|127\.0\.0\.1|:\d{2,5}\b|\b(?:node|python|pnpm|npm|redis|mysql|postgres|sqlite)\s*v?\d+(?:\.\d+)*)/i.test(
			s,
		);
	if (/(简称|指的是|术语|别名|代号|黑话)/.test(s)) return "glossary";
	if (/(偏好|喜欢|风格|语气|回答.*(用|要|保持|简洁|简短|详细)|尽量简短|简洁回答|用中文|用英文|所有项目回答)/.test(s)) {
		return "preference";
	}
	if (env) return "env_fact";
	if (
		/(先试试|试试看|先试一下|先试试看|试验一下|试一下看看|实验一下|测试方案|试验方案|探索性|尝试一下|先试着)/.test(
			s,
		)
	) {
		return "experiment";
	}
	if (
		/(暂时|暂定|临时|阶段性|待定|后面再定|回头再定|以后再定|以后再说|后续?(?:可能)?(?:会)?(?:改|调整|变化)|只是(?:一个)?(?:测试|假设|猜测|想法|草稿)|假设|猜测)/.test(
			s,
		)
	) {
		return "tentative";
	}
	if (/(必须|务必|一律|统一|禁止|不要|提交前|迁移前|发布前|上线前|始终|长期|永久|以后都|约束|规范)/.test(s)) {
		return "constraint";
	}
	if (/(决定|选型|架构|选定|否决|取舍|最终方案|定了)/.test(s)) return "decision";
	if (
		/(有效期|保留期?|过期时间|持续\s*\d+\s*天|保留\s*\d+\s*天|(?:订单|用户登录|证书|会话|登录状态)[^。；;\n]{0,10}(?:超过|保留|持续|有效|过期|关闭)|价格|数量|限制|规则)/.test(
			s,
		)
	) {
		return "fact";
	}
	if (
		/(报错|失败|踩坑|坑|崩溃|挂了|排查|修复|解决|方法|方案|缓存|部署|重构|优化|实现|依赖|框架|库|接口|命令|脚本|构建|编译|流程|采用|改用|使用)/.test(
			s,
		)
	) {
		return "method";
	}
	if (/(报错|失败|踩坑|坑|崩溃|挂了)/.test(s) || type === "pitfall") return "method";
	if (type === "decision") return "decision";
	if (type === "preference") return "preference";
	if (type === "glossary") return "glossary";
	if (type === "fact") return "fact";
	return "unknown";
}

/** 记录性质：显式 nature 优先，否则从内容推断（旧数据/兼容）。 */
export function natureOf(rec) {
	const n = rec?.nature;
	if (NATURES.includes(n)) return n;
	return classifyNature(rec?.content ?? "", { type: rec?.type });
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
function isCjkCode(cp) {
	return (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff);
}

export function clampInt(v, min, max, fallback) {
	const n = Math.round(Number(v));
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

export function scopeKind(rec) {
	return rec?.scope === "global" ? "personal" : "project";
}

/** 记录此刻的有效强度（V3 只保留给旧界面/历史数据参考，不决定生命周期）。 */
export function effectiveStrength(rec, nowMs) {
	if (isUsable(rec, nowMs)) return 1;
	return 0;
}

/**
 * 分词：中文按两字滑窗、英文/数字按词（小写）。返回去重后的词条数组。
 */
export function tokenize(text) {
	const s = String(text ?? "").toLowerCase();
	const out = new Set();
	let buf = "";
	let run = "";
	const flushWord = () => {
		if (buf.length >= 2) out.add(buf);
		buf = "";
	};
	const flushRun = () => {
		if (!run) return;
		if (run.length === 1) out.add(run);
		else for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
		run = "";
	};
	for (const ch of s) {
		const cp = ch.codePointAt(0);
		if (isCjkCode(cp)) {
			flushWord();
			run += ch;
			continue;
		}
		flushRun();
		if ((cp >= 48 && cp <= 57) || (cp >= 97 && cp <= 122) || cp === 95) buf += ch;
		else flushWord();
	}
	flushWord();
	flushRun();
	return [...out];
}

/** 建倒排：term → 记录 id 列表，并保留 id → 记录映射（检索时不再重建）。 */
export function buildIndex(records) {
	const postings = new Map();
	const byId = new Map();
	const list = Array.isArray(records) ? records : [];
	for (const rec of list) {
		if (!rec || !rec.id) continue;
		byId.set(rec.id, rec);
		const terms = tokenize(
			`${rec.content ?? ""} ${rec.excerpt ?? ""} ${rec.conditions ?? ""} ${rec.rationale ?? ""} ${(rec.tags ?? []).join(" ")} ${(rec.topics ?? []).join(" ")}`,
		);
		for (const t of terms) {
			let bucket = postings.get(t);
			if (!bucket) postings.set(t, (bucket = []));
			bucket.push(rec.id);
		}
	}
	return { postings, byId, n: byId.size };
}

function idfOf(index, term) {
	const df = index.postings.get(term)?.length ?? 0;
	return Math.log(1 + (index.n || 1) / (df + 0.5));
}

/** 复核周期（天）：优先显式 nature，其次旧类型/兼容规则；不再把无法分类归入永久约定。 */
export function reviewDaysOf(rec) {
	if (rec && NATURES.includes(rec.nature)) {
		const days = REVIEW_DAYS_BY_NATURE[rec.nature];
		if (days === -1) return 0;
		if (Number.isFinite(days)) return days;
	}
	const custom = Number(rec?.reviewDays);
	if (Number.isFinite(custom) && custom >= 0) return custom;
	const inferred = natureOf(rec);
	const days = REVIEW_DAYS_BY_NATURE[inferred];
	if (days === -1) return 0;
	return Number.isFinite(days) ? days : 30;
}

export function isRecommendable(rec, nowMs = Date.now()) {
	if (!rec) return false;
	if (rec.quarantined === true) return false;
	if (rec.supersededBy) return false;
	if (!isRecommendableNature(natureOf(rec))) return false;
	return statusOf(rec, nowMs) === STATUS.active;
}

/** 复核到期时间（0 = 不需要复核 / 无可靠核实时间）。 */
export function reviewDueAt(rec) {
	const explicit = Number(rec?.reviewAt);
	if (Number.isFinite(explicit) && explicit > 0) return explicit;
	const days = reviewDaysOf(rec);
	if (!days) return 0;
	const base = Number(rec?.lastVerifiedAt) || 0;
	if (!base) return 0;
	return base + days * DAY_MS;
}

/** 是否超过明确截止日期。 */
export function isExpired(rec, nowMs = Date.now()) {
	if (!rec) return true;
	if (rec.status === STATUS.expired) return true;
	const until = Number(rec?.validUntil);
	return Number.isFinite(until) && until > 0 && until <= nowMs;
}

/** 是否到复核时间（含存量无可靠核实时间的记录：不把升级当天当核实日）。 */
export function isReviewDue(rec, nowMs = Date.now()) {
	if (!rec) return true;
	if (rec.verifiedUnknown === true) return true;
	const due = reviewDueAt(rec);
	return due > 0 && due <= nowMs;
}

/** 当前状态（显式状态优先，其次截止/复核派生）。 */
export function statusOf(rec, nowMs = Date.now()) {
	if (!rec) return STATUS.disabled;
	const s = rec.status;
	if (s === STATUS.archived || s === STATUS.disabled || s === STATUS.superseded || s === STATUS.expired) return s;
	if (isExpired(rec, nowMs)) return STATUS.expired;
	if (s === STATUS.needs_review) return STATUS.needs_review;
	if (isReviewDue(rec, nowMs)) return STATUS.needs_review;
	return STATUS.active;
}

/** 有效（可进入默认推荐）。 */
export function isUsable(rec, nowMs = Date.now()) {
	if (!rec) return false;
	if (rec.quarantined === true) return false;
	if (rec.supersededBy) return false;
	return statusOf(rec, nowMs) === STATUS.active;
}

/** 是否可被普通检索返回（有效 + 待复核；不含停用/替代/归档）。 */
export function isRetrievable(rec, nowMs = Date.now()) {
	if (!rec) return false;
	if (rec.quarantined === true) return false;
	if (rec.supersededBy) return false;
	const st = statusOf(rec, nowMs);
	return st === STATUS.active || st === STATUS.needs_review;
}

/** 旧接口兼容：作废/过期/停用/替代 = 不可用。 */
export function isInvalidated(rec, nowMs = Date.now()) {
	if (!rec) return true;
	if (rec.invalidated === true) return true;
	const st = statusOf(rec, nowMs);
	return st === STATUS.expired || st === STATUS.disabled || st === STATUS.superseded || st === STATUS.archived;
}

export function isVisible(rec, nowMs = Date.now()) {
	return isUsable(rec, nowMs);
}

/** 估算 token（中文按字、英文按 ~4 字符；保守留余量）。 */
export function estimateTokens(text) {
	const s = String(text ?? "");
	let cjk = 0;
	let other = 0;
	for (const ch of s) {
		if (CJK_RE.test(ch)) cjk += 1;
		else other += 1;
	}
	return cjk + Math.ceil(other / 3);
}

/** 关键差异 token：数字、路径、命令/引号内容、否定词。相似度不能裁定这些变化。 */
export function criticalTokens(text) {
	const s = String(text ?? "");
	const out = new Set();
	for (const m of s.matchAll(/-?\d+(?:\.\d+)?/g)) out.add(`num:${m[0]}`);
	for (const m of s.matchAll(/[A-Za-z]:[\\/][^\s，。；、"'`]+|(?:^|\s)(?:\.{0,2}\/)[^\s，。；、"'`]+/g))
		out.add(`path:${m[0].trim().toLowerCase().replace(/\\/g, "/")}`);
	for (const m of s.matchAll(/[`"“]([^`"”]+)[`"”]/g)) out.add(`lit:${m[1].toLowerCase()}`);
	for (const m of s.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z0-9_.@-]+\b/g)) out.add(`cmd:${m[0].toLowerCase()}`);
	// 英文命令/包名（npm/pnpm、apt/brew 等）变化不能被当作同一结论
	for (const m of s.matchAll(/\b[A-Za-z][A-Za-z0-9_]{1,}\b/g)) out.add(`w:${m[0].toLowerCase()}`);
	const neg = (s.match(/不要|不能|别|禁止|不再|无需|不用|never|don't|do not|not\s|no\s/gi) ?? []).length;
	out.add(`neg:${Math.min(3, neg)}`);
	return [...out].sort();
}

/** 两条结论是否在关键 token 上不同（不同则禁止合并）。 */
export function differsCritically(a, b) {
	const A = criticalTokens(a);
	const B = criticalTokens(b);
	if (A.length !== B.length) return true;
	for (let i = 0; i < A.length; i += 1) if (A[i] !== B[i]) return true;
	return false;
}

/**
 * 检索。默认只返回仍可用于当前推荐的记录（active、未到复核、未停用/替代/归档）。
 * opts: { scopeKeys?, types?, natures?, excludeNatures?, includeHistory?, includeQuarantined?,
 *         includeQuarantinedOnly?, limit?, nowMs?, excludeIds?, excludeConversationIds?, filter? }
 */
export function search(records, index, query, opts = {}) {
	const nowMs = Number(opts.nowMs ?? Date.now());
	const limit = clampInt(opts.limit, 1, 50, 8);
	const qTerms = tokenize(query);
	const wantTypes = Array.isArray(opts.types) && opts.types.length ? new Set(opts.types) : null;
	const wantScopes = Array.isArray(opts.scopeKeys) && opts.scopeKeys.length ? new Set(opts.scopeKeys) : null;
	const natures = Array.isArray(opts.natures) && opts.natures.length ? new Set(opts.natures) : null;
	const excludeNatures =
		Array.isArray(opts.excludeNatures) && opts.excludeNatures.length ? new Set(opts.excludeNatures) : null;
	const excludeIds = opts.excludeIds instanceof Set ? opts.excludeIds : new Set(opts.excludeIds ?? []);
	const excludeConv = new Set(opts.excludeConversationIds ?? []);
	const filterHit = typeof opts.filter === "function" ? opts.filter : null;
	const list = records ?? [];
	const byId =
		index?.byId instanceof Map && index.byId.size >= list.length
			? index.byId
			: (() => {
					const m = new Map();
					for (const rec of list) if (rec?.id) m.set(rec.id, rec);
					return m;
				})();
	const history = opts.includeHistory === true || opts.includeInvalidated === true;

	const candidates = new Map();
	if (!qTerms.length) {
		for (const rec of list) if (rec?.id) candidates.set(rec.id, { rel: 0, matched: 0, queryTerms: 0 });
	} else {
		const postings = index?.postings;
		let totalIdf = 0;
		const weighted = [];
		for (const t of qTerms) {
			const w = idfOf(index, t);
			totalIdf += w;
			weighted.push([t, w]);
		}
		const hits = new Map();
		for (const [t, w] of weighted) {
			for (const id of postings?.get(t) ?? []) {
				const cur = hits.get(id);
				if (cur) {
					cur.rel += w;
					cur.terms += 1;
				} else hits.set(id, { rel: w, terms: 1 });
			}
		}
		for (const [id, h] of hits)
			candidates.set(id, { rel: totalIdf > 0 ? h.rel / totalIdf : 0, matched: h.terms, queryTerms: qTerms.length });
	}

	const out = [];
	for (const [id, cand] of candidates) {
		const rec = byId.get(id);
		if (!rec) continue;
		if (excludeIds.has(id)) continue;
		if (rec.source?.conversationId && excludeConv.has(rec.source.conversationId)) continue;
		if (wantTypes && !wantTypes.has(rec.type)) continue;
		const recNature = natureOf(rec);
		if (natures && !natures.has(recNature)) continue;
		if (excludeNatures && excludeNatures.has(recNature)) continue;
		if (wantScopes && !wantScopes.has(rec.scopeKey ?? rec.scope)) continue;
		if (opts.includeQuarantinedOnly) {
			if (rec.quarantined !== true) continue;
		} else if (rec.quarantined === true && !opts.includeQuarantined) continue;
		if (rec.invalidated === true && !history) continue;
		if (opts.includeQuarantined === true && rec.quarantined === true) {
			/* 显式查隔离区/待确认：允许返回（不参与默认推送） */
		} else if (history) {
			if (!opts.includeQuarantined && rec.quarantined === true) continue;
		} else if (!isUsable(rec, nowMs)) {
			continue;
		} else if (!opts.includeNonRecommendable && !isRecommendableNature(recNature)) {
			continue;
		}
		if (filterHit && !filterHit(rec)) continue;

		const imp = clampInt(rec.importance, 1, 5, 3);
		const verified = Number(rec.lastVerifiedAt) || Number(rec.updatedAt) || Number(rec.createdAt) || nowMs;
		const ageDays = Math.max(0, (nowMs - verified) / DAY_MS);
		const recency = Math.pow(2, -ageDays / 180);
		const relevance = cand.rel;
		const score =
			(qTerms.length ? 0.82 * relevance : 0) +
			0.08 * recency +
			0.08 * (imp / 5) +
			(rec.pinned ? 0.02 : 0);
		out.push({
			rec,
			score,
			relevance,
			matched: cand.matched,
			queryTerms: cand.queryTerms,
			recency,
			strength: isUsable(rec, nowMs) ? 1 : 0,
			base: score,
		});
	}
	out.sort(
		(a, b) =>
			b.score - a.score ||
			(Number(b.rec.lastVerifiedAt) || Number(b.rec.createdAt) || 0) -
				(Number(a.rec.lastVerifiedAt) || Number(a.rec.createdAt) || 0),
	);
	return out.slice(0, limit);
}

/** 相对时间（工具输出与界面共用）。 */
export function relTime(ms, nowMs = Date.now()) {
	const t = Number(ms) || 0;
	if (!t) return "时间未知";
	const diff = Math.max(0, nowMs - t);
	if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`;
	if (diff < DAY_MS) return `${Math.round(diff / 3_600_000)} 小时前`;
	if (diff < 30 * DAY_MS) return `${Math.round(diff / DAY_MS)} 天前`;
	return `${Math.round(diff / (30 * DAY_MS))} 个月前`;
}

export function formatDate(ms) {
	const t = Number(ms) || 0;
	if (!t) return "未知";
	const d = new Date(t);
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const TYPE_ALIASES = {
	坑: "pitfall",
	错误: "pitfall",
	报错: "pitfall",
	决定: "decision",
	约定: "convention",
	事实: "fact",
	术语: "glossary",
	偏好: "preference",
	任务: "task",
};

export function guessType(text) {
	const s = String(text ?? "");
	if (
		/别啰嗦|偏好|喜欢|风格|语气|回答.*(短|简|详细)|用中文|用英文|只回答|回答问题|不要主动|别主动|不要动手|别动手|动手前|先问我|不要执行/i.test(
			s,
		)
	)
		return "preference";
	if (/报错|错误|失败|踩坑|坑|崩|挂了|不生效/i.test(s)) return "pitfall";
	if (/决定|选了|改用|否决|方案|取舍|因为/i.test(s)) return "decision";
	if (/不要|别|必须|先|一律|统一|命令|流程|命名|规范|提交前|迁移前/i.test(s)) return "convention";
	if (/端口|路径|版本|地址|账号|服务|环境|依赖|目录/i.test(s)) return "fact";
	if (/简称|代号|指的是|黑话|叫它/i.test(s)) return "glossary";
	return "convention";
}

/** 一条记忆的单行表示（列表、工具输出、图上详情共用）。 */
export function renderLine(rec, nowMs = Date.now()) {
	const type = TYPE_LABEL[rec?.type] ?? rec?.type ?? "?";
	const nature = natureOf(rec);
	const st = statusOf(rec, nowMs);
	const flags = [];
	if (rec?.pinned) flags.push("星");
	if (rec?.quarantined) flags.push("待确认");
	if (!isRecommendableNature(nature)) flags.push(NATURE_LABEL[nature] ?? nature);
	if (st !== STATUS.active) flags.push(STATUS_LABEL[st] ?? st);
	const verified = Number(rec?.lastVerifiedAt) || 0;
	const vtxt = verified ? ` · 核实 ${formatDate(verified)}` : " · 未核实";
	const tail = flags.length ? ` · ${flags.join("/")}` : "";
	return `[${rec?.id}] ${type}/${NATURE_LABEL[nature] ?? nature} · ${SCOPE_LABEL[rec?.scope] ?? rec?.scope ?? "?"}${vtxt}${tail} — ${rec?.content ?? ""}`;
}

/** 历史版本检索：只匹配 versions[] 中带当时归属证据的旧版（先按权限筛父记录/版本，再排序）。 */
export function searchVersions(records, query, opts = {}) {
	const qTerms = tokenize(query);
	if (!qTerms.length) return [];
	const limit = clampInt(opts.limit, 1, 30, 6);
	const out = [];
	for (const rec of records ?? []) {
		if (!rec?.id || !Array.isArray(rec.versions)) continue;
		if (typeof opts.allowRecord === "function" && !opts.allowRecord(rec)) continue;
		for (const v of rec.versions) {
			if (!v || !v.scope || !v.scopeKey) continue; // 旧版缺少归属证据时不自动展示
			if (typeof opts.allowVersion === "function" && !opts.allowVersion(rec, v)) continue;
			const hay = `${v.content ?? ""} ${v.excerpt ?? ""} ${v.conditions ?? ""} ${v.rationale ?? ""} ${(v.source?.quote ?? "")}`;
			const hayTokens = new Set(tokenize(hay));
			let matched = 0;
			for (const t of qTerms) if (hayTokens.has(t)) matched += 1;
			if (!matched) continue;
			const relevance = matched / qTerms.length;
			out.push({ rec, version: v, relevance, matched, queryTerms: qTerms.length });
		}
	}
	out.sort((a, b) => b.relevance - a.relevance || (Number(b.version.at) || 0) - (Number(a.version.at) || 0));
	// id + version 去重
	const seen = new Set();
	const dedup = [];
	for (const h of out) {
		const key = `${h.rec.id}#${h.version.version}`;
		if (seen.has(key)) continue;
		seen.add(key);
		dedup.push(h);
		if (dedup.length >= limit) break;
	}
	return dedup;
}

/** 脱敏：命中即拒绝写入（密钥/令牌/密码/私钥），返回命中的规则名。 */
const SECRET_RULES = [
	["私钥块", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
	["OpenAI/Anthropic 风格 key", /\b(?:sk|sk-ant|sk-proj)-[A-Za-z0-9_-]{16,}/],
	["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
	["AWS key", /\bAKIA[0-9A-Z]{16}\b/],
	["Bearer 头", /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i],
	["password= / pwd=", /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[=:]\s*\S{6,}/i],
	["连接串带凭据", /\b[a-z]+:\/\/[^\s:@/]+:[^\s@/]{6,}@/i],
	["长十六进制串", /\b[0-9a-f]{32,}\b/i],
];

export function redact(text) {
	const s = String(text ?? "");
	for (const [name, re] of SECRET_RULES) if (re.test(s)) return { hit: name };
	return { hit: null };
}

/** 删除指纹：归一化词条集合。 */
export function fingerprint(content) {
	return tokenize(content).sort().slice(0, 160);
}

export function jaccard(a, b) {
	const A = new Set(a ?? []);
	const B = new Set(b ?? []);
	if (!A.size && !B.size) return 1;
	let inter = 0;
	for (const x of A) if (B.has(x)) inter += 1;
	return inter / (A.size + B.size - inter);
}

export function hitsBlacklist(entry, list, threshold = 0.8) {
	const fp = fingerprint(entry?.content ?? "");
	for (const item of list ?? []) {
		if (item?.type && entry?.type && item.type !== entry.type) continue;
		if (item?.scopeKey && entry?.scopeKey && item.scopeKey !== entry.scopeKey) continue;
		if (jaccard(fp, item.fp ?? []) >= threshold) return true;
	}
	return false;
}

export function normalizeTopics(raw) {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，;；]/) : [];
	const out = [];
	const seen = new Set();
	for (const item of list) {
		const text = String(item ?? "")
			.replace(/^#+/, "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 24);
		if (!text) continue;
		const key = text.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(text);
		if (out.length >= 3) break;
	}
	return out;
}

/** 写入归一化：把工具/界面/存量记录统一成 V3 记录。 */
export function normalizeRecord(raw, nowMs = Date.now()) {
	const r = raw && typeof raw === "object" ? raw : {};
	const type = TYPES.includes(r.type) ? r.type : "pitfall";
	const content = String(r.content ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 4000);
	const excerpt = String(r.excerpt ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 4000);
	const tags = (Array.isArray(r.tags) ? r.tags : [])
		.map((t) => String(t ?? "").trim().slice(0, 120))
		.filter(Boolean)
		.slice(0, 8);
	const topics = normalizeTopics(r.topics);
	const created = Number(r.createdAt) || nowMs;
	const scopeRaw = r.scope === "personal" ? "global" : r.scope;
	const scope = SCOPES.includes(scopeRaw) ? scopeRaw : "project";
	const statusRaw = String(r.status ?? "");
	const status = Object.values(STATUS).includes(statusRaw) ? statusRaw : STATUS.active;
	const versions = (Array.isArray(r.versions) ? r.versions : [])
		.filter((v) => v && typeof v === "object")
		.slice(-20)
		.map((v) => ({
			version: Math.max(1, Math.round(Number(v.version) || 1)),
			content: String(v.content ?? "").slice(0, 4000),
			excerpt: String(v.excerpt ?? "").slice(0, 4000),
			conditions: String(v.conditions ?? "").slice(0, 4000),
			rationale: String(v.rationale ?? "").slice(0, 4000),
			counterexample: String(v.counterexample ?? "").slice(0, 4000),
			changeNote: String(v.changeNote ?? "").slice(0, 1000),
			at: Number(v.at) || created,
			author: ["user", "agent", "auto", "import"].includes(v.author) ? v.author : "agent",
			status: String(v.status ?? "").slice(0, 24),
			// 版本快照的当时归属证据（旧版缺少这些字段时不自动展示历史版本）
			scope: SCOPES.includes(v.scope) ? v.scope : undefined,
			scopeKey: v.scopeKey ? String(v.scopeKey).slice(0, 160) : undefined,
			taskId: v.taskId ? String(v.taskId).slice(0, 120) : undefined,
			nature: NATURES.includes(v.nature) ? v.nature : undefined,
			validUntil: Number(v.validUntil) || undefined,
			reviewStatus: v.reviewStatus ? String(v.reviewStatus).slice(0, 24) : undefined,
			policyVersion: Number(v.policyVersion) || undefined,
			source: v.source && typeof v.source === "object" ? v.source : undefined,
		}));
	return {
		id: String(r.id ?? ""),
		schema: 3,
		policyVersion: Math.max(0, Math.round(Number(r.policyVersion) || 0)),
		type,
		nature: NATURES.includes(r.nature) ? r.nature : "",
		natureBasis: r.natureBasis ? String(r.natureBasis).slice(0, 120) : undefined,
		scope,
		scopeKey: String(r.scopeKey ?? "unknown").slice(0, 180),
		scopeBasis: r.scopeBasis ? String(r.scopeBasis).slice(0, 160) : undefined,
		taskId: r.taskId ? String(r.taskId).slice(0, 120) : undefined,
		lifetime: ["run", "task", "deadline", "durable"].includes(r.lifetime) ? r.lifetime : undefined,
		content,
		excerpt,
		rationale: String(r.rationale ?? "").slice(0, 4000),
		conditions: String(r.conditions ?? "").slice(0, 4000),
		counterexample: String(r.counterexample ?? "").slice(0, 4000),
		changeNote: String(r.changeNote ?? "").slice(0, 1000),
		tags,
		topics,
		importance: clampInt(r.importance, 1, 5, type === "pitfall" || type === "decision" ? 4 : 3),
		source: {
			conversationId: r.source?.conversationId ? String(r.source.conversationId).slice(0, 160) : undefined,
			messageId: r.source?.messageId ? String(r.source.messageId).slice(0, 200) : undefined,
			file: r.source?.file ? String(r.source.file).slice(0, 400) : undefined,
			runId: r.source?.runId ? String(r.source.runId).slice(0, 80) : undefined,
			kind: ["user", "agent", "auto", "import", "system"].includes(r.source?.kind) ? r.source.kind : "agent",
			author: ["user", "agent", "auto", "import", "system"].includes(r.source?.author)
				? r.source.author
				: ["user", "agent", "auto", "import"].includes(r.source?.kind)
					? r.source.kind
					: "agent",
			quote: r.source?.quote ? String(r.source.quote).slice(0, 400) : undefined,
		},
		author: ["user", "agent", "auto", "import", "system"].includes(r.author)
			? r.author
			: ["user", "agent", "auto", "import"].includes(r.source?.kind)
				? r.source.kind
				: "agent",
		confirmedBy: ["user", "agent", "auto"].includes(r.confirmedBy) ? r.confirmedBy : null,
		status,
		createdAt: created,
		updatedAt: Number(r.updatedAt) || created,
		lastUsedAt: Number(r.lastUsedAt) || 0,
		lastVerifiedAt: Number(r.lastVerifiedAt) || 0,
		lastReviewedAt: Number(r.lastReviewedAt) || 0,
		verifiedUnknown: r.verifiedUnknown === true,
		reviewDays: Number.isFinite(Number(r.reviewDays)) ? Math.max(0, Math.round(Number(r.reviewDays))) : undefined,
		reviewAt: Number(r.reviewAt) || 0,
		validFrom: Number(r.validFrom) || created,
		validUntil: Number(r.validUntil) || 0,
		version: Math.max(1, Math.round(Number(r.version) || 1)),
		versions,
		supersededBy: r.supersededBy ? String(r.supersededBy).slice(0, 64) : null,
		pinned: r.pinned === true,
		quarantined: r.quarantined === true,
		quarantineReason: r.quarantineReason ? String(r.quarantineReason).slice(0, 200) : undefined,
		invalidated: r.invalidated === true,
		useCount: Math.max(0, Math.round(Number(r.useCount) || 0)),
		strength: Number.isFinite(Number(r.strength)) ? Math.max(0, Number(r.strength)) : 1,
		feedback: {
			pos: Math.max(0, Math.round(Number(r.feedback?.pos) || 0)),
			neg: Math.max(0, Math.round(Number(r.feedback?.neg) || 0)),
		},
	};
}
