/**
 * 记忆插件优化基准（可重复运行，仅使用隔离临时目录）。
 * 用法：node plugins/memory/scripts/bench.mjs [--out path] [--scales 0,100,1000,5000]
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import plugin from "../index.mjs";
import * as C from "../client/core.mjs";

const args = process.argv.slice(2);
const outArg = args.indexOf("--out");
const outPath = outArg >= 0 ? args[outArg + 1] : null;
const scalesArg = args.find((a) => a.startsWith("--scales="));
const scales = (scalesArg ? scalesArg.slice(9) : "0,100,1000,5000").split(",").map(Number).filter(Boolean);
const NOW = Date.now();
const ROOT = mkdtempSync(join(tmpdir(), "memory-bench-"));

function makeHost(dir, hooks = {}) {
	const tools = new Map();
	const routes = new Map();
	const handlers = { runEvent: [], requestContext: [], convChanged: [], cwd: [], toolPost: [] };
	const convs = new Map([["c1", { cwd: "D:/proj/bench", projectId: "d:/proj/bench" }]]);
	let active = "c1";
	const host = {
		dataDir: dir,
		log: () => {},
		notify: () => {},
		getSettings: () => ({ autoRemember: true }),
		getActiveConversation: () => ({ id: active, conversationId: active }),
		registerAgentTool: (t) => (tools.set(t.name, t), () => {}),
		registerCommand: () => () => {},
		onRunEvent: (h) => (handlers.runEvent.push(h), () => {}),
		onToolPost: (h) => (handlers.toolPost.push(h), () => {}),
		onCwdChange: (h) => (handlers.cwd.push(h), () => {}),
		onRequestContext: (h) => (handlers.requestContext.push(h), () => {}),
		onConversationChanged: (h) => (handlers.convChanged.push(h), () => {}),
		getToolBinding: (id) => hooks.binding?.(id, active) ?? { conversationId: active, cwd: "D:/proj/bench", projectId: "d:/proj/bench" },
		getConversationBinding: (cid, client) =>
			({ conversationId: cid || active, cwd: "D:/proj/bench", projectId: "d:/proj/bench", temporary: false, subagent: false }),
		conversations: { list: () => [], get: () => null, search: () => [], searchMessages: async () => [] },
		ui: { update: () => {} },
		route: (m, p, h) => (routes.set(`${m} ${p}`, h), () => {}),
		effect: () => () => {},
	};
	return { host, tools, routes, handlers, convs, setActive: (id) => (active = id) };
}

function record(i, projectKey = "d:/proj/bench") {
	const kinds = [
		["decision", "method", "采用缓存方案处理构建任务" + i],
		["fact", "env_fact", "服务端口 " + (8000 + (i % 1000)) + " 部署地址" + i],
		["pitfall", "method", "部署时遇到迁移脚本失败，需要先备份数据库 " + i],
		["convention", "constraint", "提交前必须运行测试并检查依赖 " + i],
		["preference", "preference", "回答尽量简洁并保留关键数字 " + i],
	];
	const [type, nature, content] = kinds[i % kinds.length];
	const scope = i % 5 === 0 ? "global" : "project";
	return {
		id: "mb" + i,
		schema: 3,
		policyVersion: 2,
		type,
		nature,
		scope,
		scopeKey: scope === "global" ? "global" : projectKey,
		content,
		conditions: i % 3 === 0 ? "仅限发布流程" : "",
		rationale: "基准测试数据",
		status: "active",
		createdAt: NOW - (i % 60) * 86400_000,
		updatedAt: NOW - (i % 30) * 86400_000,
		lastVerifiedAt: NOW - (i % 5) * 86400_000,
		importance: 3,
		version: 1,
		versions: [],
		source: { kind: "user", author: "user" },
		author: "user",
		confirmedBy: "user",
	};
}

function writeSeed(dir, n) {
	const dataDir = join(dir, "plugins", "memory", "data");
	mkdirSync(dataDir, { recursive: true });
	const lines = Array.from({ length: n }, (_, i) => JSON.stringify(record(i))).join("\n");
	writeFileSync(join(dataDir, "memories.jsonl"), lines ? lines + "\n" : "", "utf8");
	return dataDir;
}

function snapshotFiles(dataDir) {
	const out = new Map();
	for (const name of ["memories.jsonl", "state.json", "modes.json", "excludes.json", "trash.jsonl", "handoffs.jsonl", "audit.jsonl", "stats.json"]) {
		try {
			const p = join(dataDir, name);
			const st = statSync(p);
			out.set(name, `${st.size}:${st.mtimeMs}`);
		} catch {
			/* 不存在 */
		}
	}
	return out;
}

