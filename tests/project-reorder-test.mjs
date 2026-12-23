/**
 * 左侧项目拖拽排序协议/持久化冒烟（零 token）：
 *   - reorder_projects 校验重复/未知路径、拒绝并保持原顺序 + 错误提示；
 *   - 重排展示的 20 个项目：保留未展示的 10 个持久化项目及其相对顺序与所有 lastUsed；
 *   - 不修改当前工作目录、不影响已删除项目墓碑；
 *   - 重排后缓存同步更新（紧接 list_projects 立即回新顺序）；
 *   - 历史会话自动发现、尚未持久化的项目可被纳入排序并沿用其 lastUsed；
 *   - 删除项目后其他项目相对顺序保持不变；
 *   - 重启服务端后重新读取 client-state 仍保留用户排列。
 * 运行：npm run build && node tests/project-reorder-test.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { portUp } from "./lib/port-utils.mjs";

const REPO_ROOT = fileURLToPath(new globalThis.URL("../", import.meta.url));
const PORT = 30000 + Math.floor(Math.random() * 5000);
const baseTmp = mkdtempSync(join(tmpdir(), "pi-web-proj-order-"));
const dataDir = join(baseTmp, "data");
const agentDir = join(baseTmp, "agent");
mkdirSync(dataDir, { recursive: true });
mkdirSync(agentDir, { recursive: true });

let failures = 0;
function check(name, ok, extra = "") {
	console.log(`${ok ? "✓" : "✗"} ${name}${extra ? " — " + extra : ""}`);
	if (!ok) failures++;
}

const projects = Array.from({ length: 22 }, (_, i) => {
	const dir = join(baseTmp, `p${String(i).padStart(2, "0")}`);
	mkdirSync(dir, { recursive: true });
	return dir;
});
const discoveredDir = join(baseTmp, "discovered-project");
mkdirSync(discoveredDir, { recursive: true });
const removedDir = join(baseTmp, "removed-project");
mkdirSync(removedDir, { recursive: true });
const workDir = projects[0];

function normalize(p) {
	return p.replace(/\\/g, "/").toLowerCase();
}
const eqOrder = (actual, expected) =>
	actual.length === expected.length && actual.every((p, i) => normalize(p) === normalize(expected[i]));

/** 种一条历史会话，用于“从历史中发现、尚未持久化”的项目。 */
function seedSession(cwd, id, text, tsMs) {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const dir = join(agentDir, "sessions", safePath);
	mkdirSync(dir, { recursive: true });
	const stamp = new Date(tsMs).toISOString();
	const file = join(dir, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id, timestamp: stamp, cwd }),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: stamp,
				message: { role: "user", content: [{ type: "text", text }], timestamp: tsMs },
			}),
		].join("\n") + "\n",
	);
}
const discoveredTs = 1750000000000;
seedSession(discoveredDir, "disc-session", "auto discovered project", discoveredTs);

const stateFile = join(dataDir, "client-state.json");
writeFileSync(
	stateFile,
	JSON.stringify(
		{
			"order-client": {
				lastCwd: projects[5],
				projects: projects.map((path, i) => ({ path, lastUsed: 1000 + i })),
				removedProjects: [removedDir],
			},
		},
		null,
		2,
	),
);

const servers = [];
async function startServer() {
	const proc = spawn(process.execPath, ["dist/server/index.js"], {
		cwd: REPO_ROOT,
		env: {
			...process.env,
			PI_WEB_PORT: String(PORT),
			PI_WEB_DATA_DIR: dataDir,
			PI_CODING_AGENT_DIR: agentDir,
			PI_WEB_CWD: workDir,
		},
		stdio: "ignore",
	});
	servers.push(proc);
	for (let i = 0; i < 80; i++) {
		await sleep(200);
		try {
			if (await portUp(PORT)) return;
		} catch {
			/* starting */
		}
	}
	throw new Error(`server did not start on ${PORT}`);
}
function stopServers() {
	for (const proc of servers.splice(0)) {
		try {
			proc.kill();
		} catch {
			/* gone */
		}
	}
}

function connect(clientId) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
		const inbox = [];
		const waiters = [];
		const api = {
			ws,
			async next(pred, what, ms = 8000) {
				const existing = inbox.findIndex(pred);
				if (existing >= 0) return inbox.splice(existing, 1)[0];
				return new Promise((res, rej) => {
					const t = setTimeout(() => rej(new Error(`timeout waiting for ${what}`)), ms);
					waiters.push((m) => {
						if (pred(m)) {
							clearTimeout(t);
							res(m);
							return true;
						}
						return false;
					});
				});
			},
			send(m) {
				ws.send(JSON.stringify(m));
			},
		};
		ws.onopen = () => {
			api.send({ type: "hello", clientId });
			resolve(api);
		};
		ws.onmessage = (ev) => {
			let msg;
			try {
				msg = JSON.parse(String(ev.data));
			} catch {
				return;
			}
			inbox.push(msg);
			for (let i = 0; i < waiters.length; i++) {
				if (waiters[i](msg)) {
					waiters.splice(i, 1);
					i--;
				}
			}
		};
		ws.onerror = reject;
	});
}

