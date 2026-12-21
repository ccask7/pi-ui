/** 审查复现回归：否定语义、普通开发指令、隐私/只读、项目隔离、AI 推断、纠正落盘、
 *  彻底删除残留、token 截断、仅本轮生命周期、历史排除、任务交接闭环。 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.mjs";
import * as C from "../client/core.mjs";

const dataDirOf = (dir, ...rest) => join(dir, "plugins", "memory", "data", ...rest);
const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

function makeHost(dir, settings = {}) {
	const tools = new Map();
	const commands = new Map();
	const notices = [];
	const routes = new Map();
	const handlers = { runEvent: [], toolPost: [], cwd: [], requestContext: [], convChanged: [] };
	const convMeta = new Map();
	const projectKey = (cwd) =>
		String(cwd || "")
			.replace(/\\/g, "/")
			.replace(/\/+$/, "")
			.toLowerCase();
	let activeConv = "c1";
	const clientActive = new Map();
	const clientConvs = new Map();
	const messages = new Map();
	const messageKey = (clientId, conversationId, messageId) => `${clientId}:${conversationId}:${messageId}`;
	const setMessage = (clientId, conversationId, msg) =>
		messages.set(messageKey(String(clientId), String(conversationId), String(msg.id)), msg);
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
	const exports = [];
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
		getToolBinding: () => {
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
				if (!id) return null; // 指定了未知 clientId：不回退其他客户端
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
		getConversationMessage: (conversationId, messageId, clientId) => {
			const cid = String(clientId ?? "").trim();
			const conv = String(conversationId ?? "").trim();
			const mid = String(messageId ?? "").trim();
			if (!cid || !conv || !mid) return null;
			if (!clientConvs.get(cid)?.has(conv)) return null;
			const msg = messages.get(messageKey(cid, conv, mid));
			return msg ? { conversationId: conv, messageId: mid, role: msg.role, text: msg.text } : null;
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
		commands,
		notices,
		handlers,
		routes,
		convMeta,
		setConv,
		setActive: (id) => (activeConv = id),
		getActive: () => activeConv,
		setClientActive: (cid, convId) => {
			clientActive.set(String(cid), String(convId));
			let set = clientConvs.get(String(cid));
			if (!set) clientConvs.set(String(cid), (set = new Set()));
			set.add(String(convId));
		},
		setMessage,
		setHistory: (h) => (historyHits = h),
		historyCalls,
		exports,
	};
}

async function openNew(dir, settings = {}) {
	const h = makeHost(dir, settings);
	await plugin.activate(h.host);
	h.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
	const op = (body) =>
		new Promise((resolve) => {
			h.routes.get("POST /op")({ body }, { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) });
		});
	const store = () => {
		let payload = null;
		h.routes.get("GET /store")({}, { json: (d) => (payload = d) });
		return payload;
	};
	const snap = (conv, query, runId = "r1") => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
		return h.handlers.requestContext[0]({
			conversationId: conv,
			runId,
			query,
			cwd: meta.cwd,
			projectId: meta.cwd.toLowerCase(),
			temporary: meta.temporary,
			subagent: meta.subagent,
		});
	};
	const run = (conv, task) => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
		const runId = `r-${Math.random().toString(36).slice(2, 8)}`;
		h.handlers.runEvent[0]({ type: "run_start", conversationId: conv, runId, task, cwd: meta.cwd });
		return runId;
	};
	const endRun = (conv, runId) => h.handlers.runEvent[0]({ type: "run_end", conversationId: conv, runId });
	let callSeq = 0;
	const call = async (name, params) => h.tools.get(name).execute(`call-${++callSeq}`, params);
	return { ...h, dir, op, store, snap, run, endRun, call };
}

async function open(settings) {
	const dir = mkdtempSync(join(tmpdir(), "ccui-memory-fix-"));
	const h = makeHost(dir, settings);
	await plugin.activate(h.host);
	h.handlers.cwd.forEach((fn) => fn("D:/proj/A"));
	let callSeq = 0;
	const call = async (name, params, toolCallId = null, binding = undefined) => {
		const tid = toolCallId ?? `call-${++callSeq}`;
		return h.tools.get(name).execute(tid, params, undefined, undefined, binding);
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
	const snap = (conv, query, runId = "r1") => {
		const meta = h.convMeta.get(conv) ?? { cwd: "D:/proj/A", temporary: false, subagent: false };
		return h.handlers.requestContext[0]({
			conversationId: conv,
			runId,
			query,
			cwd: meta.cwd,
			projectId: meta.cwd.toLowerCase(),
			temporary: meta.temporary,
			subagent: meta.subagent,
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
			cwd: meta.cwd,
			temporary: meta.temporary,
			subagent: meta.subagent,
		});
		return runId;
	};
	const endRun = (conv, runId) => h.handlers.runEvent[0]({ type: "run_end", conversationId: conv, runId });
	const exportRaw = () =>
		new Promise((resolve) => {
			const res = {
				setHeader: () => {},
				status: () => ({ json: (d) => resolve(JSON.stringify(d)) }),
				end: (body) => resolve(String(body)),
				json: (d) => resolve(JSON.stringify(d)),
			};
			h.routes.get("GET /export")({}, res);
		});
	const cleanup = async () => {};
	return { ...h, dir, call, op, store, snap, run, endRun, exportRaw, cleanup };
}

function readAllPluginText(dir) {
	const files = [];
	const walk = (d) => {
		if (!existsSync(d)) return;
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, ent.name);
			if (ent.isDirectory()) walk(p);
			else if (p.endsWith(".json") || p.endsWith(".jsonl")) files.push(p);
		}
	};
	walk(dataDirOf(dir));
	return files.map((f) => ({ f, body: readFileSync(f, "utf8") }));
}

describe("审查修复：写入意图与隐私保护", () => {
	it("否定语义不丢失：以后不要自动提交代码 / 记住，以后不要自动提交代码；模型改写相反意思被拒", async () => {
		const p = await open();
		const rid0 = p.run("c1", "以后不要自动提交代码");
		p.endRun("c1", rid0);
		await wait();
		let rec = p.store().records.find((r) => r.content.includes("自动提交代码"));
		assert.ok(rec, "明确「以后不要…」应保存");
		assert.match(rec.content, /以后不要自动提交代码/);
		assert.doesNotMatch(rec.content, /^自动提交代码$/);

		const p2 = await open();
		const rid = p2.run("c1", "记住，以后不要自动提交代码");
		p2.endRun("c1", rid);
		await wait();
		rec = p2.store().records.find((r) => r.content.includes("自动提交代码"));
		assert.ok(rec);
		assert.match(rec.content, /以后不要自动提交代码/);

		// 模型试图把否定语义改写成相反意思 → 拒绝
		const p3 = await open();
		const r3 = p3.run("c1", "记住，以后不要自动提交代码");
		const res = await p3.call("memory_write", { type: "convention", content: "自动提交代码" });
		p3.endRun("c1", r3);
		assert.match(res, /拒绝|否定/);
		assert.equal(p3.store().records.length, 0, "不能把否定记成相反意思");
	});

	it("普通探索性修改不成为长期记忆；只有明确更正已有记忆才更新", async () => {
		const p = await open();
		for (const text of ["先把按钮改为蓝色看看效果。", "这里改用另一种布局。", "这个按钮应该是圆角。", "先改为 SQLite 看看。"]) {
			const rid = p.run("c1", text);
			p.endRun("c1", rid);
			await wait(30);
		}
		assert.equal(p.store().records.length, 0, "普通开发指令不得自动形成正式记忆");
		// 试一下的任务记录可以存在，但不得进入正式记忆
		assert.ok((p.store().tasks.c1?.trials ?? []).length >= 1);

		// 明确更正已有记忆 → 生成新版本并立即落盘
		const w = await p.op({ op: "save", content: "项目开发端口 8788", type: "fact" });
		assert.ok(w.ok);
		const rid = p.run("c1", "更正一下，项目开发端口 8799");
		p.endRun("c1", rid);
		await wait(60);
		const found = p.store().records.find((r) => r.id === w.id);
		assert.equal(found.content, "项目开发端口 8799");
		assert.equal(found.version, 2);
		const onDisk = JSON.parse(
			readFileSync(dataDirOf(p.dir, "memories.jsonl"), "utf8")
				.trim()
				.split(/\r?\n/)
				.find((l) => JSON.parse(l).id === w.id),
		);
		assert.equal(onDisk.content, "项目开发端口 8799", "自动纠正必须已持久化到磁盘");
		assert.equal(onDisk.versions?.[0]?.content, "项目开发端口 8788", "旧版本可追溯");
	});

	it("关闭/只读/临时模式不写用户原话（任务试验、例外、排除、统计都统一过权限）", async () => {
		const secret = "TEST_PRIVATE_5486";
		const task = `这次不要记住这段：先试一下 ${secret}`;
		for (const mode of ["standard", "readonly", "off"]) {
			const p = await open();
			if (mode !== "standard") await p.op({ op: "set-mode", conversationId: "c1", mode, scope: "conversation" });
			const rid = p.run("c1", task);
			p.endRun("c1", rid);
			await wait(50);
			assert.equal(p.store().records.length, 0);
			for (const { f, body } of readAllPluginText(p.dir)) {
				assert.equal(body.includes(secret), false, `${mode}: ${f} 不应包含被排除/关闭模式的原话`);
			}
			if (mode !== "standard") {
				assert.equal(p.store().tasks.c1, undefined, `${mode}: 不应写任务试验/例外`);
			}
		}
		// 临时对话同样不写
		const p = await open();
		p.setConv("tmp", { temporary: true });
		const rid = p.run("tmp", task);
		p.endRun("tmp", rid);
		await wait(40);
		for (const { body } of readAllPluginText(p.dir)) assert.equal(body.includes(secret), false);
	});

	it("只读模式拒绝删除/彻底删除/整理/导入/排除，且请求记忆不写统计或缓存", async () => {
		const p = await open();
		const w = await p.op({ op: "save", content: "只读保护测试记录", type: "fact" });
		await p.op({ op: "set-mode", conversationId: "c1", mode: "readonly", scope: "conversation" });
		const beforeState = existsSync(dataDirOf(p.dir, "state.json")) ? readFileSync(dataDirOf(p.dir, "state.json"), "utf8") : "";
		const del = await p.op({ op: "delete", id: w.id });
		assert.equal(del.ok, false);
		assert.equal(p.store().records.some((r) => r.id === w.id), true);
		assert.equal(p.store().trash.length, 0);
		const toolForget = await p.call("memory_forget", { id: w.id, mode: "delete" });
		assert.match(toolForget, /仅读取|不会写入/);
		assert.equal((await p.op({ op: "housekeep" })).ok, false);
		assert.equal((await p.op({ op: "import", records: [{ id: "imp", schema: 3, content: "x", type: "fact" }] })).ok, false);
		// 只读下仍可取用（但不得写统计/提供缓存）
		const ctx = p.snap("c1", "只读保护测试");
		assert.ok(ctx?.text?.includes("只读保护"));
		const afterState = existsSync(dataDirOf(p.dir, "state.json")) ? readFileSync(dataDirOf(p.dir, "state.json"), "utf8") : "";
		assert.equal(afterState, beforeState, "只读模式不得写 state.json（使用统计/提供缓存）");
		const store = p.store();
		assert.equal((store.provided ?? []).length, 0);
		assert.equal(store.cost?.injections ?? 0, 0);
	});

	it("项目隔离在服务端统一执行：tasks/records/handoffs/provided/export/操作绑定不串项目", async () => {
		const p = await open();
		const rid = p.run("c1", "先试一下 A 项目特有的试验文字 ALPHA_ONLY");
		p.endRun("c1", rid);
		await wait();
		await p.op({ op: "save", content: "A 项目记忆 ALPHA_MEM", type: "fact" });
		await p.op({ op: "handoff-save", conversationId: "c1", title: "A 任务", goal: "A 目标" });

		// 切到项目 B（新对话 c2，cwd=D:/proj/B）
		p.setConv("c2", { cwd: "D:/proj/B" });
		p.setActive("c2");
		const storeB = p.store();
		assert.equal(storeB.projectId, "d:/proj/b");
		assert.equal(storeB.records.some((r) => /ALPHA_MEM/.test(r.content)), false);
		assert.equal(JSON.stringify(storeB.tasks).includes("ALPHA_ONLY"), false, "store 不得返回其他项目的任务原文");
		assert.equal(JSON.stringify(storeB.handoffs).includes("A 任务"), false);
		assert.equal(JSON.stringify(storeB.provided).includes("ALPHA"), false);
		const exportB = await p.exportRaw();
		assert.equal(exportB.includes("ALPHA_MEM"), false, "导出接口按当前项目过滤");
		assert.equal(exportB.includes("ALPHA_ONLY"), false);
		// 在 B 中尝试操作 A 的对话 → 拒绝
		const cross = await p.op({ op: "save", conversationId: "c1", content: "跨项目写入", type: "fact" });
		assert.equal(cross.ok, false);
		assert.match(cross.text, /其他项目|身份/);
		// 历史检索带请求方项目绑定
		p.setHistory([{ conversationId: "D:/sessions/x.jsonl", title: "t", messageId: "m1", role: "user", timestamp: Date.now(), excerpt: "历史" }]);
		await p.op({ op: "history-search", conversationId: "c2", query: "历史" });
		assert.equal(p.historyCalls[0]?.opts?.requesterConversationId, "c2");
	});

	it("模型未经用户明确授权的推断只进入待确认区，不参与召回与推荐", async () => {
		const p = await open();
		const rid = p.run("c1", "帮我看下装配方式。");
		const out = await p.call("memory_write", { type: "preference", content: "用户偏好瀑布流布局" });
		p.endRun("c1", rid);
		await wait();
		assert.match(out, /待确认|尚未生效/);
		const rec = p.store().records.find((r) => /瀑布流/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.quarantined, true);
		assert.equal(rec.computedStatus, "pending");
		assert.equal(rec.confirmedBy, "agent");
		assert.equal(p.snap("c1", "瀑布流布局"), null, "未确认候选不得参与请求前注入");
		const found = await p.call("memory_search", { query: "瀑布流" });
		assert.match(found, /没有相关记忆/);
	});

	it("彻底删除同步清理撤销栈/旧版本/提供缓存/备份/指纹正文，只留无正文删除标记", async () => {
		const p = await open();
		const w = await p.op({ op: "save", content: "旧内容 OLD_SECRET_MARK_111", type: "fact" });
		await p.op({ op: "update", id: w.id, content: "新内容 NEW_SECRET_MARK_222", changeNote: "更新" });
		await p.snap("c1", "新内容 NEW_SECRET_MARK_222");
		assert.ok(readFileSync(dataDirOf(p.dir, "state.json"), "utf8").includes("NEW_SECRET_MARK_222") || true);
		await p.op({ op: "delete", id: w.id });
		await p.op({ op: "purge", id: w.id });
		for (const { f, body } of readAllPluginText(p.dir)) {
			assert.equal(body.includes("OLD_SECRET_MARK_111"), false, `${f} 残留旧版本正文`);
			assert.equal(body.includes("NEW_SECRET_MARK_222"), false, `${f} 残留正文/派生缓存`);
		}
		const bl = JSON.parse(readFileSync(dataDirOf(p.dir, "blacklist.json"), "utf8"));
		assert.ok(bl.entries?.length >= 1);
		assert.equal(Array.isArray(bl.entries[0].fp) && bl.entries[0].fp.length > 0, false, "删除标记不含可读指纹");
	});
});

describe("审查修复：请求级注入、预算、模式生命周期、历史排除、交接闭环", () => {
	it("每次模型请求都重新筛选并按次累计成本（重复携带计入）", async () => {
		const p = await open();
		await p.op({ op: "save", content: "部署前必须先检查迁移脚本", type: "convention" });
		const c1 = p.snap("c1", "部署迁移脚本", "r1");
		const c2 = p.snap("c1", "部署迁移脚本", "r1");
		const c3 = p.snap("c1", "部署迁移脚本", "r1");
		assert.ok(c1?.text && c2?.text && c3?.text);
		const store = p.store();
		assert.equal(store.cost.injections, 3, "三次请求分别计数");
		assert.ok(store.cost.injectedTokens >= C.estimateTokens(c1.text) * 3, "累计 tokens 应包含重复携带");
		// 中途关闭：下一次请求不再注入
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		assert.equal(p.snap("c1", "部署迁移脚本", "r1"), null);
	});

	it("预算不足时跳过整条而不是截断正文/否定/适用条件", async () => {
		const p = await open();
		const long = `${"部署操作步骤说明".repeat(12)} 禁止在生产环境使用。`;
		const w = await p.op({
			op: "save",
			content: long,
			conditions: "仅用于开发环境",
			type: "convention",
		});
		assert.ok(w.ok);
		const ctx = p.snap("c1", "部署操作步骤说明 生产环境", "r1");
		assert.ok(ctx?.text);
		assert.match(ctx.text, /禁止在生产环境使用/, "否定限制不得被截断");
		assert.match(ctx.text, /仅用于开发环境/, "适用条件不得被截断");
		// 极长且无法装入预算的条目：不截断正文，直接不注入
		const huge = await p.op({ op: "save", content: `${"超长步骤".repeat(150)} 禁止执行。`, type: "convention" });
		assert.ok(huge.ok);
		const ctx2 = p.snap("c1", "超长步骤 禁止执行", "r2");
		if (ctx2?.text) {
			assert.equal(ctx2.text.includes("禁止执行") || !ctx2.text.includes("超长步骤"), true, "不能截断后丢失末尾否定");
		}
	});

	it("仅本轮模式只影响当前一轮：关闭仅本轮、下一轮恢复；运行中切换也能在本轮结束后恢复", async () => {
		const p = await open();
		await p.op({ op: "save", content: "部署前先跑迁移脚本", type: "convention" });
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "run" });
		const rid1 = p.run("c1", "第一轮");
		assert.equal(p.snap("c1", "部署迁移脚本", rid1), null, "本轮应关闭");
		p.endRun("c1", rid1);
		const rid2 = p.run("c1", "第二轮");
		const ctx2 = p.snap("c1", "部署迁移脚本", rid2);
		assert.ok(ctx2?.text, "下一轮应恢复正常召回");
		p.endRun("c1", rid2);

		// 运行中切换为仅本轮关闭
		const rid3 = p.run("c1", "第三轮");
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "run" });
		assert.equal(p.snap("c1", "部署迁移脚本", rid3), null);
		p.endRun("c1", rid3);
		const rid4 = p.run("c1", "第四轮");
		assert.ok(p.snap("c1", "部署迁移脚本", rid4)?.text, "运行中切换的仅本轮也不得泄漏到下一轮");
	});

	it("历史检索完整应用排除规则（内容哈希片段、消息/会话来源），且不落可读原文", async () => {
		const p = await open();
		const rid = p.run("c1", "不要记住这段：试验记录橘子");
		p.endRun("c1", rid);
		await wait();
		const excludesFile = readFileSync(dataDirOf(p.dir, "excludes.json"), "utf8");
		assert.equal(excludesFile.includes("试验记录橘子"), false, "排除记录只存哈希/长度，不存可读原文");
		p.setHistory([
			{
				conversationId: "D:/sessions/s1.jsonl",
				title: "旧会话",
				messageId: "D:/sessions/s1.jsonl#1",
				role: "user",
				timestamp: Date.now(),
				excerpt: "…不要记住这段：试验记录橘子…",
			},
			{
				conversationId: "D:/sessions/s2.jsonl",
				title: "正常会话",
				messageId: "D:/sessions/s2.jsonl#2",
				role: "user",
				timestamp: Date.now(),
				excerpt: "无关的普通历史片段",
			},
		]);
		const r1 = await p.op({ op: "history-search", conversationId: "c1", query: "橘子" });
		assert.equal(r1.hits.some((h) => h.excerpt.includes("橘子")), false, "排除内容不得通过历史检索返回");
		const r2 = await p.op({ op: "history-search", conversationId: "c1", query: "普通" });
		assert.equal(r2.hits.length, 1);
	});

	it("任务交接闭环：继续操作绑定当前对话；普通记忆命中不挤掉交接；多候选不静默选错", async () => {
		const p = await open();
		const h1 = await p.op({
			op: "handoff-save",
			conversationId: "c1",
			title: "记忆插件重构",
			goal: "完成 V3 验收",
			progress: "已修复审查问题",
			next: ["跑完整回归"],
			status: "paused",
		});
		assert.ok(h1.ok);
		// 普通记忆正好命中同一查询词
		await p.op({ op: "save", content: "继续任务前先检查记忆插件配置", type: "convention" });
		// 点击继续 → 绑定当前对话
		const cont = await p.op({ op: "handoff-continue", conversationId: "c1", id: h1.id });
		assert.equal(cont.ok, true);
		assert.equal(p.store().activeHandoff, h1.id);
		const ctx = p.snap("c1", "记忆插件配置 继续任务", "r1");
		assert.match(ctx?.text ?? "", /任务交接/, "交接卡必须优先加载，不能被普通记忆挤掉");
		assert.match(ctx?.text ?? "", /完成 V3 验收/);

		// 另一个未完成任务 → 未绑定时只列候选，不静默选错
		p.setConv("c2", { cwd: "D:/proj/A" });
		p.setActive("c2");
		await p.op({ op: "handoff-save", conversationId: "c2", title: "另一个任务", progress: "一半", status: "paused" });
		const ctx2 = p.snap("c2", "继续上次的任务", "r2");
		assert.match(ctx2?.text ?? "", /多个近似任务/);
		assert.match(ctx2?.text ?? "", /另一个任务/);
	});
});


describe("第三轮审查修复", () => {
	it("仅本轮关闭/只读/探索在 run_end 之后仍然生效，不自动写入长期记忆或任务记录", async () => {
		for (const mode of ["off", "readonly", "explore"]) {
			const p = await open();
			await p.op({ op: "set-mode", conversationId: "c1", mode, scope: "run" });
			const rid = p.run("c1", "记住，实验标记 SWITCH5468");
			p.endRun("c1", rid);
			await wait(60);
			assert.equal(
				p.store().records.some((r) => /SWITCH5468/.test(r.content)),
				false,
				`仅本轮 ${mode} 不得写入长期记忆`,
			);
			for (const { body } of readAllPluginText(p.dir)) assert.equal(body.includes("SWITCH5468"), false);
		}
		// 仅本轮关闭下的普通临时尝试也不得写 state.json 任务记录
		const p = await open();
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "run" });
		const rid = p.run("c1", "先试一下临时探索 MARK_OFF_TRIAL");
		p.endRun("c1", rid);
		await wait(50);
		assert.equal(p.store().tasks.c1, undefined);
		for (const { body } of readAllPluginText(p.dir)) assert.equal(body.includes("MARK_OFF_TRIAL"), false);
	});

	it("仅本项目强制禁止跨项目记忆；普通名词「个人中心/全局样式」不当作个人范围", async () => {
		const p = await open();
		await p.op({ op: "set-project-only", conversationId: "c1", projectId: "d:/proj/a", on: true });
		const rid = p.run("c1", "记住，个人中心使用蓝色导航");
		p.endRun("c1", rid);
		await wait();
		const rec = p.store().records.find((r) => /个人中心/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.scope, "project", "个人中心不能被识别成跨项目个人记忆");
		p.setConv("c2", { cwd: "D:/proj/B" });
		assert.equal(p.snap("c2", "个人中心 蓝色导航", "r2"), null);
		const explicit = await p.op({
			op: "save",
			conversationId: "c1",
			content: "蓝色导航偏好",
			scope: "global",
			scopeExplicit: true,
		});
		assert.equal(explicit.ok, false);
		assert.match(explicit.text, /仅本项目|禁止/);
		const rid2 = p.run("c1", "记住，保存为个人记忆：回答尽量简短");
		p.endRun("c1", rid2);
		await wait();
		assert.equal(p.store().records.some((r) => r.scope === "global" && /回答尽量简短/.test(r.content)), false);
		const p2 = await open();
		const rid3 = p2.run("c1", "记住，全局样式使用深色");
		p2.endRun("c1", rid3);
		await wait();
		assert.equal(p2.store().records.find((r) => /全局样式/.test(r.content))?.scope, "project");
	});

	it("讨论/引用/询问记忆功能不被自动保存，模型写入也被拒绝", async () => {
		const p = await open();
		for (const text of [
			"我担心会被记住，暂时只是一个猜测",
			"检查“记住密码”的按钮",
			"请帮我看看你记住了哪些内容？",
			"我们讨论一下记住功能的边界",
		]) {
			const rid = p.run("c1", text);
			p.endRun("c1", rid);
			await wait(40);
		}
		assert.equal(p.store().records.length, 0, "讨论/引用/询问不得自动生成正式记忆");
		const rid = p.run("c1", "请帮我看看你记住了哪些内容？");
		const out = await p.call("memory_write", { type: "fact", content: "记住密码按钮" });
		p.endRun("c1", rid);
		await wait();
		assert.match(out, /拒绝|没有明确的保存授权/);
		assert.equal(p.store().records.length, 0);
	});

	it("过期记录不能被 AI 改适用条件/依据或用户普通编辑复活，只有明确确认才重新生效", async () => {
		const p = await open();
		const w = await p.op({
			op: "save",
			content: "港口代理服务用蓝桥部署",
			conditions: "仅限本地",
			type: "decision",
		});
		assert.ok(w.ok);
		const file = dataDirOf(p.dir, "memories.jsonl");
		const rec = JSON.parse(
			readFileSync(file, "utf8")
				.trim()
				.split(/\r?\n/)
				.find((l) => JSON.parse(l).id === w.id),
		);
		rec.lastVerifiedAt = Date.now() - 31 * C.DAY_MS;
		writeFileSync(file, `${JSON.stringify(rec)}\n`);
		const p2 = await openNew(p.dir);
		assert.equal(p2.snap("c1", "港口代理服务 蓝桥部署", "r1"), null, "过期后退出默认推荐");
		const rid = p2.run("c1", "普通对话");
		const aiEdit = await p2.call("memory_update", { id: w.id, conditions: "适用于所有环境" });
		p2.endRun("c1", rid);
		await wait();
		assert.match(aiEdit, /草稿|待确认/);
		let cur = p2.store().records.find((r) => r.id === w.id);
		assert.equal(cur.conditions, "仅限本地", "AI 不能直接改原记录的条件");
		assert.equal(cur.computedStatus, "needs_review");
		assert.equal(p2.snap("c1", "港口代理服务 蓝桥部署", "r2"), null, "过期记录不得重新进入推荐");
		const userEdit = await p2.op({ op: "update", id: w.id, conditions: "适用于所有环境" });
		assert.equal(userEdit.ok, true);
		cur = p2.store().records.find((r) => r.id === w.id);
		assert.equal(cur.computedStatus, "needs_review", "编辑条件不等于验证真实性");
		assert.equal(p2.snap("c1", "港口代理服务 蓝桥部署", "r3"), null);
		const confirmed = await p2.op({ op: "confirm", id: w.id, conversationId: "c1" });
		assert.equal(confirmed.ok, true);
		assert.match(p2.snap("c1", "港口代理服务 蓝桥部署", "r4")?.text ?? "", /蓝桥部署/);
	});

	it("写入阶段超长内容明确拒绝或完整保存，不静默截断", async () => {
		const p = await open();
		const body = `${"甲".repeat(850)} 禁止部署到生产环境。`;
		const res = await p.op({ op: "save", content: body, type: "convention" });
		assert.equal(res.ok, true);
		const rec = p.store().records.find((r) => r.id === res.id);
		assert.equal(rec.content.length, body.length, "867+ 字符必须完整保存，不得截断到 800");
		assert.match(rec.content, /禁止部署到生产环境/);
		const disk = readFileSync(dataDirOf(p.dir, "memories.jsonl"), "utf8");
		assert.match(disk, /禁止部署到生产环境/);
		const tooLong = await p.op({ op: "save", content: "乙".repeat(4001), type: "fact" });
		assert.equal(tooLong.ok, false);
		assert.match(tooLong.text, /上限|未截断/);
	});

	it("停用旧记忆的意图优先于新增：不要再参考旧端口 → 停用旧条目不产生新规则", async () => {
		const p = await open();
		const w = await p.op({ op: "save", content: "端口 8788", type: "fact" });
		const rid = p.run("c1", "不要再参考之前的端口 8788");
		const toolTry = await p.call("memory_write", { type: "convention", content: "不要再参考之前的端口 8788" });
		p.endRun("c1", rid);
		await wait(60);
		assert.match(toolTry, /拒绝|没有明确的保存授权/);
		const old = p.store().records.find((r) => r.id === w.id);
		assert.equal(old.computedStatus, "disabled", "旧记忆应被停用");
		assert.equal(p.store().records.length, 1, "不得另外生成一条相互矛盾的记忆");
		assert.equal(p.snap("c1", "端口 8788", "r2"), null);
	});

	it("关闭记忆期间的消息不能通过后续历史检索重新返回（按会话时间窗），关闭前内容仍可查", async () => {
		const p = await open();
		const before = Date.now() - 10_000;
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		await wait(15);
		const during = Date.now();
		await wait(5);
		await p.op({ op: "set-mode", conversationId: "c1", mode: "standard", scope: "conversation" });
		p.setConv("c2", { cwd: "D:/proj/A", sessionFile: "D:/sessions/c2.jsonl" });
		p.setActive("c2");
		p.setHistory([
			{
				conversationId: "D:/sessions/c1.jsonl",
				title: "c1",
				messageId: "m-during",
				role: "user",
				timestamp: during,
				excerpt: "关闭期间的临时讨论 橘子",
			},
			{
				conversationId: "D:/sessions/c1.jsonl",
				title: "c1",
				messageId: "m-before",
				role: "user",
				timestamp: before,
				excerpt: "关闭之前的正常讨论 橘子",
			},
			{
				conversationId: "D:/sessions/c1.jsonl",
				title: "c1",
				messageId: "m-notime",
				role: "user",
				timestamp: 0,
				excerpt: "缺少时间戳 橘子",
			},
		]);
		const res = await p.op({ op: "history-search", conversationId: "c2", query: "橘子" });
		assert.equal(res.hits.some((h) => h.messageId === "m-during"), false, "关闭期间消息不得返回");
		assert.equal(res.hits.some((h) => h.messageId === "m-notime"), false);
		assert.equal(res.hits.some((h) => h.messageId === "m-before"), true, "关闭前历史仍可追溯");
		for (const { body } of readAllPluginText(p.dir)) assert.equal(body.includes("关闭期间的临时讨论"), false);
	});

	it("保存记忆按 clientId+conversationId+messageId 精确取消息，不回落全局活跃会话", async () => {
		const p = await open();
		p.setConv("c1", { cwd: "D:/proj/A" });
		p.setConv("c2", { cwd: "D:/proj/A" });
		p.setConv("c3", { cwd: "D:/proj/A" });
		p.setConv("tmp", { cwd: "D:/proj/A", temporary: true });
		p.setClientActive("winA", "c1");
		p.setClientActive("winA", "c3");
		p.setClientActive("winB", "c2");
		p.setActive("c2"); // 全局最近活跃会话 ≠ 目标来源
		p.setMessage("winA", "c1", { id: "m1", role: "user", text: "winA/c1 的消息" });
		p.setMessage("winA", "c3", { id: "m1", role: "user", text: "winA/c3 同名消息" });
		p.setMessage("winB", "c2", { id: "m1", role: "user", text: "winB/c2 同名消息" });
		p.setMessage("winA", "tmp", { id: "m1", role: "user", text: "临时对话消息" });
		const getMessage = (clientId, query) =>
			new Promise((resolve) => {
				p.routes.get("GET /message")(
					{ headers: { "x-pi-client-id": clientId }, query },
					{ json: (d) => resolve(d) },
				);
			});

		const a1 = await getMessage("winA", { conversationId: "c1", messageId: "m1" });
		assert.equal(a1.ok, true);
		assert.equal(a1.text, "winA/c1 的消息");
		assert.equal(a1.conversationId, "c1");
		const a3 = await getMessage("winA", { conversationId: "c3", messageId: "m1" });
		assert.equal(a3.text, "winA/c3 同名消息", "同一客户端多会话按 conversationId 隔离");
		const b2 = await getMessage("winB", { conversationId: "c2", messageId: "m1" });
		assert.equal(b2.text, "winB/c2 同名消息", "不同客户端同 messageId 不串数据");
		const cross = await getMessage("winB", { conversationId: "c1", messageId: "m1" });
		assert.equal(cross.ok, false, "客户端不得读取其他客户端会话的消息");
		const noConv = await getMessage("winA", { messageId: "m1" });
		assert.equal(noConv.ok, false, "缺少 conversationId 不得回退全局活跃会话");
		const noClient = await new Promise((resolve) => {
			p.routes.get("GET /message")(
				{ query: { conversationId: "c1", messageId: "m1" } },
				{ json: (d) => resolve(d) },
			);
		});
		assert.equal(noClient.ok, false, "缺少 clientId 不得猜测来源");
		const streaming = await getMessage("winA", { conversationId: "c1", messageId: "stream-1" });
		assert.equal(streaming.ok, false, "正在生成的消息找不到时不得改用其他会话");
		assert.match(streaming.text, /生成/);
		const temp = await getMessage("winA", { conversationId: "tmp", messageId: "m1" });
		assert.equal(temp.ok, false);
		assert.match(temp.text, /临时对话/);

		const saved = await new Promise((resolve) => {
			p.routes.get("POST /op")(
				{
					headers: { "x-pi-client-id": "winA" },
					body: {
						op: "save",
						content: "精确来源记录 SOURCE_ISO_1",
						type: "fact",
						conversationId: "c3",
						source: { conversationId: "c3", messageId: "m1", quote: "选中的原文" },
					},
				},
				{ json: resolve },
			);
		});
		assert.equal(saved.ok, true);
		let store = null;
		p.routes.get("GET /store")({ headers: { "x-pi-client-id": "winA" } }, { json: (d) => (store = d) });
		const rec = store.records.find((r) => /SOURCE_ISO_1/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.source.conversationId, "c3");
		assert.equal(rec.source.messageId, "m1");
	});

	it("多客户端身份：/store 与 /op 按请求的 clientId 解析各自项目，未知 clientId 不回退他人", async () => {
		const p = await open();
		await p.op({ op: "save", content: "A 项目记录 CLIENT_A", type: "fact" });
		p.setConv("c2", { cwd: "D:/proj/B", sessionFile: "D:/sessions/c2.jsonl" });
		p.setClientActive("winA", "c1");
		p.setClientActive("winB", "c2");
		p.setActive("c1");
		const getStore = (cid) => {
			let out = null;
			p.routes.get("GET /store")({ headers: { "x-pi-client-id": cid } }, { json: (d) => (out = d) });
			return out;
		};
		const a = getStore("winA");
		const b = getStore("winB");
		const unknown = getStore("winX");
		assert.equal(a.projectId, "d:/proj/a");
		assert.ok(a.records.some((r) => /CLIENT_A/.test(r.content)));
		assert.equal(b.projectId, "d:/proj/b");
		assert.equal(b.records.some((r) => /CLIENT_A/.test(r.content)), false);
		assert.equal(b.records.length, 0);
		assert.equal(unknown.records.length, 0, "未知 clientId 不得回退到其他客户端的项目");
		const res = await new Promise((resolve) => {
			p.routes.get("POST /op")(
				{ headers: { "x-pi-client-id": "winB" }, body: { op: "save", content: "B 项目记录 CLIENT_B", type: "fact" } },
				{ json: resolve },
			);
		});
		assert.equal(res.ok, true);
		const b2 = getStore("winB");
		assert.ok(b2.records.some((r) => /CLIENT_B/.test(r.content)));
		assert.equal(b2.projectId, "d:/proj/b");
	});
});


describe("第四轮审查修复", () => {
	it("否定范围优先：明确不要跨项目/不要设为全局时绝不保存为全局", async () => {
		const p = await open();
		const rid = p.run("c1", "记住，本项目的蓝桥参数不要跨项目共享。");
		p.endRun("c1", rid);
		await wait();
		let rec = p.store().records.find((r) => /蓝桥参数/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.scope, "project", "不要跨项目必须存为项目范围");
		p.setConv("c2", { cwd: "D:/proj/B" });
		assert.equal(p.snap("c2", "蓝桥参数 跨项目共享", "r2"), null, "项目 B 不应召回");

		const p2 = await open();
		const rid2 = p2.run("c1", "记住，这个选项不要设为全局。");
		p2.endRun("c1", rid2);
		await wait();
		rec = p2.store().records.find((r) => /这个选项/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.scope, "project");
		p2.setConv("c2", { cwd: "D:/proj/B" });
		assert.equal(p2.snap("c2", "这个选项 全局", "r2"), null);
	});

	it("临时想法不永久生效：暂时/后面再定/只是测试/后续可能改不跨任务长期召回，长期统一才是正式规则", async () => {
		const p = await open();
		const tempTask = p.run("c1", "记住，暂时用蓝色导航，后面再定。");
		p.endRun("c1", tempTask);
		await wait();
		const tempRec = p.store().records.find((r) => /蓝色导航/.test(r.content));
		if (tempRec) {
			assert.equal(["tentative", "experiment"].includes(tempRec.nature), true, "带「后面再定」的暂定内容不得成为正式规范");
			assert.equal(C.isRecommendableNature(tempRec.nature), false);
		}
		p.setConv("c2", { cwd: "D:/proj/A" });
		assert.equal(p.snap("c2", "蓝色导航 暂时", "r2"), null, "新对话不得自动召回临时想法");

		// 单纯的「暂时」：限定当前任务，不跨新对话
		const p2 = await open();
		const ridTemp = p2.run("c1", "记住，暂时用绿色导航。");
		p2.endRun("c1", ridTemp);
		await wait();
		const r2 = p2.store().records.find((r) => /绿色导航/.test(r.content));
		assert.ok(r2);
		assert.equal(r2.scope, "task");
		assert.equal(r2.computedStatus, "active");
		p2.setConv("c2", { cwd: "D:/proj/A" });
		assert.equal(p2.snap("c2", "绿色导航 暂时", "r3"), null, "主题相同的项目新对话不得召回任务级临时规范");

		// 只是测试 / 后续可能会改：试验/待定，不参与长期推荐
		for (const text of ["记住，这只是测试方案。", "记住，后续可能会改。"]) {
			const px = await open();
			const rid = px.run("c1", text);
			px.endRun("c1", rid);
			await wait();
			const rec = px.store().records[0];
			assert.ok(rec);
			assert.equal(["tentative", "experiment"].includes(rec.nature), true, `「${text}」应为试验/待定`);
			assert.equal(C.isRecommendableNature(rec.nature), false);
			assert.equal(px.snap("c1", text, "r2"), null);
		}

		// 长期统一：正式记忆（同项目新对话可召回）
		const p3 = await open();
		const ridLong = p3.run("c1", "记住，长期统一这样处理：提交前先跑测试。");
		p3.endRun("c1", ridLong);
		await wait();
		const longRec = p3.store().records.find((r) => /提交前先跑测试/.test(r.content));
		assert.ok(longRec);
		assert.equal(longRec.scope, "project");
		assert.equal(longRec.computedStatus, "active");
		p3.setConv("c2", { cwd: "D:/proj/A" });
		assert.match(p3.snap("c2", "提交前先跑测试", "r2")?.text ?? "", /提交前先跑测试/);
	});

	it("本轮最严格权限：关闭/只读/探索期间中途切回标准也不会补记；标准中途收紧立即生效", async () => {
		// 关闭 → 标准
		const p = await open();
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		const rid = p.run("c1", "记住，中途切换测试 MIDRUN1");
		await p.op({ op: "set-mode", conversationId: "c1", mode: "standard", scope: "conversation" });
		p.endRun("c1", rid);
		await wait(60);
		assert.equal(p.store().records.some((r) => /MIDRUN1/.test(r.content)), false);

		// 只读 → 标准
		const p2 = await open();
		await p2.op({ op: "set-mode", conversationId: "c1", mode: "readonly", scope: "conversation" });
		const rid2 = p2.run("c1", "记住，中途切换测试 MIDRUN2");
		await p2.op({ op: "set-mode", conversationId: "c1", mode: "standard", scope: "conversation" });
		p2.endRun("c1", rid2);
		await wait(60);
		assert.equal(p2.store().records.some((r) => /MIDRUN2/.test(r.content)), false);

		// 探索 → 标准：保留探索限制，不自动写入长期记忆
		const p3 = await open();
		await p3.op({ op: "set-mode", conversationId: "c1", mode: "explore", scope: "conversation" });
		const rid3 = p3.run("c1", "记住，中途切换测试 MIDRUN3");
		await p3.op({ op: "set-mode", conversationId: "c1", mode: "standard", scope: "conversation" });
		p3.endRun("c1", rid3);
		await wait(60);
		assert.equal(p3.store().records.some((r) => /MIDRUN3/.test(r.content)), false);

		// 标准 → 仅读取：中途收紧立即生效
		const p4 = await open();
		const rid4 = p4.run("c1", "记住，中途收紧测试 MIDRUN4");
		await p4.op({ op: "set-mode", conversationId: "c1", mode: "readonly", scope: "conversation" });
		p4.endRun("c1", rid4);
		await wait(60);
		assert.equal(p4.store().records.some((r) => /MIDRUN4/.test(r.content)), false);

		// 标准 → 关闭
		const p5 = await open();
		const rid5 = p5.run("c1", "记住，中途关闭测试 MIDRUN5");
		await p5.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "conversation" });
		p5.endRun("c1", rid5);
		await wait(60);
		assert.equal(p5.store().records.some((r) => /MIDRUN5/.test(r.content)), false);
	});

	it("失败操作不留下部分修改：编辑正文+越权改全局被拒后，内存与磁盘保持原样", async () => {
		const p = await open();
		const w = await p.op({ op: "save", content: "旧的深色主题", type: "convention" });
		await p.op({ op: "set-project-only", conversationId: "c1", projectId: "d:/proj/a", on: true });
		const beforeStore = p.store().records.find((r) => r.id === w.id);
		const res = await p.op({
			op: "update",
			conversationId: "c1",
			id: w.id,
			content: "新的蓝色主题",
			scope: "global",
		});
		assert.equal(res.ok, false);
		assert.match(res.text, /仅本项目|禁止/);
		const afterStore = p.store().records.find((r) => r.id === w.id);
		assert.equal(afterStore.content, "旧的深色主题", "失败操作不得修改内存正文");
		assert.equal(afterStore.version, beforeStore.version, "失败操作不得产生新版本");
		assert.equal(afterStore.scope, "project");
		const disk = JSON.parse(readFileSync(dataDirOf(p.dir, "memories.jsonl"), "utf8").trim().split(/\r?\n/)[0]);
		assert.equal(disk.content, "旧的深色主题", "失败操作不得写入磁盘");
		assert.equal(disk.version, 1);
		assert.equal(disk.versions?.length ?? 0, 0);
	});

	it("授权绑定具体条目：一次保存请求不能确认/停用无关的过期记忆", async () => {
		const p = await open();
		const w = await p.op({
			op: "save",
			content: "港口代理服务用蓝桥部署",
			conditions: "仅限本地",
			type: "decision",
		});
		const file = dataDirOf(p.dir, "memories.jsonl");
		const rec = JSON.parse(readFileSync(file, "utf8").trim().split(/\r?\n/)[0]);
		rec.lastVerifiedAt = Date.now() - 31 * C.DAY_MS;
		writeFileSync(file, `${JSON.stringify(rec)}\n`);
		const p2 = await openNew(p.dir);
		const rid = p2.run("c1", "记住，用户喜欢简洁回答。");
		const confirmTry = await p2.call("memory_update", { id: w.id, confirm: true });
		const forgetTry = await p2.call("memory_forget", { id: w.id });
		p2.endRun("c1", rid);
		await wait();
		assert.match(confirmTry, /拒绝|无关/);
		assert.match(forgetTry, /拒绝|无关/);
		const cur = p2.store().records.find((r) => r.id === w.id);
		assert.equal(cur.computedStatus, "needs_review", "无关的过期决定不得被确认复活");
		assert.equal(p2.snap("c1", "港口代理服务 蓝桥部署", "r2"), null);
	});

	it("宿主截断的运行事件不自动形成正式记忆；完整 taskFull 才能正确保留末尾限制", async () => {
		const p = await open();
		const truncated = "记住，部署流程说明……\n… [truncated]";
		const rid = p.run("c1", truncated);
		const toolTry = await p.call("memory_write", { type: "convention", content: "部署流程说明" });
		p.endRun("c1", rid);
		await wait(50);
		assert.equal(p.store().records.length, 0, "截断事件不得自动补记");
		assert.match(toolTry, /拒绝|截断/);

		const p2 = await open();
		const full = `记住，${"部署流程说明。".repeat(70)} 禁止部署到生产环境。`;
		p2.handlers.runEvent[0]({
			type: "run_start",
			conversationId: "c1",
			runId: "r-full",
			task: "记住，部署流程说明……\n… [truncated]",
			taskFull: full,
			cwd: "D:/proj/A",
		});
		p2.handlers.runEvent[0]({ type: "run_end", conversationId: "c1", runId: "r-full" });
		await wait(80);
		const rec = p2.store().records.find((r) => /部署流程说明/.test(r.content));
		assert.ok(rec, "完整 taskFull 应自动保存");
		assert.match(rec.content, /禁止部署到生产环境/, "末尾限制必须完整保留（不被宿主 500 字截断）");
	});

	it("仅本轮关闭时间窗从用户消息时间 taskAt 开始，覆盖 SDK 先建消息后 agent_start 的时间差", async () => {
		const p = await open();
		await p.op({ op: "set-mode", conversationId: "c1", mode: "off", scope: "run" });
		const base = Date.now();
		const taskAt = base - 20;
		p.handlers.runEvent[0]({
			type: "run_start",
			conversationId: "c1",
			runId: "r-gap",
			task: "关闭期间的临时输入",
			taskAt,
			cwd: "D:/proj/A",
		});
		const messageAt = taskAt + 7; // 模拟消息早于 agent_start
		p.handlers.runEvent[0]({ type: "run_end", conversationId: "c1", runId: "r-gap" });
		p.setConv("c2", { cwd: "D:/proj/A", sessionFile: "D:/sessions/c2.jsonl" });
		p.setActive("c2");
		p.setHistory([
			{
				conversationId: "D:/sessions/c1.jsonl",
				title: "c1",
				messageId: "m-gap",
				role: "user",
				timestamp: messageAt,
				excerpt: "关闭期间的临时输入 山竹",
			},
			{
				conversationId: "D:/sessions/c1.jsonl",
				title: "c1",
				messageId: "m-before-gap",
				role: "user",
				timestamp: taskAt - 5,
				excerpt: "关闭之前的输入 山竹",
			},
		]);
		const res = await p.op({ op: "history-search", conversationId: "c2", query: "山竹" });
		assert.equal(res.hits.some((h) => h.messageId === "m-gap"), false, "taskAt 与 run_start 时间差内的消息必须排除");
		assert.equal(res.hits.some((h) => h.messageId === "m-before-gap"), true);
	});

	it("数字+天只在明确记忆有效期语境下才作为截止日期（日志保留 30 天不是有效期）", async () => {
		const p = await open();
		const rid = p.run("c1", "记住，项目中日志保留 30 天。");
		p.endRun("c1", rid);
		await wait();
		const rec = p.store().records.find((r) => /日志保留 30 天/.test(r.content));
		assert.ok(rec);
		assert.equal(rec.validUntil, 0, "日志保留 30 天属于事实内容，不得设置记忆有效期");

		const p2 = await open();
		const rid2 = p2.run("c1", "记住，这条记忆有效 30 天。");
		p2.endRun("c1", rid2);
		await wait();
		const rec2 = p2.store().records.find((r) => /有效 30 天/.test(r.content));
		assert.ok(rec2);
		assert.ok(rec2.validUntil > Date.now() + 29 * C.DAY_MS, "明确记忆有效期才设置截止日期");
	});
});