const time = (fn) => {
	const t = performance.now();
	const value = fn();
	return { ms: performance.now() - t, value };
};

async function timeAsync(fn) {
	const t = performance.now();
	const value = await fn();
	return { ms: performance.now() - t, value };
}

const results = { at: new Date().toISOString(), node: process.version, toolsTokens: {}, scales: [] };

async function runScale(n) {
	const dir = join(ROOT, `n${n}`);
	const dataDir = writeSeed(dir, n);
	const h = makeHost(dir);
	const activated = await timeAsync(() => plugin.activate(h.host));
	h.handlers.cwd.forEach((fn) => fn("D:/proj/bench"));
	const req = (query, runId, extra = {}) =>
		h.handlers.requestContext[0]({
			conversationId: "c1",
			runId,
			query,
			cwd: "D:/proj/bench",
			projectId: "d:/proj/bench",
			...extra,
		});
	const op = (body) =>
		new Promise((resolve) => h.routes.get("POST /op")({ body }, { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) }));
	const metrics = () => {
		let out = null;
		h.routes.get("GET /metrics")({ query: {} }, { json: (d) => (out = d) });
		return out;
	};
	const startRun = (rid, task = "部署 缓存 构建 端口") =>
		h.handlers.runEvent[0]({ type: "run_start", conversationId: "c1", runId: rid, task, taskFull: task, cwd: "D:/proj/bench" });
	const endRun = (rid, task = "部署 缓存 构建 端口") =>
		h.handlers.runEvent[0]({ type: "run_end", conversationId: "c1", runId: rid, task, taskFull: task, cwd: "D:/proj/bench" });
	// warm-up
	req("部署缓存构建", "warm-1");
	const relIters = n >= 5000 ? 30 : 60;
	const rel = time(() => {
		for (let i = 0; i < relIters; i++) req("部署 缓存 构建 端口", `rel-${i}`);
	});
	const irrIters = n >= 5000 ? 30 : 60;
	const irr = time(() => {
		for (let i = 0; i < irrIters; i++) req("无关的天气旅行摄影问题", `irr-${i}`);
	});
	const m0 = metrics();
	const six = time(() => {
		for (let i = 0; i < 6; i++) {
			const rid = `six-${i}`;
			startRun(rid);
			req("部署 缓存 构建 端口", rid);
			endRun(rid);
		}
	});
	const m1 = metrics();
	const m2 = metrics();
	const single = time(() => {
		startRun("single");
		for (let i = 0; i < 6; i++) req("部署 缓存 构建 端口", "single");
		endRun("single");
	});
	const m3 = metrics();
	const singleWrites =
		m2 && m3 && m2.writes && m3.writes
			? {
					total: m3.writes.files - m2.writes.files + (m3.writes.observer - m2.writes.observer),
					files: m3.writes.files - m2.writes.files,
					observer: m3.writes.observer - m2.writes.observer,
				}
			: { total: 0, files: 0, observer: 0 };
	const sixAfter = snapshotFiles(dataDir);
	let touched = 0;
	for (const [k, v] of sixAfter) if (m0 && m1 && m0.writes && m1.writes && k) touched = (m1.writes.files - m0.writes.files) + (m1.writes.observer - m0.writes.observer);
	const eventsDir = join(dataDir, "events");
	let eventLines = 0;
	try {
		const names = readdirSync(eventsDir);
		for (const name of names) eventLines += readFileSync(join(eventsDir, name), "utf8").split("\n").filter(Boolean).length;
	} catch {
		/* none */
	}
	// 单条新增/修改/删除（通过 op 路由）
	const add = await timeAsync(() => op({ op: "save", content: "基准新增记忆：部署前核对迁移脚本", scope: "project", type: "convention" }));
	const addedId = add.value?.id || add.value?.record?.id || "";
	const upd = await timeAsync(() => op({ op: "update", id: addedId, content: "基准新增记忆：部署前核对迁移脚本和配置" }));
	const del = await timeAsync(() => op({ op: "invalidate", id: addedId }));
	const handoff = await timeAsync(() =>
		op({ op: "handoff-save", title: "基准交接", goal: "验证优化", progress: "完成", next: ["运行测试"] }),
	);
	const hist = await timeAsync(async () => {
		const tool = h.tools.get("memory_search");
		return tool?.execute("hist-1", { query: "部署 缓存 构建", include_history: true, limit: 3 });
	});
	// 项目/权限切换
	const switchTime = time(() => {
		req("部署 缓存", "sw-1", { projectId: "d:/proj/other", cwd: "D:/proj/other" });
		op({ op: "set-mode", mode: "readonly" });
		req("部署 缓存", "sw-2");
		op({ op: "set-mode", mode: "standard" });
	});
	const mem = process.memoryUsage();
	const tokens = {};
	for (const [name, tool] of h.tools) {
		tokens[name] = C.estimateTokens(
			JSON.stringify({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters ?? tool.inputSchema ?? tool.schema,
			}),
		);
	}
	const sampleCtx = req("部署 缓存 构建 端口", "sample-1");
	const scaleResult = {
		records: n,
		activateMs: +activated.ms.toFixed(2),
		relevantSearchMs: +rel.ms.toFixed(2),
		relevantPerCallMs: +(rel.ms / relIters).toFixed(3),
		irrelevantSearchMs: +irr.ms.toFixed(2),
		irrelevantPerCallMs: +(irr.ms / irrIters).toFixed(3),
		sixRequestsMs: +six.ms.toFixed(2),
		sixRequestsWrites: touched,
		singleRunSixRequestsMs: +single.ms.toFixed(2),
		singleRunSixRequestsWrites: singleWrites,
		eventLines,
		addMs: +add.ms.toFixed(2),
		addOk: add.value?.ok !== false,
		updateMs: +upd.ms.toFixed(2),
		updateOk: upd.value?.ok !== false,
		deleteMs: +del.ms.toFixed(2),
		deleteOk: del.value?.ok !== false,
		handoffMs: +handoff.ms.toFixed(2),
		historySearchMs: +hist.ms.toFixed(2),
		switchMs: +switchTime.ms.toFixed(2),
		rssMB: +(mem.rss / 1024 / 1024).toFixed(1),
		heapMB: +(mem.heapUsed / 1024 / 1024).toFixed(1),
		sampleContextTokens: sampleCtx?.meta?.tokens ?? (sampleCtx?.text ? C.estimateTokens(sampleCtx.text) : 0),
		sampleContextItems: sampleCtx?.ids?.length ?? 0,
		tools: tokens,
	};
	results.scales.push(scaleResult);
	results.toolsTokens = tokens;
	return scaleResult;
}

for (const n of scales) await runScale(n);
// 空库也统计工具定义
if (!scales.includes(0)) {
	const dir = join(ROOT, "n0");
	writeSeed(dir, 0);
	const h = makeHost(dir);
	await plugin.activate(h.host);
	for (const [name, tool] of h.tools) {
		results.toolsTokens[name] = C.estimateTokens(
			JSON.stringify({ name: tool.name, description: tool.description, promptGuidelines: tool.promptGuidelines, parameters: tool.parameters ?? tool.inputSchema ?? tool.schema }),
		);
	}
}
results.toolsTotal = Object.values(results.toolsTokens).reduce((a, b) => a + b, 0);
console.log(JSON.stringify(results, null, 2));
if (outPath) writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n", "utf8");
rmSync(ROOT, { recursive: true, force: true });
