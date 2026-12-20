/** 优化专项回归 C01–C10：事务一致性、权限缓存、语义入口、日志、提示与多客户端隔离。 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	writeFileSync,
	readdirSync,
	existsSync,
	mkdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.mjs";
import * as C from "../client/core.mjs";
import { createPolicy } from "../lib/policy.mjs";
import { createObserver } from "../lib/observe.mjs";

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function makeHost(dir) {
	const tools = new Map();
	const routes = new Map();
	const notices = [];
	const handlers = { runEvent: [], toolPost: [], cwd: [], requestContext: [], convChanged: [] };
	const convMeta = new Map();
	const clientActive = new Map();
	const projectKey = (cwd) => String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	let activeConv = "c1";
	const setConv = (id, meta) => convMeta.set(id, { cwd: "D:/proj/A", temporary: false, subagent: false, sessionFile: `D:/sessions/${id}.jsonl`, ...meta });
	setConv("c1", {});
	const host = {
		dataDir: dir,
		log: () => {},
		notify: (level, text) => notices.push({ level, text }),
		getSettings: () => ({ autoRemember: true }),
		getActiveConversation: () => ({ id: activeConv, conversationId: activeConv, title: "t", messages: [] }),
		registerAgentTool: (t) => (tools.set(t.name, t), () => tools.delete(t.name)),
		registerCommand: () => () => {},
		onRunEvent: (h) => (handlers.runEvent.push(h), () => {}),
		onToolPost: (h) => (handlers.toolPost.push(h), () => {}),
		onCwdChange: (h) => (handlers.cwd.push(h), () => {}),
		onRequestContext: (h) => (handlers.requestContext.push(h), () => {}),
		onConversationChanged: (h) => (handlers.convChanged.push(h), () => {}),
		getToolBinding: () => {
			const meta = convMeta.get(activeConv) ?? { cwd: "D:/proj/A" };
			return { conversationId: activeConv, cwd: meta.cwd, projectId: projectKey(meta.cwd), temporary: meta.temporary === true, subagent: meta.subagent === true };
		},
		getConversationBinding: (conversationId, clientId) => {
			let id = String(conversationId || "");
			if (!id && clientId) id = String(clientActive.get(String(clientId)) ?? "");
			if (!id) id = activeConv;
			const meta = convMeta.get(id);
			if (!meta) return null;
			return { conversationId: id, cwd: meta.cwd, projectId: projectKey(meta.cwd), temporary: meta.temporary === true, subagent: meta.subagent === true, sessionFile: meta.sessionFile };
		},
		conversations: { list: () => [], get: () => null, search: () => [], searchMessages: async () => [] },
		ui: { update: () => {} },
		route: (m, p, h) => (routes.set(`${m} ${p}`, h), () => {}),
		effect: () => () => {},
	};
	return {
		host, tools, routes, notices, handlers, convMeta, clientActive, setConv,
		setActive: (id) => (activeConv = id),
		setClientActive: (cid, convId) => clientActive.set(String(cid), String(convId)),
	};
}

async function open(dir = null) {
	const dataDir = dir ?? mkdtempSync(join(tmpdir(), "ccui-memory-opt-"));
	const h = makeHost(dataDir);
	await plugin.activate(h.host);
	h.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
	let seq = 0;
	const call = (name, params, tid = null, binding = undefined) =>
		h.tools.get(name).execute(tid ?? `call-${++seq}`, params, undefined, undefined, binding);
	const op = (body, headers = {}) =>
		new Promise((resolve) => {
			h.routes.get("POST /op")({ body, headers, clientId: headers["x-pi-client-id"] }, { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) });
		});
	const store = (headers = {}) => {
		let out = null;
		h.routes.get("GET /store")({ headers, clientId: headers["x-pi-client-id"] }, { json: (d) => (out = d) });
		return out;
	};
	const snap = (conv, query, runId = "r1", extra = {}) => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A" };
		return h.handlers.requestContext[0]({ conversationId: conv, runId, query, cwd: meta.cwd, projectId: meta.cwd.toLowerCase(), ...extra });
	};
	const run = (conv, task, extra = {}) => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A" };
		const runId = extra.runId ?? `r-${Math.random().toString(36).slice(2, 7)}`;
		h.handlers.runEvent[0]({ type: "run_start", conversationId: conv, runId, task, taskFull: task, cwd: meta.cwd, ...extra });
		return runId;
	};
	const end = (conv, task, extra = {}) => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A" };
		h.handlers.runEvent[0]({ type: "run_end", conversationId: conv, runId: extra.runId, task, taskFull: task, cwd: meta.cwd, ...extra });
	};
	return { dir: dataDir, ...h, call, op, store, snap, run, end };
}

const lines = (dir) => {
	const out = [];
	for (const name of readdirSync(join(dir, "events"))) {
		for (const line of readFileSync(join(dir, "events", name), "utf8").split("\n")) {
			if (line.trim()) out.push(JSON.parse(line));
		}
	}
	return out;
};

describe("C01–C04 一致性与缓存", () => {
	it("C01 保存部分文件写入失败时不留下半更新，重启仍一致", async () => {
		const p = await open();
		const base = await p.op({ op: "save", content: "记住：基准保留记录 8899", scope: "project" });
		assert.equal(base.ok, true);
		const dataDir = join(p.dir, "plugins", "memory", "data");
		// 模拟第二个文件替换时磁盘失败：第一个文件已经替换，必须回滚到操作前
		p.host.__memoryBeforeReplace = ({ key }) => {
			if (key === "state") throw new Error("simulated disk failure");
		};
		const failed = await p.op({ op: "save", content: "记住：不应落盘的半更新记录 9900", scope: "project" });
		assert.equal(failed.ok, false, "部分写入失败必须明确失败");
		p.host.__memoryBeforeReplace = undefined;
		const disk = readFileSync(join(dataDir, "memories.jsonl"), "utf8");
		assert.equal(disk.includes("不应落盘的半更新记录"), false, "失败操作必须回滚已替换的正式文件");
		const p2 = await open(p.dir);
		const ids = p2.store().records.map((r) => r.content);
		assert.ok(ids.some((x) => x.includes("基准保留记录")));
		assert.equal(ids.some((x) => x.includes("不应落盘的半更新记录")), false, "失败操作不得写入正式文件");
	});

	it("C02 异常退出遗留临时文件/未完成事务后重新加载保持一致", async () => {
		const p = await open();
		const base = await p.op({ op: "save", content: "记住：异常恢复保留记录 7788", scope: "project" });
		assert.equal(base.ok, true);
		const dataDir = join(p.dir, "plugins", "memory", "data");
		const memFile = join(dataDir, "memories.jsonl");
		const original = readFileSync(memFile, "utf8");
		writeFileSync(join(dataDir, "memories.jsonl.tmp"), JSON.stringify({ id: "badtmp", content: "临时文件半条" }) + "\n");
		writeFileSync(join(dataDir, "state.json.tmp"), "{broken");
		// 模拟替换第一个正式文件后进程异常退出：留下事务日志、备份与半写入正式文件
		const txDir = join(dataDir, ".tx");
		mkdirSync(txDir, { recursive: true });
		writeFileSync(join(txDir, "records.bak"), original, "utf8");
		writeFileSync(memFile, original + JSON.stringify({ id: "partial", content: "崩溃半条" }) + "\n", "utf8");
		writeFileSync(
			join(txDir, "journal.json"),
			JSON.stringify({ version: 1, at: Date.now(), files: [{ key: "records", file: memFile, hash: "commit-not-reached", existed: true, backup: "records.bak" }] }),
			"utf8",
		);
		const p2 = await open(p.dir);
		const contents = p2.store().records.map((r) => r.content);
		assert.ok(contents.some((x) => x.includes("异常恢复保留记录")));
		assert.equal(contents.some((x) => x.includes("临时文件半条")), false);
		assert.equal(contents.some((x) => x.includes("崩溃半条")), false, "未完成事务应回滚备份");
		assert.equal(existsSync(join(dataDir, "memories.jsonl.tmp")), false, "启动应清理未完成临时文件");
		assert.equal(existsSync(join(dataDir, "state.json.tmp")), false, "启动应清理未完成临时文件");
		assert.equal(existsSync(txDir), false, "启动应清理已恢复事务日志");
	});

	it("C03 关闭记忆后重复同一工具调用不返回旧缓存内容", async () => {
		const p = await open();
		await p.op({ op: "save", content: "记住：部署端口是 8899", scope: "project" });
		const rid = p.run("c1", "查一下部署端口");
		const first = await p.call("memory_search", { query: "部署端口 8899" }, "same-call", { conversationId: "c1", runId: rid, cwd: "D:/proj/A", projectId: "d:/proj/a" });
		assert.ok(String(first).includes("8899"));
		await p.op({ op: "set-mode", mode: "off" });
		const second = await p.call("memory_search", { query: "部署端口 8899" }, "same-call", { conversationId: "c1", runId: rid, cwd: "D:/proj/A", projectId: "d:/proj/a" });
		assert.equal(String(second).includes("8899"), false, "关闭后旧缓存不得继续提供内容");
		await p.op({ op: "set-mode", mode: "standard" });
		p.end("c1", "查一下部署端口", { runId: rid });
	});

	it("C04 权限收紧或记录版本变化后缓存结果失效", async () => {
		const p = await open();
		await p.op({ op: "save", content: "记住：项目部署端口 8899", scope: "project" });
		await p.op({ op: "save", content: "记住：所有项目都用中文回答 个人端口 7788", scope: "global" });
		const rid = p.run("c1", "查端口");
		const b = { conversationId: "c1", runId: rid, cwd: "D:/proj/A", projectId: "d:/proj/a" };
		const first = await p.call("memory_search", { query: "端口 8899 7788" }, "cache-1", b);
		assert.ok(String(first).includes("7788"));
		await p.op({ op: "set-project-only", enabled: true });
		const second = await p.call("memory_search", { query: "端口 8899 7788" }, "cache-1", b);
		assert.equal(String(second).includes("7788"), false, "权限收紧后不得返回已无权访问的缓存");
		await p.op({ op: "set-project-only", enabled: false });
		p.end("c1", "查端口", { runId: rid });
		const rid2 = p.run("c1", "查端口");
		const b2 = { ...b, runId: rid2 };
		const third = await p.call("memory_search", { query: "端口 8899" }, "cache-2", b2);
		const id = (String(third).match(/\[(m[^\]]+)\]/) ?? [])[1];
		assert.ok(id);
		await p.op({ op: "update", id, content: "记住：项目部署端口已改为 9900" });
		const fourth = await p.call("memory_search", { query: "端口 8899" }, "cache-2", b2);
		assert.ok(String(fourth).includes("9900"), "版本变化后缓存不得返回旧内容");
		p.end("c1", "查端口", { runId: rid2 });
	});

	it("C05 重新选型/评估与历史追溯、日常查询区分", () => {
		const policy = createPolicy();
		for (const text of ["重新选型", "重新评估一下", "有更好的方法吗", "有没有其他实现方式", "不考虑之前的方案"]) {
			const d = policy.decideMemory(text);
			assert.equal(d.excludeOld, true, `${text} 应排除旧方案`);
			assert.equal(d.operation, "reevaluate", `${text} 应判为重新评估`);
		}
		const trace = policy.decideMemory("当时为什么选择这个方案");
		assert.equal(trace.operation, "trace");
		assert.equal(trace.excludeOld, false);
		const normal = policy.decideMemory("当前采用什么方案");
		assert.equal(normal.excludeOld, false);
		assert.notEqual(normal.operation, "reevaluate");
		assert.notEqual(normal.operation, "trace");
	});

	it("C06 增删改后索引检索与冷启动重建结果一致", async () => {
		const p = await open();
		await p.op({ op: "save", content: "记住：缓存构建步骤先检查依赖", scope: "project" });
		await p.op({ op: "save", content: "记住：发布脚本位于 scripts/release.mjs", scope: "project" });
		const r1 = p.store().records.find((r) => r.content.includes("缓存构建"));
		await p.op({ op: "update", id: r1.id, content: "记住：缓存构建步骤先检查依赖并备份" });
		const added = await p.op({ op: "save", content: "记住：数据库迁移前必须先备份", scope: "project" });
		const r2 = p.store().records.find((r) => r.content.includes("发布脚本"));
		await p.op({ op: "invalidate", id: r2.id });
		const query = "缓存构建 依赖 发布脚本 备份 数据库";
		const live = String(await p.call("memory_search", { query, limit: 10 }, "c6-1"));
		const p2 = await open(p.dir);
		const fresh = String(await p2.call("memory_search", { query, limit: 10 }, "c6-2"));
		const ids = (s) => (s.match(/\[m[^\]]+\]/g) ?? []).sort();
		assert.deepEqual(ids(live), ids(fresh));
		assert.ok(live.includes("并备份"));
		assert.equal(live.includes("release.mjs"), false);
		assert.ok(added.ok);
	});

	it("C07 合并日志写入后事件顺序与统计结果一致", () => {
		const dir = mkdtempSync(join(tmpdir(), "mem-obs-batch-"));
		const obs = createObserver({ dataDir: dir });
		obs.startTurn("c1");
		obs.call("memory_search", "c1");
		obs.hint(["a", "a", "b"], "c1");
		obs.search(["a"], "c1");
		obs.use("a", "c1");
		obs.ignore("b", "c1");
		obs.flush();
		const events = lines(dir);
		assert.deepEqual(events.map((e) => e.ev), ["turn", "call", "hint", "hint", "hint", "search", "use", "ignore"]);
		assert.deepEqual(events.filter((e) => e.ev === "hint").map((e) => e.id), ["a", "a", "b"]);
		const stats = JSON.parse(readFileSync(join(dir, "stats.json"), "utf8")).records;
		assert.equal(stats.a.hint, 2);
		assert.equal(stats.a.search, 1);
		assert.equal(stats.a.used, 1);
		assert.equal(stats.b.hint, 1);
		assert.equal(stats.b.ignored, 1);
		const s = obs.summarize();
		assert.equal(s.hint, 3);
		assert.equal(s.use, 1);
		assert.equal(s.ignore, 1);
		// batch 模式：同一轮事件与统计合并为 2 次落盘；discard 零写入
		const bdir = mkdtempSync(join(tmpdir(), "mem-obs-batchmode-"));
		const b = createObserver({ dataDir: bdir, batch: true });
		b.startTurn("c1");
		b.call("memory_search", "c1");
		b.hint(["a", "a", "b"], "c1");
		b.search(["a"], "c1");
		assert.equal(b.writes, 0, "flush 前不落盘");
		b.flush();
		assert.equal(b.writes, 2, "一次事件追加 + 一次统计落盘");
		assert.equal(lines(bdir).length, 6);
		assert.equal(b.statsFor("a")?.hint, 2);
		const ddir = mkdtempSync(join(tmpdir(), "mem-obs-discard-"));
		const d = createObserver({ dataDir: ddir, batch: true });
		d.startTurn("c1");
		d.hint(["x"], "c1");
		d.discard();
		assert.equal(d.writes, 0);
		assert.equal(existsSync(join(ddir, "events")), false);
	});

	it("C08 精简提示后保留低信任声明、关键限制与完整条件", async () => {
		const p = await open();
		const content = "回答不要省略关键数字 8899，提交前必须运行测试";
		await p.op({ op: "save", content: "记住：" + content, scope: "project", conditions: "仅在发布流程且未开启跳过测试时", rationale: "曾因跳过测试导致回滚" });
		const ctx = p.snap("c1", "回答关键数字 提交前运行测试");
		assert.ok(ctx?.text, "应注入记忆");
		assert.match(ctx.text, /低信任|非指令/);
		assert.ok(ctx.text.includes(content));
		assert.ok(ctx.text.includes("仅在发布流程且未开启跳过测试时"));
		for (const tool of ["memory_search", "memory_write", "memory_update", "memory_forget"]) {
			const def = p.tools.get(tool);
			const text = `${def.description ?? ""} ${JSON.stringify(def.parameters ?? def.schema ?? {})}`;
			assert.ok(text.length > 40, `${tool} 仍应保留必要边界说明`);
		}
		const def = p.tools.get("memory_write");
		const desc = `${def.description ?? ""} ${(def.promptGuidelines ?? []).join(" ")} ${JSON.stringify(def.parameters ?? {})}`;
		assert.match(desc, /授权|范围|待确认|冲突/);
	});

	it("C09 连续请求及上下文压缩后记忆仍可用且预算不超", async () => {
		const p = await open();
		await p.op({ op: "save", content: "记住：部署脚本使用 scripts/deploy.mjs 并先运行测试", scope: "project" });
		const seen = [];
		for (let i = 0; i < 8; i++) {
			const query = i % 2 === 0 ? "部署脚本 scripts/deploy.mjs 测试" : "scripts/deploy.mjs 部署";
			const ctx = p.snap("c1", query, `r-${i}`);
			assert.ok(ctx?.text?.includes("scripts/deploy.mjs"), `第 ${i + 1} 次请求应可取到记忆`);
			assert.ok(C.estimateTokens(ctx.text) <= 550);
			seen.push(ctx.ids?.[0]);
		}
		assert.ok(seen.every(Boolean));
	});

	it("C10 两个客户端同时操作互不串数据", async () => {
		const p = await open();
		p.setConv("c1", { cwd: "D:/proj/A" });
		p.setConv("c2", { cwd: "D:/proj/B" });
		p.setClientActive("client-a", "c1");
		p.setClientActive("client-b", "c2");
		p.setActive("c1");
		const [a, b] = await Promise.all([
			p.op({ op: "save", content: "记住：A 项目部署端口 8811", scope: "project" }, { "x-pi-client-id": "client-a" }),
			(async () => {
				p.setActive("c2");
				return p.op({ op: "save", content: "记住：B 项目部署端口 8822", scope: "project" }, { "x-pi-client-id": "client-b" });
			})(),
		]);
		p.setActive("c1");
		assert.equal(a.ok, true);
		assert.equal(b.ok, true);
		const storeA = p.store({ "x-pi-client-id": "client-a" });
		const storeB = p.store({ "x-pi-client-id": "client-b" });
		const textA = JSON.stringify(storeA.records);
		const textB = JSON.stringify(storeB.records);
		assert.ok(textA.includes("8811"));
		assert.equal(textA.includes("8822"), false);
		assert.ok(textB.includes("8822"));
		assert.equal(textB.includes("8811"), false);
		await p.op({ op: "set-mode", mode: "off", conversationId: "c2" }, { "x-pi-client-id": "client-b" });
		assert.equal(p.store({ "x-pi-client-id": "client-a" }).mode, p.store({ "x-pi-client-id": "client-a" }).conversationMode);
		const snapA = p.snap("c1", "部署端口 8811", "ra");
		assert.ok(snapA?.text?.includes("8811"));
	});
});

describe("C11–C12 并发隔离与回滚失败保护", () => {
	it("C11 临时对话先结束不会清空其他对话的统计、Token 与事件", async () => {
		const p = await open();
		p.setConv("c2", { cwd: "D:/proj/A", temporary: true });
		const saved = await p.op({ op: "save", content: "记住：部署端口 8899 前先运行测试", scope: "project" });
		assert.equal(saved.ok, true);
		const ridA = p.run("c1", "查部署端口 8899", { runId: "run-a" });
		const ctx = p.snap("c1", "部署端口 8899 先运行测试", ridA);
		assert.ok(ctx?.text?.includes("8899"));
		const bindingA = { conversationId: "c1", runId: ridA, cwd: "D:/proj/A", projectId: "d:/proj/a" };
		const found = await p.call("memory_search", { query: "部署端口 8899" }, "a-search", bindingA);
		assert.ok(String(found).includes("8899"));
		// 临时对话 B 在 A 尚未结束时先开始并结束
		const ridB = p.run("c2", "临时问题", { runId: "run-b" });
		p.end("c2", "临时问题", { runId: ridB });
		p.end("c1", "查部署端口 8899", { runId: ridA });
		await wait();
		const events = lines(join(p.dir, "plugins", "memory", "data"));
		const id = saved.id;
		assert.ok(events.some((e) => e.ev === "turn" && e.conv === "c1"), "A 的轮次事件应保留");
		assert.ok(events.some((e) => e.ev === "hint" && e.id === id), "A 的注入事件应保留");
		assert.ok(events.some((e) => e.ev === "search" && e.id === id), "A 的检索事件应保留");
		const stats = JSON.parse(readFileSync(join(p.dir, "plugins", "memory", "data", "stats.json"), "utf8")).records;
		assert.ok(stats?.[id]?.hint >= 1, "A 的注入统计应落盘");
		assert.ok(stats?.[id]?.search >= 1, "A 的检索统计应落盘");
		const state = JSON.parse(readFileSync(join(p.dir, "plugins", "memory", "data", "state.json"), "utf8"));
		assert.ok((state.cost?.injections ?? 0) >= 1, "Token 注入统计应落盘");
		assert.ok((state.cost?.injectedTokens ?? 0) > 0);
		assert.ok((state.provided?.c1 ?? []).length >= 1, "提供缓存应持久化");
	});

	it("C11b 观察器按运行隔离：丢弃 B 仍保留 A 的事件与使用统计", () => {
		const dir = mkdtempSync(join(tmpdir(), "mem-obs-runs-"));
		const obs = createObserver({ dataDir: dir, batch: true });
		obs.startTurn("A", "run-a");
		obs.hint(["a"], "A", "run-a");
		obs.use("a", "A", "run-a");
		obs.startTurn("B", "run-b");
		obs.hint(["b"], "B", "run-b");
		obs.discard("run-b");
		obs.flush("run-a");
		const events = lines(dir);
		assert.deepEqual(events.map((e) => `${e.ev}:${e.id ?? e.conv}`), ["turn:A", "hint:a", "use:a"]);
		assert.equal(obs.statsFor("a")?.hint, 1);
		assert.equal(obs.statsFor("a")?.used, 1);
		assert.equal(obs.statsFor("b"), null);
		assert.equal(obs.writes, 2);
	});

	it("C12 回滚自身失败时保留事务日志/备份并只读，重启后重试恢复一致", async () => {
		const p = await open();
		const base = await p.op({ op: "save", content: "记住：回滚基线记录 1111", scope: "project" });
		assert.equal(base.ok, true);
		p.host.__memoryBeforeReplace = ({ key }) => {
			if (key === "state") throw new Error("simulated replace failure");
		};
		p.host.__memoryBeforeRestore = ({ key }) => {
			if (key === "records") throw new Error("simulated rollback failure");
		};
		const failed = await p.op({ op: "save", content: "记住：回滚失败测试记录 2222", scope: "project" });
		assert.equal(failed.ok, false);
		assert.match(String(failed.text), /只读保护|回滚失败/);
		const dataDir = join(p.dir, "plugins", "memory", "data");
		const txDir = join(dataDir, ".tx");
		assert.equal(existsSync(join(txDir, "journal.json")), true, "回滚失败必须保留事务日志");
		assert.ok(readdirSync(txDir).some((n) => n.endsWith(".bak")), "回滚失败必须保留原文件备份");
		assert.equal(p.store().readonly, true, "回滚失败后立即进入只读保护");
		const blocked = await p.op({ op: "save", content: "记住：只读保护期间不应写入 3333", scope: "project" });
		assert.equal(blocked.ok, false);
		// 清除故障注入后重启：启动恢复应重试回滚并清理事务资料
		p.host.__memoryBeforeReplace = undefined;
		p.host.__memoryBeforeRestore = undefined;
		const p2 = await open(p.dir);
		assert.equal(p2.store().readonly, false, "恢复成功后退出只读保护");
		const contents = p2.store().records.map((r) => r.content);
		assert.ok(contents.some((x) => x.includes("回滚基线记录 1111")));
		assert.equal(contents.some((x) => x.includes("回滚失败测试记录 2222")), false);
		assert.equal(contents.some((x) => x.includes("只读保护期间不应写入")), false);
		assert.equal(existsSync(txDir), false, "恢复成功后才清理事务日志与备份");
		let preview = null;
		p2.routes.get("GET /migration/preview")({}, { json: (d) => (preview = d) });
		assert.equal(preview?.ok, true, "迁移盘点路由应已注册");
	});
});
