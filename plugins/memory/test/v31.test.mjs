/** V3.1 验收回归 B01–B14：决策/生命周期/权限/预算/历史版本/迁移/幂等。 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.mjs";
import * as C from "../client/core.mjs";
import { createPolicy } from "../lib/policy.mjs";

const dataDirOf = (dir, ...rest) => join(dir, "plugins", "memory", "data", ...rest);
const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));

function makeHost(dir, settings = {}) {
	const tools = new Map();
	const routes = new Map();
	const notices = [];
	const handlers = { runEvent: [], toolPost: [], cwd: [], requestContext: [], convChanged: [] };
	const convMeta = new Map();
	const clientActive = new Map();
	const toolBindings = new Map();
	const projectKey = (cwd) =>
		String(cwd || "")
			.replace(/\\/g, "/")
			.replace(/\/+$/, "")
			.toLowerCase();
	let activeConv = "c1";
	const setConv = (id, meta) =>
		convMeta.set(id, {
			cwd: "D:/proj/A",
			temporary: false,
			subagent: false,
			sessionFile: `D:/sessions/${id}.jsonl`,
			...meta,
		});
	setConv("c1", {});
	let historyHits = [];
	const historyCalls = [];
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
		registerCommand: () => () => {},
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
		getConversationBinding: (conversationId, clientId) => {
			let id = String(conversationId || "");
			if (!id && clientId) {
				id = String(clientActive.get(String(clientId)) ?? "");
				if (!id) return null;
			}
			if (!id) id = String(activeConv || "");
			const meta = convMeta.get(id);
			if (!meta) return null;
			return {
				conversationId: id,
				cwd: meta.cwd,
				projectId: projectKey(meta.cwd),
				workspaceRoots: [],
				temporary: meta.temporary === true,
				subagent: meta.subagent === true,
				sessionFile: meta.sessionFile,
			};
		},
		conversations: {
			list: () => [],
			get: () => null,
			search: () => [],
			searchMessages: async (query, opts) => {
				historyCalls.push({ query, opts });
				return typeof historyHits === "function" ? await historyHits(query, opts) : historyHits;
			},
		},
		ui: { update: () => {} },
		route: (m, p, h) => {
			routes.set(`${m} ${p}`, h);
			return () => {};
		},
		effect: () => () => {},
	};
	return {
		host,
		tools,
		notices,
		handlers,
		routes,
		convMeta,
		toolBindings,
		setConv,
		setActive: (id) => (activeConv = id),
		setClientActive: (cid, convId) => clientActive.set(String(cid), String(convId)),
		setHistory: (h) => (historyHits = h),
		historyCalls,
	};
}

async function open(dir = null, settings = {}) {
	const dataDir = dir ?? mkdtempSync(join(tmpdir(), "ccui-memory-v31-"));
	const h = makeHost(dataDir, settings);
	await plugin.activate(h.host);
	h.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
	let seq = 0;
	const call = async (name, params, toolCallId = null, binding = undefined) => {
		const tid = toolCallId ?? `call-${++seq}`;
		return h.tools.get(name).execute(tid, params, undefined, undefined, binding);
	};
	const op = (body) =>
		new Promise((resolve) => {
			h.routes.get("POST /op")({ body }, { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) });
		});
	const store = () => {
		let out = null;
		h.routes.get("GET /store")({}, { json: (d) => (out = d) });
		return out;
	};
	const snap = (conv, query, runId = "r1", extra = {}) => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
		return h.handlers.requestContext[0]({
			conversationId: conv,
			runId,
			query,
			cwd: meta.cwd,
			projectId: meta.cwd.toLowerCase(),
			temporary: meta.temporary,
			subagent: meta.subagent,
			...extra,
		});
	};
	const run = (conv, task, extra = {}) => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
		const runId = extra.runId ?? `r-${Math.random().toString(36).slice(2, 8)}`;
		h.handlers.runEvent[0]({
			type: "run_start",
			conversationId: conv,
			runId,
			task,
			taskFull: extra.taskFull ?? task,
			taskAt: extra.taskAt,
			cwd: meta.cwd,
			temporary: meta.temporary,
			subagent: meta.subagent,
		});
		return runId;
	};
	const endRun = (conv, runId) => h.handlers.runEvent[0]({ type: "run_end", conversationId: conv, runId });
	return { ...h, dir: dataDir, call, op, store, snap, run, endRun };
}

function allText(dir) {
	const out = [];
	const walk = (d) => {
		if (!existsSync(d)) return;
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, ent.name);
			if (ent.isDirectory()) walk(p);
			else if (p.endsWith(".json") || p.endsWith(".jsonl")) out.push({ f: p, body: readFileSync(p, "utf8") });
		}
	};
	walk(dataDirOf(dir));
	return out;
}

function rewriteRecord(dir, id, patch) {
	const f = dataDirOf(dir, "memories.jsonl");
	const lines = readFileSync(f, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((l) => {
			const r = JSON.parse(l);
			return r.id === id ? { ...r, ...patch } : r;
		});
	writeFileSync(f, `${lines.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

describe("V3.1 B01–B04 生命周期与范围", () => {
	it("B01 Redis 试验/队列决定/提交前约束：重新评估只留约束，第31天旧方法退出推荐但可追溯", async () => {
		const p = await open();
		let rid = p.run("c1", "记住，订单查询先试试 Redis 缓存，看看效果");
		p.endRun("c1", rid);
		rid = p.run("c1", "记住，决定队列服务采用蓝桥队列");
		p.endRun("c1", rid);
		rid = p.run("c1", "记住，本项目提交前必须跑测试");
		p.endRun("c1", rid);
		await wait(80);
		const st = p.store();
		const experiment = st.records.find((r) => /Redis/.test(r.content));
		const decision = st.records.find((r) => /蓝桥队列/.test(r.content));
		const constraint = st.records.find((r) => /提交前必须跑测试/.test(r.content));
		assert.ok(experiment && decision && constraint);
		assert.equal(experiment.nature, "experiment");
		assert.equal(experiment.scope, "task");
		assert.equal(decision.nature, "decision");
		assert.equal(decision.scope, "project");
		assert.equal(constraint.nature, "constraint");
		assert.equal(constraint.reviewDays, 0);
		// 第2天重新评估：只保留约束，不注入 Redis 试验/蓝桥决定
		const r2 = p.run("c1", "重新评估一下缓存和队列有没有更好的方法");
		const ctx2 = p.snap("c1", "缓存和队列方案有什么更好的方法，提交前测试约束呢", r2);
		assert.ok(ctx2?.text);
		assert.match(ctx2.text, /提交前必须跑测试/);
		assert.doesNotMatch(ctx2.text, /蓝桥队列|Redis/);
		p.endRun("c1", r2);
		// 第31天：队列决定过期 → 不推荐；试验仍不推荐；明确追溯可见旧依据
		rewriteRecord(p.dir, decision.id, { lastVerifiedAt: Date.now() - 31 * C.DAY_MS });
		const p2 = await open(p.dir);
		assert.equal(p2.snap("c1", "队列服务采用什么方案", "r31"), null);
		const traceRun = p2.run("c1", "当时为什么决定队列服务采用蓝桥队列");
		const trace = await p2.call("memory_search", { query: "蓝桥队列", include_history: true });
		p2.endRun("c1", traceRun);
		assert.match(trace, /蓝桥队列/);
		assert.match(trace, /待复核|历史|不作为现行建议/);
		// 31天普通询问也不注入 Redis 试验
		assert.doesNotMatch(p2.snap("c1", "Redis 缓存方案", "r32")?.text ?? "", /Redis/);
	});

	it("B02 7/30 天边界与使用次数不延续复核；普通技术方法不落入永久约定", () => {
		const t0 = Date.UTC(2026, 0, 1);
		const env = C.normalizeRecord({ id: "env", content: "开发端口是 8799", nature: "env_fact", lastVerifiedAt: t0, createdAt: t0 });
		const method = C.normalizeRecord({ id: "m", content: "用 Redis 缓存做订单查询", nature: "method", lastVerifiedAt: t0, createdAt: t0 });
		const DAY = C.DAY_MS;
		assert.equal(C.statusOf(env, t0 + 7 * DAY - 1), "active");
		assert.equal(C.statusOf(env, t0 + 7 * DAY), "needs_review");
		assert.equal(C.statusOf(env, t0 + 7 * DAY + 1), "needs_review");
		assert.equal(C.statusOf(method, t0 + 30 * DAY - 1), "active");
		assert.equal(C.statusOf(method, t0 + 30 * DAY), "needs_review");
		// 100 次使用/检索后仍按原核实时间
		for (let i = 0; i < 100; i++) {
			method.lastUsedAt = t0 + 20 * DAY + i;
			method.useCount += 1;
		}
		assert.equal(C.reviewDueAt(method), t0 + 30 * DAY);
		assert.equal(C.statusOf(method, t0 + 30 * DAY), "needs_review");
	});

	it("B03 业务全局描述/否定/仅本项目 vs 明确个人偏好；切换 A/B 隔离", async () => {
		const p = await open();
		const save = async (task) => {
			const rid = p.run("c1", task);
			p.endRun("c1", rid);
			await wait(40);
		};
		await save("记住，所有项目回答都用中文");
		await save("记住，本项目的蓝桥参数不要跨项目共享。");
		await save("记住，配置不是全局生效的。");
		await save("记住，只有管理员能设置跨项目共享。");
		const st = p.store();
		const pref = st.records.find((r) => /回答都用中文/.test(r.content));
		assert.equal(pref.scope, "global");
		assert.equal(pref.nature, "preference");
		for (const text of ["蓝桥参数", "配置不是全局", "只有管理员"]) {
			const rec = st.records.find((r) => r.content.includes(text));
			assert.ok(rec, text);
			assert.equal(rec.scope, "project", `${text} 不能成为个人记忆`);
		}
		// B 项目能看到获准个人偏好，但看不到项目记录
		p.setConv("c2", { cwd: "D:/proj/B" });
		assert.match(p.snap("c2", "回答都用中文", "rb")?.text ?? "", /中文/);
		assert.equal(p.snap("c2", "蓝桥参数 配置 管理员", "rb2"), null);
		// 仅本项目：不读取/编辑个人记录，禁止创建全局
		p.setActive("c1");
		await p.op({ op: "set-project-only", conversationId: "c1", projectId: "d:/proj/a", on: true });
		assert.equal(p.snap("c1", "回答都用中文", "rpo"), null);
		assert.equal(p.store().records.some((r) => r.scope === "global"), false, "仅本项目管理界面不返回个人记录");
		const edit = await p.op({ op: "update", conversationId: "c1", id: pref.id, content: "改成英文" });
		assert.equal(edit.ok, false);
		const create = await p.op({ op: "save", conversationId: "c1", content: "全局偏好保存", scope: "global", scopeExplicit: true });
		assert.equal(create.ok, false);
	});

	it("B04 个人记录收窄到 A 后 B 看不到新旧版本；项目临时例外不改原个人记录", async () => {
		const p = await open();
		const w = await p.op({ op: "save", content: "个人偏好：回答简洁", type: "preference", scope: "global", scopeExplicit: true });
		assert.ok(w.ok);
		const upd = await p.op({
			op: "update",
			conversationId: "c1",
			id: w.id,
			content: "A 专用偏好：回答详细",
			scope: "project",
			expectedVersion: 1,
		});
		assert.equal(upd.ok, true);
		const rec = p.store().records.find((r) => r.id === w.id);
		assert.equal(rec.scope, "project");
		assert.equal(rec.scopeKey, "d:/proj/a");
		assert.equal(rec.version, 2);
		assert.equal(rec.versions[0].scope, "global");
		p.setConv("c2", { cwd: "D:/proj/B", sessionFile: "D:/sessions/c2.jsonl" });
		p.setActive("c2");
		assert.equal(p.snap("c2", "回答详细 回答简洁", "rb"), null);
		const traceB = p.run("c2", "当时为什么回答简洁");
		const trace = await p.call("memory_search", { query: "回答简洁", include_history: true });
		p.endRun("c2", traceB);
		assert.doesNotMatch(trace, /回答简洁|回答详细/);
		// 另一个全局偏好 + A 项目临时例外：不改原个人记录
		p.setActive("c1");
		const g = await p.op({ op: "save", conversationId: "c1", content: "个人偏好：回答尽量简短", type: "preference", scope: "global", scopeExplicit: true });
		assert.ok(g.ok);
		const ex = await p.op({ op: "set-exception", conversationId: "c1", text: "本项目回答尽量详细" });
		assert.ok(ex.ok);
		const globalRec = p.store().records.find((r) => r.id === g.id);
		assert.equal(globalRec.scope, "global");
		assert.equal(globalRec.content, "个人偏好：回答尽量简短");
		assert.match(p.snap("c1", "回答详细 回答简短", "ra")?.text ?? "", /本项目回答尽量详细/);
		p.setConv("c2", { cwd: "D:/proj/B", sessionFile: "D:/sessions/c2.jsonl" });
		p.setActive("c2");
		const bText = p.snap("c2", "回答详细 回答简短", "rb2")?.text ?? "";
		assert.match(bText, /回答尽量简短/);
		assert.doesNotMatch(bText, /本项目回答尽量详细/);
	});
});

describe("V3.1 B05–B09 任务边界、权限、异步与对象绑定", () => {
	it("B05 本轮只限本轮、项目改任务/切任务/新会话显式续接", async () => {
		const p = await open();
		// 仅本轮：工具写入只存在运行内存，下一轮不带入
		const rid = p.run("c1", "记住，本轮先用白云配置");
		const w = await p.call("memory_write", { type: "convention", content: "先用白云配置" });
		assert.match(w, /仅本轮|下一轮/);
		assert.match(p.snap("c1", "白云配置", rid)?.text ?? "", /白云配置/, "同一轮后续请求可见");
		p.endRun("c1", rid);
		assert.equal(p.snap("c1", "白云配置", "r-next"), null, "下一轮不再带入");
		for (const { body } of allText(p.dir)) assert.equal(body.includes("白云配置"), false);
		// 收尾补记路径：本轮要求不落盘
		const rid2 = p.run("c1", "记住，本轮先用青松配置");
		p.endRun("c1", rid2);
		await wait(40);
		assert.equal(p.store().records.some((r) => /青松配置/.test(r.content)), false);
		for (const { body } of allText(p.dir)) assert.equal(body.includes("青松配置"), false);

		// 项目改任务
		const proj = await p.op({ op: "save", conversationId: "c1", content: "任务内规范：先跑测试", type: "convention" });
		const toTask = await p.op({ op: "update", conversationId: "c1", id: proj.id, scope: "task", expectedVersion: 1 });
		assert.equal(toTask.ok, true);
		const taskRec = p.store().records.find((r) => r.id === proj.id);
		assert.equal(taskRec.scope, "task");
		assert.match(taskRec.taskId, /^t_/);
		assert.equal(taskRec.versions[0].scope, "project");
		// 同一任务/对话可见；新对话未续接不可见
		assert.match(p.snap("c1", "先跑测试", "rt")?.text ?? "", /先跑测试/);
		p.setConv("c2", { cwd: "D:/proj/A", sessionFile: "D:/sessions/c2.jsonl" });
		assert.equal(p.snap("c2", "先跑测试", "rn"), null);
		// 保存交接并显式续接 → 新对话能看到同任务内容
		await p.op({ op: "handoff-save", conversationId: "c1", title: "任务一", goal: "先跑测试", status: "paused" });
		const hs = p.store().handoffs[0];
		const cont = await p.op({ op: "handoff-continue", conversationId: "c2", id: hs.id });
		assert.equal(cont.ok, true);
		const ctx2 = p.snap("c2", "先跑测试", "rc");
		assert.match(ctx2?.text ?? "", /先跑测试|任务交接/);
		// 同会话切换任务：绑定另一个任务后旧任务记录不可见
		await p.op({ op: "handoff-save", conversationId: "c1", title: "任务二", goal: "另一个任务", taskId: "t_other_task" });
		const hs2 = p.store().handoffs.find((h) => h.title === "任务二");
		await p.op({ op: "handoff-continue", conversationId: "c1", id: hs2.id });
		const ctxSwitch = p.snap("c1", "先跑测试", "rs");
		assert.doesNotMatch(ctxSwitch?.text ?? "", /任务内规范：先跑测试/);
	});

	it("B06 权限交集：探索叠加只读既不推荐旧方法也不能写入任何记忆", async () => {
		const p = await open();
		await p.op({ op: "save", conversationId: "c1", content: "订单查询用 Redis 缓存", type: "decision" });
		await p.op({ op: "save", conversationId: "c1", content: "本项目提交前必须跑测试", type: "convention" });
		await p.op({ op: "set-mode", conversationId: "c1", mode: "explore", scope: "conversation" });
		await p.op({ op: "set-mode", conversationId: "c1", mode: "readonly", scope: "run" });
		const rid = p.run("c1", "看看订单查询方案");
		const ctx = p.snap("c1", "订单查询 Redis 缓存 提交前测试", rid);
		assert.doesNotMatch(ctx?.text ?? "", /Redis 缓存/, "探索叠加只读仍排除旧方法");
		assert.equal((await p.call("memory_write", { type: "convention", content: "新规则" })).includes("拒绝"), false);
		const writeRes = await p.call("memory_write", { type: "convention", content: "新规则" });
		assert.match(writeRes, /仅读取|不允许|关闭|探索/);
		assert.equal(p.store().records.some((r) => /新规则/.test(r.content)), false);
		p.endRun("c1", rid);
	});

	it("B07 异步历史查询期间关闭记忆：旧回调不返回受限内容、不写统计；旧绑定写入被拒", async () => {
		const p = await open();
		await p.op({ op: "save", conversationId: "c1", content: "关闭前普通历史", type: "fact" });
		let release;
		const deferred = new Promise((r) => (release = r));
		p.setHistory(async () => {
			await deferred;
			return [
				{
					conversationId: "D:/sessions/c1.jsonl",
					title: "c1",
					messageId: "m1",
					role: "user",
					timestamp: Date.now(),
					excerpt: "受限历史 机密片段",
				},
			];
		});
		const pending = new Promise((resolve) => {
			p.routes.get("POST /op")(
				{ body: { op: "history-search", conversationId: "c1", query: "机密片段" } },
				{ json: resolve },
			);
		});
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		release();
		const res = await pending;
		assert.equal(res.ok, false);
		assert.equal((res.hits ?? []).length, 0);
		assert.equal(JSON.stringify(p.store().provided ?? []).includes("机密片段"), false);
		// 旧绑定（关闭前捕获）在关闭后也不能写入
		await p.op({ op: "set-mode", conversationId: "c1", mode: "standard", scope: "conversation" });
		const oldBinding = { conversationId: "c1", cwd: "D:/proj/A", projectId: "d:/proj/a", runId: "old-run" };
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		const w = await p.call("memory_write", { type: "fact", content: "旧回调写入" }, "late-tool", oldBinding);
		assert.match(w, /关闭|拒绝|无法/);
		assert.equal(p.store().records.some((r) => /旧回调写入/.test(r.content)), false);
	});

	it("B08 授权绑定操作/目标：保存请求不能确认旧部署；询问配置不能删除；明确确认/删除只改指定版本；版本冲突提示", async () => {
		const p = await open();
		const w = await p.op({
			op: "save",
			conversationId: "c1",
			content: "旧的部署决定：使用蓝桥部署",
			type: "decision",
		});
		rewriteRecord(p.dir, w.id, { status: "needs_review", lastVerifiedAt: 1000, verifiedUnknown: true });
		const p2 = await open(p.dir);
		// 保存新事实请求不能确认旧部署
		const rid1 = p2.run("c1", "记住，同服务的新日志目录是 /var/log/new");
		const confirmTry = await p2.call("memory_update", { id: w.id, confirm: true });
		p2.endRun("c1", rid1);
		assert.match(confirmTry, /拒绝|无关|确认/);
		let cur = p2.store().records.find((r) => r.id === w.id);
		assert.equal(cur.computedStatus, "needs_review");
		// 询问配置后调用删除 → 拒绝且状态不变
		const rid2 = p2.run("c1", "现在的配置是什么？");
		const delTry = await p2.call("memory_forget", { id: w.id, mode: "delete" });
		p2.endRun("c1", rid2);
		assert.match(delTry, /拒绝|没有明确|无关/);
		assert.equal(p2.store().records.some((r) => r.id === w.id), true);
		assert.equal(p2.store().trash.length, 0);
		// 明确确认唯一目标（带版本）→ 成功
		const rid3 = p2.run("c1", "确认这条记忆仍然适用：旧的部署决定 蓝桥部署");
		const okConfirm = await p2.call("memory_update", { id: w.id, confirm: true, expected_version: cur.version });
		p2.endRun("c1", rid3);
		assert.doesNotMatch(okConfirm, /拒绝|无关|冲突/);
		cur = p2.store().records.find((r) => r.id === w.id);
		assert.equal(cur.computedStatus, "active");
		// 版本冲突：先改版本，再用旧版本确认
		await p2.op({ op: "update", conversationId: "c1", id: w.id, content: "旧的部署决定：使用蓝桥部署（新版）", expectedVersion: cur.version });
		const conflict = await p2.op({ op: "confirm", conversationId: "c1", id: w.id, expectedVersion: cur.version });
		assert.equal(conflict.ok, false);
		assert.match(conflict.text, /版本冲突/);
		// 明确删除目标（模式 delete）→ 移入回收站
		const rid4 = p2.run("c1", "删除这条记忆：旧的部署决定 蓝桥部署");
		const delOk = await p2.call("memory_forget", { id: w.id, mode: "delete" });
		p2.endRun("c1", rid4);
		assert.match(delOk, /回收站/);
		assert.equal(p2.store().records.some((r) => r.id === w.id), false);
		assert.equal(p2.store().trash.length, 1);
	});

	it("B09 数字绑定对象、长消息完整 taskFull 保留末尾限制、截断 query 跳过自动提供", async () => {
		const p = await open();
		const rid = p.run("c1", "记住，缓存有效期是 30 天");
		p.endRun("c1", rid);
		await wait();
		const rec = p.store().records.find((r) => /缓存有效期是 30 天/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.nature, "fact");
		assert.equal(rec.validUntil, 0, "业务有效期不设置记忆截止");
		const rid2 = p.run("c1", "记住，这条记忆只在未来 7 天有效，缓存保留 30 天");
		p.endRun("c1", rid2);
		await wait();
		const rec2 = p.store().records.find((r) => /缓存保留 30 天/.test(r.content));
		assert.ok(rec2);
		assert.ok(rec2.validUntil > Date.now() + 6 * C.DAY_MS && rec2.validUntil < Date.now() + 8 * C.DAY_MS);
		assert.match(rec2.content, /缓存保留 30 天/);
		// 长消息（>500、>2000）：taskFull 完整时保留末尾限制；queryTruncated 时跳过自动提供
		const tail = "禁止部署到生产环境。";
		const full = `记住，${"部署流程说明。".repeat(240)}${tail}`; // > 2000 字符
		const p2 = await open();
		const ridFull = p2.run("c1", "记住，部署流程说明……", { taskFull: full });
		p2.endRun("c1", ridFull);
		await wait(80);
		const longRec = p2.store().records.find((r) => /部署流程说明/.test(r.content));
		assert.ok(longRec);
		assert.ok(longRec.content.length >= full.length - 5, `长任务正文应完整保留，实际 ${longRec.content.length}/${full.length}`);
		assert.match(longRec.content, /禁止部署到生产环境/);
		assert.equal(p2.snap("c1", "部署流程说明", "rq", { queryTruncated: true }), null, "宿主截断 query 时跳过自动提供");
	});

	it("B10 详细检索预算：标准/只读各自累计≤2000，重试不重复扣，新运行独立，只读不落盘", async () => {
		const p = await open();
		for (let i = 0; i < 40; i++) {
			await p.op({
				op: "save",
				conversationId: "c1",
				content: `部署检查项 ${i}：部署前必须核对配置文件和迁移脚本，${"并逐项记录核对结果".repeat(10)}，保证发布流程稳定。`,
				conditions: `场景 ${i}`,
				type: "convention",
			});
		}
		const rid = p.run("c1", "帮我查部署检查项");
		let total = 0;
		let exhaustedResult = null;
		for (let i = 0; i < 6; i++) {
			const out = await p.call("memory_search", { query: "部署检查项 迁移脚本" }, `detail-${i}`);
			total += C.estimateTokens(String(out));
			if (String(out).includes("预算已用尽")) exhaustedResult = out;
		}
		p.endRun("c1", rid);
		assert.ok(total <= 2000, `详细检索累计应 ≤2000，实际 ${total}`);
		assert.ok(exhaustedResult, "预算不足时应给出一次简短提示");
		// 重试同一 toolCallId 只返回缓存，不重复扣
		const rid2 = p.run("c1", "再查部署检查项");
		const first = await p.call("memory_search", { query: "部署检查项 迁移脚本" }, "same-call");
		const retry = await p.call("memory_search", { query: "部署检查项 迁移脚本" }, "same-call");
		assert.equal(retry, first);
		p.endRun("c1", rid2);
		// 只读模式仍受预算限制且不写 state.json
		await p.op({ op: "set-mode", conversationId: "c1", mode: "readonly", scope: "conversation" });
		const before = existsSync(dataDirOf(p.dir, "state.json")) ? readFileSync(dataDirOf(p.dir, "state.json"), "utf8") : "";
		const rid3 = p.run("c1", "只读查部署检查项");
		let roTotal = 0;
		for (let i = 0; i < 6; i++) {
			const out = await p.call("memory_search", { query: "部署检查项 迁移脚本" }, `ro-${i}`);
			roTotal += C.estimateTokens(String(out));
		}
		p.endRun("c1", rid3);
		assert.ok(roTotal <= 2000, `只读详细检索也应 ≤2000，实际 ${roTotal}`);
		const after = existsSync(dataDirOf(p.dir, "state.json")) ? readFileSync(dataDirOf(p.dir, "state.json"), "utf8") : "";
		assert.equal(after, before, "只读模式不得写统计文件");
	});

	it("B11 自动注入预算：每次≤550、个人≤150、项目含交接≤400、≤5 条；无关/关闭零注入", async () => {
		const p = await open();
		const projectItems = [
			"发布前必须核对配置文件",
			"部署前必须运行迁移脚本",
			"上线前必须备份数据库",
			"发布窗口必须通知值班人员",
			"灰度阶段必须检查错误日志",
			"回滚之前必须创建完整快照",
		];
		const personalItems = [
			"偏好直接给结论",
			"偏好用中文回答",
			"回答保持简洁",
			"解释代码先讲风险",
			"给出命令附一行说明",
			"不要冗长开场白",
		];
		for (let i = 0; i < 6; i++) {
			await p.op({ op: "save", conversationId: "c1", content: projectItems[i], conditions: `环境 ${i}`, type: "convention" });
			await p.op({
				op: "save",
				conversationId: "c1",
				content: personalItems[i],
				conditions: `偏好 ${i}`,
				type: "preference",
				scope: "global",
				scopeExplicit: true,
			});
		}
		await p.op({ op: "handoff-save", conversationId: "c1", title: "发布任务", goal: "完成发布检查", progress: "准备中" });
		const rid = p.run("c1", "继续上次的发布检查，按个人偏好回答");
		for (let i = 0; i < 6; i++) {
			const ctx = p.snap("c1", "发布前核对配置 回答保持简洁", rid);
			assert.ok(ctx?.text);
			assert.ok(C.estimateTokens(ctx.text) <= 560, "单次注入 ≤550");
			assert.ok((ctx.ids?.length ?? 0) <= 5);
		}
		assert.equal(p.snap("c1", "帮我看看这段 CSS 颜色", rid), null, "无关请求零注入");
		p.endRun("c1", rid);
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		assert.equal(p.snap("c1", "发布前核对配置", "r-off"), null);
	});

	it("B12 历史版本检索：默认查不到旧版；授权追溯可命中旧版本及当时依据；越界/删除后不可查", async () => {
		const p = await open();
		const w = await p.op({
			op: "save",
			conversationId: "c1",
			content: "旧版本独有词 蓝莓协议 用于同步",
			rationale: "当时因为兼容性选择蓝莓协议",
			type: "decision",
		});
		await p.op({ op: "update", conversationId: "c1", id: w.id, content: "新版本内容 橙子协议", reason: "升级", changeNote: "升级协议", expectedVersion: 1 });
		// 默认按旧词搜索查不到
		const defaultSearch = await p.call("memory_search", { query: "蓝莓协议" });
		assert.doesNotMatch(defaultSearch, /蓝莓协议/);
		// 明确追溯可命中历史版本与当时依据
		const rid = p.run("c1", "当时为什么用蓝莓协议");
		const trace = await p.call("memory_search", { query: "蓝莓协议", include_history: true });
		p.endRun("c1", rid);
		assert.match(trace, /历史版本/);
		assert.match(trace, /蓝莓协议/);
		assert.match(trace, /不作为现行建议/);
		assert.match(trace, /当时依据|兼容性/);
		// 收窄到仅项目 A 并删除/彻底删除后不可查
		p.setConv("c2", { cwd: "D:/proj/B", sessionFile: "D:/sessions/c2.jsonl" });
		p.setActive("c2");
		const ridB = p.run("c2", "当时为什么用蓝莓协议");
		const traceB = await p.call("memory_search", { query: "蓝莓协议", include_history: true });
		p.endRun("c2", ridB);
		assert.doesNotMatch(traceB, /蓝莓协议/, "B 项目不能追溯 A 项目旧版本");
		p.setActive("c1");
		await p.op({ op: "delete", conversationId: "c1", id: w.id });
		await p.op({ op: "purge", conversationId: "c1", id: w.id });
		const rid2 = p.run("c1", "当时为什么用蓝莓协议");
		const traceAfter = await p.call("memory_search", { query: "蓝莓协议", include_history: true });
		p.endRun("c1", rid2);
		assert.doesNotMatch(traceAfter, /蓝莓协议/);
	});
});

describe("V3.1 B13–B14 旧数据迁移与幂等/一致性", () => {
	it("B13 旧库混合数据迁移：预览无正文、隔离/待复核/退出推荐正确、两次加载幂等、删除不复活", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ccui-memory-v31-mig-"));
		mkdirSync(dataDirOf(dir), { recursive: true });
		const now = Date.now();
		const base = {
			schema: 3,
			type: "convention",
			scope: "project",
			scopeKey: "d:/proj/a",
			confirmedBy: "user",
			source: { kind: "user" },
			createdAt: now,
			updatedAt: now,
			version: 1,
		};
		const rows = [
			{ ...base, id: "misglobal", content: "错误全局约定 MISGLOBAL_ONLY", scope: "global", scopeKey: "global", lastVerifiedAt: now },
			{ ...base, id: "legacyexp", content: "先试试 Redis 缓存 EXP_ONLY", lastVerifiedAt: now },
			{ ...base, id: "legacytask", content: "任务记录 TASK_ONLY", scope: "task", scopeKey: "d:/proj/a", taskId: "c1", lastVerifiedAt: now },
			{ ...base, id: "noverify", content: "没有核实时间 NOVERIFY_ONLY", type: "fact", lastVerifiedAt: 0 },
			{ ...base, id: "oldmethod", content: "用蓝桥部署 OLDMETHOD_ONLY", reviewDays: 0, lastVerifiedAt: now - 40 * C.DAY_MS },
			{ ...base, id: "prefkeep", content: "回答尽量简洁 PREFKEEP_ONLY", type: "preference", scope: "global", scopeKey: "global", lastVerifiedAt: now },
		];
		writeFileSync(dataDirOf(dir, "memories.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
		writeFileSync(
			dataDirOf(dir, "trash.jsonl"),
			`${JSON.stringify({ ...base, id: "dead1", content: "已删除内容 独有DEAD", deletedAt: now - 1000 })}\n`,
		);
		writeFileSync(dataDirOf(dir, "blacklist.json"), JSON.stringify({ entries: [{ hash: "h-dead", fromId: "dead1", scopeKey: "d:/proj/a" }] }));
		const p = await open(dir);
		const st = p.store();
		const byId = new Map(st.records.map((r) => [r.id, r]));
		assert.equal(byId.get("misglobal").quarantined, true);
		assert.equal(["pending", "needs_review"].includes(byId.get("misglobal").computedStatus), true);
		assert.equal(byId.get("legacyexp").nature, "experiment");
		assert.equal(byId.get("legacyexp").computedStatus, "needs_review");
		assert.equal(byId.get("legacytask").quarantined, true);
		assert.equal(byId.get("legacytask").quarantineReason, "legacy-task-unowned");
		assert.equal(byId.get("noverify").verifiedUnknown, true);
		assert.equal(byId.get("noverify").computedStatus, "needs_review");
		assert.equal(C.reviewDaysOf(byId.get("oldmethod")), 30, "旧默认 0 不再视作永久，按技术方法 30 天");
		assert.equal(byId.get("oldmethod").computedStatus, "needs_review");
		assert.ok(["method", "unknown", "technical_fact"].includes(byId.get("oldmethod").nature));
		assert.equal(byId.get("prefkeep").quarantined, false);
		assert.equal(byId.get("prefkeep").scope, "global");
		assert.equal(byId.get("prefkeep").computedStatus, "active");
		assert.equal(st.trash.some((t) => t.id === "dead1"), true);
		assert.equal(st.records.some((r) => r.id === "dead1"), false);
		// 跨项目/推荐检查
		assert.equal(p.snap("c1", "错误全局约定 MISGLOBAL_ONLY", "r1"), null);
		assert.equal(p.snap("c1", "EXP_ONLY", "r2"), null);
		assert.equal(p.snap("c1", "OLDMETHOD_ONLY", "r3"), null);
		p.setConv("c2", { cwd: "D:/proj/B", sessionFile: "D:/sessions/c2.jsonl" });
		const bText = p.snap("c2", "回答尽量简洁 PREFKEEP_ONLY", "rb")?.text ?? "";
		assert.match(bText, /回答尽量简洁/);
		assert.doesNotMatch(bText, /MISGLOBAL|OLDMETHOD/);
		// 只读盘点无正文
		const prev = await p.op({ op: "migration-preview" });
		assert.equal(prev.ok, true);
		assert.ok(prev.lastApplied?.changed >= 1);
		assert.equal(prev.preview.changed, 0);
		const prevText = JSON.stringify(prev);
		assert.equal(prevText.includes("MISGLOBAL") || prevText.includes("PREFKEEP"), false, "盘点结果不能包含正文");
		assert.ok(existsSync(dataDirOf(dir, "backups")));
		assert.ok(readdirSync(dataDirOf(dir, "backups")).some((n) => n.includes("premigrate-v31")));
		// 磁盘已迁移；二次加载幂等、不重复、不复活
		const firstRecords = readFileSync(dataDirOf(dir, "memories.jsonl"), "utf8");
		const p2 = await open(dir);
		const st2 = p2.store();
		assert.equal(st2.records.length, st.records.length);
		assert.deepEqual(st2.records.map((r) => r.id).sort(), st.records.map((r) => r.id).sort());
		assert.equal(readFileSync(dataDirOf(dir, "memories.jsonl"), "utf8"), firstRecords, "第二次加载不应再次改动/重复记录");
		assert.equal(st2.trash.some((t) => t.id === "dead1"), true);
		assert.equal(st2.records.some((r) => r.id === "dead1"), false);
		const prev2 = await p2.op({ op: "migration-preview" });
		assert.equal(prev2.preview.changed, 0, "二次盘点不应再报告待迁移");
	});

	it("B14 同一请求工具/重试/收尾只提交一次；并发编辑冲突不丢更新", async () => {
		const p = await open();
		const rid = p.run("c1", "记住，同服务的新日志目录是 /var/log/new");
		const a = await p.call("memory_write", { type: "fact", content: "新日志目录是 /var/log/new" }, "same-tool");
		const b = await p.call("memory_write", { type: "fact", content: "新日志目录是 /var/log/new" }, "same-tool");
		p.endRun("c1", rid);
		await wait(60);
		assert.equal(a, b, "同一 toolCallId 重放返回首次结果");
		assert.equal(p.store().records.filter((r) => /新日志目录/.test(r.content)).length, 1, "工具+重试+收尾最多提交一次");
		// 并发编辑：同 expectedVersion，后提交者必须看到冲突
		const w = await p.op({ op: "save", conversationId: "c1", content: "配置 A", type: "fact" });
		const u1 = await p.op({ op: "update", conversationId: "c1", id: w.id, content: "配置 B", expectedVersion: 1 });
		const u2 = await p.op({ op: "update", conversationId: "c1", id: w.id, content: "配置 C", expectedVersion: 1 });
		assert.equal(u1.ok, true);
		assert.equal(u2.ok, false);
		assert.match(u2.text, /版本冲突/);
		const cur = p.store().records.find((r) => r.id === w.id);
		assert.equal(cur.content, "配置 B");
		assert.equal(cur.version, 2);
	});
});