function readState() {
	return JSON.parse(readFileSync(stateFile, "utf8"));
}
function projectPaths(msg) {
	return (msg.projects ?? []).map((p) => p.path);
}
function projectTimes(msg) {
	return new Map((msg.projects ?? []).map((p) => [normalize(p.path), p.lastUsed]));
}

async function main() {
	await startServer();

	// ---- 主客户端：22 个持久化项目（展示 20 + 隐藏 2） ----
	const c = await connect("order-client");
	await c.next((m) => m.type === "ready", "ready");
	const snap0 = await c.next((m) => m.type === "snapshot", "snapshot");
	check("初始工作目录来自 lastCwd", normalize(snap0.state.cwd) === normalize(projects[5]));

	c.send({ type: "list_projects" });
	const p0 = await c.next((m) => m.type === "projects", "projects #1");
	const initial = projectPaths(p0);
	check(
		"初次 list_projects：展示持久化的前 20 个（上限 20）",
		eqOrder(initial, projects.slice(0, 20)),
		initial.map((p) => p.split(/[\\/]/).pop()).join(","),
	);
	const timesBefore = projectTimes(p0);

	const requested = [projects[1], projects[0], ...projects.slice(2, 20)];
	c.send({ type: "reorder_projects", paths: requested });
	const p1 = await c.next(
		(m) => m.type === "projects" && eqOrder(projectPaths(m), requested),
		"projects #2 (reorder) ack",
	);
	check("reorder_projects 回传确认后的新排列", eqOrder(projectPaths(p1), requested));
	const timesAfter = projectTimes(p1);
	const sameTimes = [...timesBefore.entries()].every(([path, t]) => timesAfter.get(path) === t);
	check("排序不改任何项目 lastUsed", sameTimes);

	// 缓存同步：紧接着 list_projects（TTL 内走缓存）必须立即返回新顺序
	c.send({ type: "list_projects" });
	const pCache = await c.next(
		(m) => m.type === "projects" && eqOrder(projectPaths(m), requested),
		"projects #3 (cache)",
	);
	check("重排后缓存同步更新（TTL 内 list_projects 不回旧顺序）", eqOrder(projectPaths(pCache), requested));

	c.send({ type: "get_state" });
	const snap1 = await c.next((m) => m.type === "snapshot", "snapshot #2");
	check("排序不修改当前工作目录", normalize(snap1.state.cwd) === normalize(projects[5]));

	const disk1 = readState()["order-client"];
	check(
		"持久化数组：重排后的 20 个 + 未展示的 2 个保持原相对顺序（共 22，不丢项目）",
		eqOrder(
			disk1.projects.map((p) => p.path),
			[...requested, projects[20], projects[21]],
		),
		disk1.projects.map((p) => p.path.split(/[\\/]/).pop()).join(","),
	);
	check(
		"持久化 lastUsed 全部保持不变（与重排前一致）",
		disk1.projects.every((p) => {
			const before = timesBefore.get(normalize(p.path));
			if (before !== undefined) return p.lastUsed === before;
			const i = projects.findIndex((x) => normalize(x) === normalize(p.path));
			return i >= 0 && p.lastUsed === 1000 + i;
		}),
	);
	check("持久化 lastCwd 未改变", normalize(disk1.lastCwd) === normalize(projects[5]));
	check(
		"已删除项目墓碑未受影响",
		Array.isArray(disk1.removedProjects) && disk1.removedProjects.some((p) => normalize(p) === normalize(removedDir)),
	);

	// 无效顺序：重复项、未知路径
	c.send({ type: "reorder_projects", paths: [projects[1], projects[1], projects[0]] });
	const dupNotice = await c.next(
		(m) => m.type === "notice" && m.level === "error" && String(m.text).includes("项目排序"),
		"notice duplicate",
	);
	const dupProjects = await c.next(
		(m) => m.type === "projects" && eqOrder(projectPaths(m), requested),
		"projects (dup reject)",
	);
	check(
		"重复路径被拒绝并提示错误",
		dupNotice.level === "error" && String(dupNotice.text).includes("项目排序"),
		dupNotice.text,
	);
	check("重复路径拒绝后保持原顺序", eqOrder(projectPaths(dupProjects), requested));

	c.send({ type: "reorder_projects", paths: [projects[1], join(baseTmp, "not-a-project")] });
	const unkNotice = await c.next(
		(m) => m.type === "notice" && m.level === "error" && String(m.text).includes("项目排序"),
		"notice unknown",
	);
	const unkProjects = await c.next(
		(m) => m.type === "projects" && eqOrder(projectPaths(m), requested),
		"projects (unknown reject)",
	);
	check("未知路径被拒绝并提示错误", unkNotice.level === "error");
	check("未知路径拒绝后保持原顺序", eqOrder(projectPaths(unkProjects), requested));

	// 删除一个项目：其他项目相对顺序保持不变
	c.send({ type: "remove_project", path: projects[2] });
	const pRemove = await c.next(
		(m) =>
			m.type === "projects" &&
			eqOrder(projectPaths(m), [...requested.filter((p) => normalize(p) !== normalize(projects[2])), projects[20]]),
		"projects after remove",
	);
	const expectedAfterRemove = requested.filter((p) => normalize(p) !== normalize(projects[2]));
	const expectedVisibleAfterRemove = [...expectedAfterRemove, projects[20]];
	check(
		"删除项目后展示顺序中其余项目保持相对顺序（下一位隐藏项目补入末尾）",
		eqOrder(projectPaths(pRemove), expectedVisibleAfterRemove),
	);
	const diskRemove = readState()["order-client"];
	check(
		"删除项目后持久化仍保留隐藏项目且其他顺序不变",
		eqOrder(
			diskRemove.projects.map((p) => p.path),
			[...expectedAfterRemove, projects[20], projects[21]],
		),
	);

	// ---- 历史自动发现、未持久化的项目纳入排序 ----
	const cd = await connect("disc-client");
	await cd.next((m) => m.type === "ready", "ready disc");
	await cd.next((m) => m.type === "snapshot", "snapshot disc");
	cd.send({ type: "list_projects" });
	const pd = await cd.next(
		(m) => m.type === "projects" && projectPaths(m).some((p) => normalize(p) === normalize(discoveredDir)),
		"projects disc",
	);
	const discPaths = projectPaths(pd);
	const forDisc = workDir;
	check(
		"新客户端项目列表：默认 cwd + 历史会话自动发现的项目",
		discPaths.some((p) => normalize(p) === normalize(forDisc)) &&
			discPaths.some((p) => normalize(p) === normalize(discoveredDir)),
		discPaths.join(","),
	);
	const discTimes = projectTimes(pd);
	cd.send({ type: "reorder_projects", paths: [discoveredDir, forDisc] });
	const pd2 = await cd.next(
		(m) => m.type === "projects" && eqOrder(projectPaths(m), [discoveredDir, forDisc]),
		"projects disc reorder",
	);
	check("自动发现项目可参与排序并回传新顺序", eqOrder(projectPaths(pd2), [discoveredDir, forDisc]));
	const diskDisc = readState()["disc-client"];
	check(
		"自动发现项目纳入持久化且沿用其 lastUsed",
		eqOrder(
			diskDisc.projects.map((p) => p.path),
			[discoveredDir, forDisc],
		) && diskDisc.projects[0].lastUsed === discTimes.get(normalize(discoveredDir)),
	);
	cd.send({ type: "list_projects" });
	const pdCache = await cd.next(
		(m) => m.type === "projects" && eqOrder(projectPaths(m), [discoveredDir, forDisc]),
		"projects disc cache",
	);
	check("自动发现项目重排后缓存同步更新", eqOrder(projectPaths(pdCache), [discoveredDir, forDisc]));

	c.ws.close();
	cd.ws.close();

	// ---- 重启服务端后顺序保留 ----
	stopServers();
	await sleep(600);
	await startServer();
	const c2 = await connect("order-client");
	await c2.next((m) => m.type === "ready", "ready after restart");
	const snapR = await c2.next((m) => m.type === "snapshot", "snapshot after restart");
	check("重启后 lastCwd 保持", normalize(snapR.state.cwd) === normalize(projects[5]));
	c2.send({ type: "list_projects" });
	const pR = await c2.next((m) => m.type === "projects", "projects after restart");
	const expectedVisible = [...expectedAfterRemove, projects[20]];
	check(
		"重启服务端后项目顺序保留（展示重排后的前 20 个）",
		eqOrder(projectPaths(pR), expectedVisible),
		projectPaths(pR)
			.map((p) => p.split(/[\\/]/).pop())
			.join(","),
	);
	const diskR = readState()["order-client"];
	check(
		"重启后隐藏项目仍在持久化数组中且顺序正确",
		eqOrder(
			diskR.projects.map((p) => p.path),
			[...expectedAfterRemove, projects[20], projects[21]],
		),
	);
	c2.ws.close();
}

try {
	await main();
} catch (err) {
	console.error(`✗ ${err.stack || err.message}`);
	failures++;
} finally {
	stopServers();
	await sleep(200);
	try {
		rmSync(baseTmp, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
}
if (failures > 0) {
	console.error(`\n${failures} failed`);
	process.exit(1);
}
console.log("\n✅ project reorder test passed");
