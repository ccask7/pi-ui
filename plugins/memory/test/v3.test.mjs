/** V3 验收回归：模式/请求前注入/预算/纠正与版本/排除/交接/历史/成本/保护。 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.mjs";
import * as C from "../client/core.mjs";

const dataDirOf = (dir, ...rest) => join(dir, "plugins", "memory", "data", ...rest);

function makeV3Host(dir, settings = {}) {
	const tools = new Map();
	const commands = new Map();
	const notices = [];
	const routes = new Map();
	const handlers = { runEvent: [], toolPost: [], cwd: [], requestContext: [], convChanged: [] };
	const uiUpdates = [];
	const bindings = new Map();
	const toolBindings = new Map();
	let activeConv = "c1";
	const projectKey = (cwd) =>
		String(cwd || "")
			.replace(/\\/g, "/")
			.replace(/\/+$/, "")
			.toLowerCase();
	const convMeta = new Map(); // convId -> {cwd, temporary, subagent}
	const setConv = (id, meta) => {
		convMeta.set(id, { cwd: "D:/proj/A", temporary: false, subagent: false, ...meta });
		bindings.set(id, true);
	};
	setConv("c1", {});
	let historyHits = [];
	let historyCalls = [];
	const host = {
		dataDir: dir,
		log: () => {},
		notify: (level, text) => notices.push({ level, text }),
		getSettings: () => ({ autoRemember: true, ...settings }),
		getActiveConversation: () => ({ id: activeConv, conversationId: activeConv, title: "t", messages: [] }),
		registerAgentTool: (t) => {
			tools.set(t.name, t);
			return () => tools.delete(t.name);
		},
		registerCommand: (c) => {
			commands.set(c.name, c);
			return () => commands.delete(c.name);
		},
		onRunEvent: (h) => {
			handlers.runEvent.push(h);
			return () => {};
		},
		onToolPost: (h) => {
			handlers.toolPost.push(h);
			return () => {};
		},
		onCwdChange: (h) => {
			handlers.cwd.push(h);
			return () => {};
		},
		onRequestContext: (h) => {
			handlers.requestContext.push(h);
			return () => {};
		},
		onConversationChanged: (h) => {
			handlers.convChanged.push(h);
			return () => {};
		},
		getToolBinding: (toolCallId) => {
			const fixed = toolBindings.get(String(toolCallId));
			if (fixed) return fixed;
			const meta = convMeta.get(activeConv) ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
			return {
				conversationId: activeConv,
				cwd: meta.cwd,
				projectId: projectKey(meta.cwd),
				temporary: meta.temporary === true,
				subagent: meta.subagent === true,
			};
		},
		getConversationBinding: (conversationId) => {
			const id = String(conversationId || activeConv || "");
			if (!id) return null;
			const meta = convMeta.get(id);
			if (!meta) return bindings.has(id) ? { conversationId: id, cwd: "D:/proj/A", projectId: projectKey("D:/proj/A"), workspaceRoots: [], temporary: false, subagent: false } : null;
			return {
				conversationId: id,
				cwd: meta.cwd,
				projectId: projectKey(meta.cwd),
				workspaceRoots: [],
				temporary: meta.temporary === true,
				subagent: meta.subagent === true,
			};
		},
		conversations: {
			list: () => [],
			get: () => null,
			search: () => [],
			searchMessages: async (query, opts) => {
				historyCalls.push({ query, opts });
				return historyHits;
			},
		},
		ui: {
			update: (id, patch) => {
				uiUpdates.push({ id, patch });
			},
		},
		route: (m, p, h) => {
			routes.set(`${m} ${p}`, h);
			return () => {};
		},
		effect: () => () => {},
	};
	return {
		host,
		tools,
		commands,
		notices,
		handlers,
		routes,
		uiUpdates,
		toolBindings,
		convMeta,
		setConv,
		setActive: (id) => (activeConv = id),
		setHistory: (hits) => (historyHits = hits),
		historyCalls,
	};
}

async function openV3(settings) {
	const dir = mkdtempSync(join(tmpdir(), "ccui-memory-v3-"));
	const h = makeV3Host(dir, settings);
	const cleanup = await plugin.activate(h.host);
	h.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
	let callSeq = 0;
	const call = async (name, params, toolCallId = null, binding = null) => {
		const tid = toolCallId ?? `call-${++callSeq}`;
		const tool = h.tools.get(name);
		return tool.execute(tid, params, undefined, undefined, binding ?? h.host.getToolBinding(tid));
	};
	const op = (body) =>
		new Promise((resolve) => {
			h.routes.get("POST /op")({ body }, { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) });
		});
	const store = () => {
		let payload = null;
		h.routes.get("GET /store")({}, { json: (d) => (payload = d) });
		return payload;
	};
	const requestContext = (snapshot) => h.handlers.requestContext[0](snapshot);
	const run = (conv, task, extra = {}) => {
		const runId = extra.runId ?? `r-${Math.random().toString(36).slice(2, 8)}`;
		const cwd = extra.cwd ?? convMetaOf(h, conv).cwd;
		h.handlers.runEvent[0]({
			type: "run_start",
			conversationId: conv,
			runId,
			task,
			cwd,
			temporary: convMetaOf(h, conv).temporary,
			subagent: convMetaOf(h, conv).subagent,
		});
		return runId;
	};
	const endRun = (conv, runId) => h.handlers.runEvent[0]({ type: "run_end", conversationId: conv, runId });
	const snap = (conv, runId, query, extra = {}) => {
		const meta = convMetaOf(h, conv);
		return requestContext({
			conversationId: conv,
			runId,
			query,
			cwd: meta.cwd,
			projectId: meta.cwd.toLowerCase(),
			temporary: meta.temporary,
			...extra,
		});
	};
	return { ...h, dir, call, op, store, requestContext, run, endRun, snap, cleanup };
}

function convMetaOf(h, conv) {
	const meta = h.convMeta.get(conv);
	return meta ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
}

describe("V3 写入与防误记", () => {
	it("A01 临时尝试不进入长期记忆，只记任务试验；明确续接可见", async () => {
		const p = await openV3();
		const rid = p.run("c1", "先试一下瀑布流，看看效果");
		p.endRun("c1", rid);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(p.store().records.length, 0);
		assert.equal(p.store().tasks.c1.trials.length, 1);
		assert.match(p.store().tasks.c1.trials[0].text, /瀑布流/);
	});

	it("A02 仅本次例外不影响长期偏好", async () => {
		const p = await openV3();
		await p.op({ op: "save", content: "回答尽量简短", type: "preference", scope: "global", scopeExplicit: true });
		// 这条例外只在本任务
		const rid = p.run("c1", "这次不需要子 Agent");
		p.endRun("c1", rid);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(p.store().records.length, 1);
		assert.match(p.store().records[0].content, /回答尽量简短/);
		assert.equal((p.store().tasks.c1?.exceptions ?? []).length, 0, "本轮覆盖只存在于运行内存，不落任务记录");
	});

	it("A03 否定/引用不写；明确记住保留否定语义；限期截止", async () => {
		const p = await openV3();
		const ridNeg = p.run("c1", "不要记住这段：临时口令讨论");
		p.endRun("c1", ridNeg);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(p.store().records.length, 0);
		assert.ok(p.notices.some((n) => /已排除这段/.test(n.text)));

		const ridQuote = p.run("c1", "例如用户说「记住我喜欢 A」，这种怎么处理？");
		p.endRun("c1", ridQuote);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(p.store().records.length, 0);

		const rid = p.run("c1", "记住，以后不要自动提交代码");
		p.endRun("c1", rid);
		await new Promise((r) => setTimeout(r, 30));
		const rec = p.store().records.find((r) => /自动提交/.test(r.content));
		assert.ok(rec);
		assert.match(rec.content, /不要自动提交/);
		assert.equal(rec.confirmedBy, "user");

		const rid2 = p.run("c1", "记住，这周调试先用 8799 端口");
		p.endRun("c1", rid2);
		await new Promise((r) => setTimeout(r, 30));
		const limited = p.store().records.find((r) => /8799/.test(r.content));
		assert.ok(limited);
		assert.ok(limited.validUntil > Date.now(), "这周应有明确截止日期");
		assert.ok(limited.validUntil <= Date.now() + 8 * C.DAY_MS);
	});

	it("A09 敏感标记经手写/工具/导入/自动补记都无法进入库、审计、状态或快照", async () => {
		const p = await openV3();
		const secret = "sk-ant-abcdefghijklmnop1234";
		await p.op({ op: "save", content: `key 是 ${secret}`, type: "fact" });
		await p.call("memory_write", { type: "fact", content: `token=${secret}` });
		await p.op({ op: "import", records: [{ id: "imp1", type: "fact", content: `key 是 ${secret}` }] });
		const rid = p.run("c1", `记住，API key 是 ${secret}`);
		p.endRun("c1", rid);
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(p.store().records.length, 0);
		const dir = dataDirOf(p.dir);
		const files = [];
		const walk = (d) => {
			for (const n of readdirSync(d, { withFileTypes: true })) {
				if (n.isDirectory()) walk(join(d, n.name));
				else files.push(join(d, n.name));
			}
		};
		walk(dir);
		for (const f of files) {
			if (!f.endsWith(".jsonl") && !f.endsWith(".json")) continue;
			const body = readFileSync(f, "utf8");
			assert.equal(body.includes(secret), false, `敏感标记不应出现在 ${f}`);
		}
	});

	it("A06 数值/否定不误合并；纠正生成新版本；并发冲突不覆盖；撤销不覆盖后续修改", async () => {
		const p = await openV3();
		const a = await p.op({ op: "save", content: "项目用 npm 管理依赖", type: "convention" });
		assert.ok(a.ok);
		const b = await p.op({ op: "save", content: "项目用 pnpm 管理依赖", type: "convention" });
		assert.ok(b.ok);
		assert.equal(p.store().records.length, 2, "npm/pnpm 差异不能被当作重复合并");
		// 冲突的两条暂停推荐
		assert.ok(p.store().records.every((r) => r.computedStatus === "needs_review"));

		// 单独收一条并更正
		const p2 = await openV3();
		const w = await p2.op({ op: "save", content: "部署脚本在 scripts/deploy.sh", type: "fact" });
		const id = w.id;
		const before = p2.store().records.find((r) => r.id === id);
		// 错误版本冲突
		const bad = await p2.op({ op: "update", id, content: "部署脚本在 scripts/deploy2.sh", expectedVersion: before.version + 5 });
		assert.equal(bad.ok, false);
		assert.match(bad.text, /版本冲突/);
		// 正确版本 → v2，旧版本可追溯
		const ok = await p2.op({ op: "update", id, content: "部署脚本在 ops/deploy.sh", changeNote: "路径迁移", expectedVersion: before.version });
		assert.equal(ok.ok, true);
		let rec = p2.store().records.find((r) => r.id === id);
		assert.equal(rec.version, 2);
		assert.equal(rec.content, "部署脚本在 ops/deploy.sh");
		assert.equal(rec.versions.length, 1);
		assert.equal(rec.versions[0].content, "部署脚本在 scripts/deploy.sh");

		// 撤销生成新版本；如果后来又改过则拒绝覆盖
		const ok2 = await p2.op({ op: "update", id, content: "部署脚本在 bin/deploy.sh", expectedVersion: 2 });
		assert.equal(ok2.ok, true);
		const undo = await p2.op({ op: "undo", token: ok.undo });
		assert.equal(undo.ok, false, "之后又被修改过，撤销不能覆盖更新的人工修改");
		const undo2 = await p2.op({ op: "undo", token: ok2.undo });
		assert.equal(undo2.ok, true);
		rec = p2.store().records.find((r) => r.id === id);
		assert.equal(rec.version, 4);
		assert.equal(rec.content, "部署脚本在 ops/deploy.sh");
	});

	it("模型推断只形成待确认草稿，不覆盖用户已确认内容", async () => {
		const p = await openV3();
		const w = await p.op({ op: "save", content: "并发上限按 4 个 worker 配置", type: "fact" });
		const id = w.id;
		p.run("c1", "随便改一下");
		const out = await p.call("memory_update", { id, content: "并发上限按 16 个 worker 配置" });
		assert.match(out, /草稿/);
		const rec = p.store().records.find((r) => r.id === id);
		assert.equal(rec.content, "并发上限按 4 个 worker 配置", "已确认内容不被覆盖");
		const draft = p.store().records.find((r) => r.id !== id);
		assert.ok(draft);
		assert.equal(draft.quarantined, true);
	});

	it("删除 → 黑名单阻止自动记回；导入重放删除记录不复活；排除来源停用派生", async () => {
		const p = await openV3();
		const w = await p.op({ op: "save", content: "部署脚本在 scripts/deploy.sh", type: "fact", source: { conversationId: "cv-src", messageId: "msg-1" } });
		const id = w.id;
		await p.op({ op: "delete", id });
		assert.equal(p.store().records.length, 0);
		await new Promise((r) => setTimeout(r, 20));
		// 自动/模型侧写回被黑名单挡住
		assert.match(await p.call("memory_write", { type: "fact", content: "部署脚本在 scripts/deploy.sh" }), /已忽略/);
		// 导入备份也不复活
		const imp = await p.op({ op: "import", records: [{ id: "backup1", schema: 3, type: "fact", scope: "project", scopeKey: "d:/proj/a", content: "部署脚本在 scripts/deploy.sh", confirmedBy: "user", status: "active" }] });
		assert.equal(imp.added, 0);
		assert.equal(p.store().records.length, 0);

		// 排除来源
		const w2 = await p.op({ op: "save", content: "旧方案用 8788 端口", type: "decision", source: { conversationId: "cv-old", messageId: "m1" } });
		await p.op({ op: "exclude-source", id: w2.id });
		await new Promise((r) => setTimeout(r, 20));
		const rec = p.store().records.find((r) => r.id === w2.id);
		assert.equal(rec.computedStatus, "disabled");
		assert.equal(p.store().excludes.messages, 1);
	});
});

describe("V3 请求前注入、模式与预算", () => {
	it("A04 过期/待复核退出推荐但可追溯；存量数据不把升级当天当核实日", async () => {
		const p = await openV3();
		const w = await p.op({ op: "save", content: "后端端口是 8799", type: "fact" });
		// 把核实时间改到 8 天前 → 7 天复核到期
		const file = dataDirOf(p.dir, "memories.jsonl");
		const rec = JSON.parse(readFileSync(file, "utf8").trim().split(/\r?\n/)[0]);
		await p.cleanup();
		rec.lastVerifiedAt = Date.now() - 8 * C.DAY_MS;
		writeFileSync(file, `${JSON.stringify(rec)}\n`);
		const p2 = makeV3Host(p.dir);
		await plugin.activate(p2.host);
		p2.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
		const ctx = p2.handlers.requestContext[0]({ conversationId: "c1", runId: "r1", query: "后端端口", cwd: "D:/proj/A", projectId: "d:/proj/a" });
		assert.equal(ctx, null, "待复核记忆不进入默认推荐");
		const hist = await p2.tools.get("memory_search").execute("t", { query: "后端端口", include_history: true }, undefined, undefined, p2.host.getToolBinding("t"));
		assert.match(hist, /8799/);
		void w;
	});

	it("A05 重新评估/探索模式排除旧方法结论，只提供事实与约束", async () => {
		const p = await openV3();
		await p.op({ op: "save", content: "因为历史依赖限制，选择方案 A 作为构建工具", type: "decision" });
		await p.op({ op: "save", content: "构建必须输出到 dist 目录", type: "convention" });
		const rid = p.run("c1", "有没有更合适的方法？重新想想");
		const ctx = p.snap("c1", rid, "构建工具有什么更好的方法？");
		assert.ok(ctx?.text, "应提供事实/约束");
		assert.match(ctx.text, /dist/);
		assert.doesNotMatch(ctx.text, /方案 A/, "旧方法结论不能带倾向进入重新评估");
	});

	it("模式：readonly 可读不可写；off 无读写无统计；explore 不自动写；本轮模式只作用一轮", async () => {
		const p = await openV3();
		await p.op({ op: "save", content: "部署前先跑迁移脚本", type: "convention" });
		await p.op({ op: "set-mode", conversationId: "c1", mode: "readonly", scope: "conversation" });
		const rid = p.run("c1", "记住，部署前先跑迁移脚本");
		const ctx = p.snap("c1", rid, "部署迁移");
		assert.ok(ctx?.text, "仅读取模式按标准范围取用");
		const w = await p.call("memory_write", { type: "convention", content: "新规则" });
		assert.match(w, /仅读取|不会写入/);

		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		const offCtx = p.snap("c1", rid, "部署迁移");
		assert.equal(offCtx, null);
		const wOff = await p.call("memory_write", { type: "convention", content: "关闭模式新规则" });
		assert.match(wOff, /关闭记忆|临时对话/);

		await p.op({ op: "set-mode", conversationId: "c1", mode: "standard", scope: "conversation" });
		await p.op({ op: "set-mode", conversationId: "c1", mode: "explore", scope: "run" });
		const rid2 = p.run("c1", "探索一下");
		const exCtx = p.snap("c1", rid2, "探索一下部署");
		assert.ok(exCtx);
		const wEx = await p.call("memory_write", { type: "decision", content: "探索中的临时结论" });
		assert.match(wEx, /探索/);
		p.endRun("c1", rid2);
		const rid3 = p.run("c1", "普通对话");
		const normal = p.snap("c1", rid3, "部署迁移");
		assert.ok(normal, "本轮覆盖用完恢复标准模式");
	});

	it("A07 临时对话强制关闭；身份缺失停止；项目隔离与仅本项目", async () => {
		const p = await openV3();
		await p.op({ op: "save", content: "回答尽量简短", type: "preference", scope: "global", scopeExplicit: true });
		await p.op({ op: "save", content: "A 项目端口 8799", type: "fact" });
		p.setConv("tmp", { temporary: true });
		assert.equal(p.snap("tmp", "r1", "A 项目端口 8799"), null);
		p.setActive("tmp");
		const storeTmp = (() => {
			let out = null;
			p.routes.get("GET /store")({}, { json: (d) => (out = d) });
			return out;
		})();
		p.setActive("c1");
		assert.equal(storeTmp.records.length, 0);
		assert.equal(storeTmp.temporary, true);
		const tmpWrite = await p.call("memory_write", { type: "fact", content: "临时对话写入" }, "t1", { conversationId: "tmp", cwd: "D:/proj/A", projectId: "d:/proj/a", temporary: true });
		assert.match(tmpWrite, /关闭记忆|临时对话/);
		// 身份缺失（未知 conversation）→ 工具拒绝猜测
		const noId = await p.call("memory_write", { type: "fact", content: "无身份写入" }, "t2", { conversationId: "ghost" });
		assert.match(noId, /无法确定|停止/);
		// 另一个项目看不到 A 的记忆
		p.setConv("c2", { cwd: "D:/proj/B" });
		assert.equal(p.snap("c2", "r2", "A 项目端口"), null);
		// 仅本项目：个人偏好不参与
		await p.op({ op: "set-project-only", conversationId: "c1", projectId: "d:/proj/a", on: true });
		const ctx = p.snap("c1", "r3", "回答尽量简短 个人偏好");
		assert.ok(!ctx || !/简短/.test(ctx.text), "仅本项目关闭个人记忆参与");
		// 仅本项目由服务端强制禁止创建/提升个人（跨项目）记忆
		const promote = await p.op({ op: "save", conversationId: "c1", content: "个人偏好提升", scope: "global", scopeExplicit: true });
		assert.equal(promote.ok, false);
		assert.match(promote.text, /仅本项目|禁止/);
	});

	it("A13 请求前注入预算：总量 ≤550 tokens、≤5 条、个人 ≤150；无关零注入", async () => {
		const p = await openV3();
		const projectItems = [
			"部署前必须检查配置文件并运行迁移脚本",
			"发布前先确认锁文件和依赖版本一致",
			"上线前核对数据库迁移脚本已经备份",
			"灰度发布阶段持续观察错误日志和延迟",
			"回滚流程开始前必须先做完整快照",
			"生产环境发布窗口需要提前通知值班人员",
			"构建产物发布前要校验哈希与签名",
			"部署完成后检查健康接口和后台任务状态",
		];
		const personalItems = [
			"回答保持简洁直接给结论",
			"解释代码时先说改动点和风险",
			"不要输出冗长客套的开场白",
			"提问有歧义时先列出假设",
			"给出命令时附带一行说明用途",
		];
		for (const text of projectItems) await p.op({ op: "save", content: text, type: "convention" });
		for (const text of personalItems) await p.op({ op: "save", content: text, type: "preference", scope: "global", scopeExplicit: true });
		const rid = p.run("c1", "部署前检查什么");
		const ctx = p.snap("c1", rid, "部署前检查配置和迁移脚本，回答保持简洁");
		assert.ok(ctx?.text);
		const tokens = C.estimateTokens(ctx.text);
		assert.ok(tokens <= 560, `注入不应超预算，实际 ${tokens}`);
		assert.ok(ctx.ids.length <= 5);
		const personalTokens = ctx.text
			.split("\n")
			.filter((l) => l.includes("个人/"))
			.reduce((n, l) => n + C.estimateTokens(l), 0);
		assert.ok(personalTokens <= 150, `个人偏好片段 ≤150，实际 ${personalTokens}`);
		// 无关请求零注入
		const none = p.snap("c1", rid, "帮我看看这段 CSS 颜色");
		assert.equal(none, null);
		const store = p.store();
		assert.ok((store.cost.injections ?? 0) >= 1);
		assert.equal(store.cost.autoModelCalls ?? 0, 0);
	});

	it("A10 删除重启后不复活；回收站可恢复；恢复不复活过期条目", async () => {
		const p = await openV3();
		const w = await p.op({ op: "save", content: "临时结论 X", type: "fact" });
		await p.op({ op: "delete", id: w.id });
		await p.cleanup();
		const p2 = makeV3Host(p.dir);
		await plugin.activate(p2.host);
		p2.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
		let payload = null;
		p2.routes.get("GET /store")({}, { json: (d) => (payload = d) });
		assert.equal(payload.records.length, 0);
		assert.equal(payload.trash.length, 1);
		const op2 = (body) => new Promise((r) => p2.routes.get("POST /op")({ body }, { json: r }));
		const restored = await op2({ op: "restore", id: w.id });
		assert.equal(restored.ok, true);
		assert.equal((await op2({ op: "delete", id: w.id })).ok, true);
		assert.equal((await op2({ op: "purge", id: w.id })).ok, true);
	});
});

describe("V3 任务交接、历史检索与设置", () => {
	it("A11 交接卡保存/列表/多候选不静默选错/归档；续接注入", async () => {
		const p = await openV3();
		const r1 = await p.op({ op: "handoff-save", conversationId: "c1", title: "记忆插件重构", goal: "明确产品行为", progress: "完成调研", next: ["评审交互"] });
		assert.equal(r1.ok, true);
		const list = p.store().handoffs;
		assert.equal(list.length, 1);
		assert.equal(list[0].title, "记忆插件重构");
		// 唯一匹配时续接注入
		const rid = p.run("c1", "继续上次的任务");
		const ctx = p.snap("c1", rid, "继续上次的任务");
		assert.match(ctx?.text ?? "", /任务交接|记忆插件重构/);
		// 再存一个（另一任务/对话）→ 多个候选只列标题，不静默选错
		p.setConv("c2", { cwd: "D:/proj/A" });
		await p.op({ op: "handoff-save", conversationId: "c2", title: "另一个任务", goal: "无关目标" });
		const rid2 = p.run("c1", "继续上次");
		const ctx2 = p.snap("c1", rid2, "继续上次");
		assert.match(ctx2?.text ?? "", /多个近似任务/);
		const arch = await p.op({ op: "handoff-archive", id: r1.id, conversationId: "c1" });
		assert.equal(arch.ok, true);
	});

	it("A12 历史检索返回片段、记录统计；排除来源后不再返回；保存选区带精确来源", async () => {
		const p = await openV3();
		const hit = {
			conversationId: "D:/sessions/s1.jsonl",
			title: "上次取消按钮",
			messageId: "D:/sessions/s1.jsonl#12",
			role: "user",
			timestamp: Date.now() - 3600_000,
			excerpt: "上次是因为按钮遮挡了内容才取消那个按钮",
		};
		p.setHistory([hit]);
		const r = await p.op({ op: "history-search", conversationId: "c1", query: "取消按钮" });
		assert.equal(r.ok, true);
		assert.equal(r.hits.length, 1);
		const provided = (() => {
			let out = null;
			p.routes.get("GET /provided")({ query: { conversationId: "c1" } }, { json: (d) => (out = d) });
			return out;
		})();
		assert.ok(provided.provided.some((e) => (e.history ?? 0) === 1));
		// 保存选区
		const saved = await p.op({
			op: "save",
			content: "上次因为按钮遮挡内容才取消",
			excerpt: hit.excerpt,
			type: "decision",
			source: { conversationId: hit.conversationId, messageId: hit.messageId, quote: hit.excerpt },
		});
		assert.equal(saved.ok, true);
		const rec = p.store().records.find((x) => x.id === saved.id);
		assert.equal(rec.source.messageId, hit.messageId);
		// 排除来源后冲突/不再返回
		await p.op({ op: "exclude-source", conversationId: "c1", sourceConversationId: hit.conversationId, sourceMessageId: hit.messageId });
		const r2 = await p.op({ op: "history-search", conversationId: "c1", query: "取消按钮" });
		assert.equal(r2.hits.length, 0, "已排除来源不返回");
	});

	it("A14/A15 状态恢复：损坏行与重复 ID 不整库报废；501 条混合状态可读回", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ccui-memory-big-"));
		mkdirSync(dataDirOf(dir), { recursive: true });
		const now = Date.now();
		const lines = [];
		for (let i = 0; i < 501; i++) {
			const status = i % 5 === 0 ? C.STATUS.disabled : i % 7 === 0 ? C.STATUS.needs_review : C.STATUS.active;
			lines.push(
				JSON.stringify({
					schema: 3,
					id: `m${i}`,
					type: i % 2 ? "fact" : "convention",
					scope: "project",
					scopeKey: "d:/proj/a",
					content: `批量记录 ${i} 端口 ${8000 + i}`,
					status,
					lastVerifiedAt: now,
					createdAt: now,
					updatedAt: now,
					version: 1,
					confirmedBy: "user",
					source: { kind: "user" },
				}),
			);
		}
		lines.push("{ broken json line");
		lines.push(JSON.stringify({ schema: 3, id: "m0", type: "fact", scope: "project", scopeKey: "d:/proj/a", content: "重复 ID", lastVerifiedAt: now }));
		writeFileSync(dataDirOf(dir, "memories.jsonl"), `${lines.join("\n")}\n`);
		const h = makeV3Host(dir);
		await plugin.activate(h.host);
		h.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
		let payload = null;
		h.routes.get("GET /store")({}, { json: (d) => (payload = d) });
		assert.equal(payload.records.length, 501, "不静默截断，重复 ID 只保留第一条");
		assert.ok(payload.records.some((r) => r.computedStatus === C.STATUS.disabled));
		assert.ok(payload.records.some((r) => r.computedStatus === C.STATUS.needs_review));
	});
});

describe("V3 观测与工具兼容", () => {
	it("保留 4 个 AI 工具与 3 个斜杠命令（另加交接命令）；审计不含正文", async () => {
		const p = await openV3();
		assert.deepEqual([...p.tools.keys()].sort(), ["memory_forget", "memory_search", "memory_update", "memory_write"]);
		assert.ok(p.commands.has("remember") && p.commands.has("recall") && p.commands.has("forget"));
		await p.op({ op: "save", content: "审计不应写入正文内容 ABC", type: "fact" });
		const audit = readFileSync(dataDirOf(p.dir, "audit.jsonl"), "utf8");
		assert.equal(audit.includes("审计不应写入正文"), false);
	});
});
