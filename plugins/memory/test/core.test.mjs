/** 纯逻辑单测：分词 / 检索排序 / V3 复核与状态 / 关键差异 / 脱敏 / 指纹 / 归一化。 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as C from "../client/core.mjs";

const rec = (over) => C.normalizeRecord({ id: over.id ?? "x", type: "pitfall", content: "占位", ...over });

describe("tokenize", () => {
	it("中文两字滑窗 + 英文词", () => {
		const t = C.tokenize("端口 port 8080");
		assert.ok(t.includes("端口"));
		assert.ok(t.includes("port"));
		assert.ok(t.includes("8080"));
	});

	it("单字成串时保留单字", () => {
		assert.deepEqual(C.tokenize("锁"), ["锁"]);
	});

	it("标点不产生空词条", () => {
		assert.deepEqual(C.tokenize("，。！"), []);
	});
});

describe("search", () => {
	const records = [
		rec({ id: "a", type: "pitfall", content: "后端端口是 8765，别用 8080 起服务", scopeKey: "global", lastVerifiedAt: Date.now() }),
		rec({ id: "b", type: "fact", content: "今天顺手改了端口那一行注释", scopeKey: "global", lastVerifiedAt: Date.now() }),
		rec({ id: "c", type: "convention", content: "提交前先跑 pnpm test", scopeKey: "global", lastVerifiedAt: Date.now() }),
	];
	const index = C.buildIndex(records);

	it("专门讲这件事的排在顺带提一句的前面", () => {
		const hits = C.search(records, index, "端口", { scopeKeys: ["global"] });
		assert.equal(hits[0].rec.id, "a");
		assert.ok(hits.findIndex((h) => h.rec.id === "b") > 0);
	});

	it("到期的记录默认不返回，显式查历史才返回", () => {
		const withExpired = records.map((r) => (r.id === "a" ? { ...r, validUntil: Date.now() - 1000 } : r));
		const idx = C.buildIndex(withExpired);
		assert.equal(
			C.search(withExpired, idx, "端口", {}).some((h) => h.rec.id === "a"),
			false,
		);
		assert.equal(
			C.search(withExpired, idx, "端口", { includeHistory: true }).some((h) => h.rec.id === "a"),
			true,
		);
	});

	it("待确认（隔离区）默认不参与推送，但可显式查到", () => {
		const q = [{ ...rec({ id: "q", content: "迁移前先备份数据库", lastVerifiedAt: Date.now() }), quarantined: true }];
		const idx = C.buildIndex(q);
		assert.equal(C.search(q, idx, "备份").length, 0);
		assert.equal(C.search(q, idx, "备份", { includeQuarantined: true }).length, 1);
	});
});

describe("V3 复核与状态", () => {
	const DAY = C.DAY_MS;
	const base = { type: "fact", content: "端口 8788", createdAt: 1000, updatedAt: 1000 };

	it("环境事实 7 天，方法/坑/决定/未分类 30 天，明确约束/偏好/术语持续", () => {
		assert.equal(C.reviewDaysOf({ ...base, type: "fact", content: "端口 8788" }), 7);
		assert.equal(C.reviewDaysOf({ ...base, type: "pitfall", content: "用 Redis 缓存方案解决性能问题" }), 30);
		assert.equal(C.reviewDaysOf({ ...base, type: "decision", content: "决定采用蓝桥架构部署" }), 30);
		assert.equal(C.reviewDaysOf({ ...base, type: "preference", content: "喜欢简洁回答" }), 0);
		assert.equal(C.reviewDaysOf({ ...base, type: "convention", content: "提交前必须先跑测试" }), 0);
		// 无法分类的旧约定不再默认永久
		assert.equal(C.reviewDaysOf({ ...base, type: "convention", content: "随便一条未分类内容" }), 30);
	});

	it("到达复核时间后退出默认推荐，但可追溯；最近使用不延后复核日期", () => {
		const t0 = Date.UTC(2026, 0, 1);
		const r = C.normalizeRecord({ ...base, type: "fact", lastVerifiedAt: t0, createdAt: t0, updatedAt: t0 });
		assert.equal(C.statusOf(r, t0 + 1 * DAY), C.STATUS.active);
		assert.equal(C.statusOf(r, t0 + 8 * DAY), C.STATUS.needs_review);
		// 即使被检索/展示/置顶/使用，复核日期不变
		r.pinned = true;
		r.lastUsedAt = t0 + 20 * DAY;
		assert.equal(C.reviewDueAt(r), t0 + 7 * DAY);
		assert.equal(C.statusOf(r, t0 + 8 * DAY), C.STATUS.needs_review);
		assert.equal(C.isUsable(r, t0 + 8 * DAY), false);
	});

	it("存量数据没有可靠核实时间时不把升级当天当核实日，默认待复核", () => {
		const r = C.normalizeRecord({ ...base, verifiedUnknown: true, lastVerifiedAt: 0, status: C.STATUS.active });
		assert.equal(C.statusOf(r, Date.now()), C.STATUS.needs_review);
		assert.equal(C.isUsable(r, Date.now()), false);
	});

	it("明确截止日期到点自动失效", () => {
		const now = Date.now();
		const r = C.normalizeRecord({ ...base, lastVerifiedAt: now, validUntil: now - 1 });
		assert.equal(C.statusOf(r, now), C.STATUS.expired);
	});

	it("停用/替代/归档退出推荐，历史追溯可见", () => {
		const now = Date.now();
		for (const st of [C.STATUS.disabled, C.STATUS.superseded, C.STATUS.archived]) {
			const r = C.normalizeRecord({ ...base, lastVerifiedAt: now, status: st });
			assert.equal(C.isUsable(r, now), false);
			assert.equal(C.statusOf(r, now), st);
		}
	});
});

describe("关键差异与预算", () => {
	it("数值、否定、路径、命令变化不能被当作相同", () => {
		assert.equal(C.differsCritically("端口是 8788", "端口是 8799"), true);
		assert.equal(C.differsCritically("项目用 npm", "项目用 pnpm"), true);
		assert.equal(C.differsCritically("以后自动提交", "以后不要自动提交"), true);
		assert.equal(C.differsCritically("配置文件在 src/a.ts", "配置文件在 src/b.ts"), true);
		assert.equal(C.differsCritically("提交前先跑 pnpm test", "提交前先跑 pnpm test"), false);
	});

	it("token 估算：中文按字、英文按约 3 字符，预算包含标题与来源", () => {
		assert.ok(C.estimateTokens("你好世界") >= 4);
		assert.ok(C.estimateTokens("hello world") >= 2);
		assert.ok(C.estimateTokens("你好") < C.estimateTokens("你好世界"));
	});
});

describe("脱敏与指纹", () => {
	it("拦得住常见凭据", () => {
		assert.equal(C.redact("key 是 sk-ant-abcdefghijklmnop1234").hit, "OpenAI/Anthropic 风格 key");
		assert.equal(C.redact("password=hunter22222").hit !== null, true);
		assert.equal(C.redact("正常的记忆内容，没有秘密").hit, null);
	});

	it("删除指纹能认出几乎同一条", () => {
		const a = C.fingerprint("后端端口是 8765，不要用 8080");
		const b = C.fingerprint("后端端口是 8765，不要用 8080。");
		assert.ok(C.jaccard(a, b) > 0.9);
		const list = [{ fp: a, type: "pitfall", scopeKey: "p" }];
		assert.equal(
			C.hitsBlacklist({ content: "后端端口是 8765，不要用 8080", type: "pitfall", scopeKey: "p" }, list),
			true,
		);
		assert.equal(C.hitsBlacklist({ content: "提交前先跑测试", type: "pitfall", scopeKey: "p" }, list), false);
	});
});

describe("归一化", () => {
	it("类型/范围非法时回落而不是丢条", () => {
		const r = C.normalizeRecord({ type: "胡说", scope: "宇宙", content: "x" });
		assert.equal(r.type, "pitfall");
		assert.equal(r.scope, "project");
	});

	it("重要度钳在 1..5", () => {
		assert.equal(C.normalizeRecord({ content: "x", importance: 99 }).importance, 5);
		assert.equal(C.normalizeRecord({ content: "x", importance: -3 }).importance, 1);
	});

	it("normalizeRecord 保留 V3 字段（版本/复核/来源/作用域）", () => {
		const r = C.normalizeRecord({
			id: "m1",
			content: "内容",
			version: 3,
			lastVerifiedAt: 123,
			conditions: "只在 Windows",
			source: { conversationId: "c1", messageId: "u-1", quote: "原话" },
			scope: "personal",
			reasons: "x",
		});
		assert.equal(r.version, 3);
		assert.equal(r.lastVerifiedAt, 123);
		assert.equal(r.conditions, "只在 Windows");
		assert.equal(r.scope, "global");
		assert.equal(r.source.messageId, "u-1");
	});
});

describe("guessType（手写 /remember 的兜底）", () => {
	it("祈使/流程 → 约定；带「服务」不误判成事实", () => {
		assert.equal(C.guessType("不要主动执行，回答问题即可"), "preference");
		assert.equal(C.guessType("迁移前必须先停服务"), "convention");
	});

	it("报错/决定/事实/术语/偏好各自归位", () => {
		assert.equal(C.guessType("构建报错是循环依赖"), "pitfall");
		assert.equal(C.guessType("决定改用 pnpm，因为锁文件更稳"), "decision");
		assert.equal(C.guessType("后端端口是 8765"), "fact");
		assert.equal(C.guessType("这个模块简称 KF"), "glossary");
		assert.equal(C.guessType("喜欢简短回答"), "preference");
	});
});

describe("主题（topics）", () => {
	it("归一化：去 #、按小写去重、最多 3 个、单条 24 字", () => {
		assert.deepEqual(C.normalizeTopics(["#部署", "部署", " 数据库 ", "a", "b"]), ["部署", "数据库", "a"]);
	});

	it("normalizeRecord 保留主题（新增字段不能被丢掉）", () => {
		const r = C.normalizeRecord({ content: "x", topics: ["部署", "#部署"] });
		assert.deepEqual(r.topics, ["部署"]);
	});

	it("标签不再截断成 24 字（路径要完整）", () => {
		const p = "plugins/memory/manifest.json";
		assert.equal(C.normalizeRecord({ content: "x", tags: [p] }).tags[0], p);
	});

	it("主题进索引：搜主题名能找到成员（只加召回，不改权重）", () => {
		const list = [rec({ id: "t1", content: "部署前先停服务", topics: ["发布流程"], lastVerifiedAt: Date.now() })];
		const idx = C.buildIndex(list);
		const hits = C.search(list, idx, "发布流程", {});
		assert.equal(hits[0]?.rec.id, "t1");
	});
});
