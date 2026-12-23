/**
 * 左侧项目拖拽排序浏览器回归（真 Chrome + 真服务端，零 token）：
 *   - 折叠/展开项目拖动都只显示目录浮层，下属会话不跟随、不重挂载；
 *   - 目录行降低透明度、主题强调色插入指示线、无实时重排列表；
 *   - 展开项目按“目录行前 / 会话区后”判断插入位置；
 *   - 自动滚动（底部/顶部）、无效区域松开保持原顺序；
 *   - 单击切换展开保持原有功能，展开箭头/操作按钮不触发拖拽；
 *   - 松开后乐观排序 + 自动保存，刷新后保留；连续快速拖动最终顺序正确；
 *   - 深色/浅色主题下浮层与指示线样式正常。
 * 运行：npm run build && node tests/project-reorder-browser-test.mjs
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { portUp } from "./lib/port-utils.mjs";
import { CHROME_PATH } from "./lib/chrome.mjs";

const REPO_ROOT = fileURLToPath(new globalThis.URL("../", import.meta.url));
const PORT = 30000 + Math.floor(Math.random() * 5000);
const CLIENT_ID = "browser-reorder";
const baseTmp = mkdtempSync(join(tmpdir(), "pi-web-reorder-ui-"));
const dataDir = join(baseTmp, "data");
const agentDir = join(baseTmp, "agent");
mkdirSync(dataDir, { recursive: true });
mkdirSync(agentDir, { recursive: true });

const names = ["A", "B", "C", "D"];
const projects = names.map((name) => {
	const dir = join(baseTmp, name);
	mkdirSync(dir, { recursive: true });
	return dir;
});
const [projA, projB, projC, projD] = projects;

/** 给 A 项目种 16 条会话，展开后列表足够长以触发滚动/长项目插入规则。 */
function seedSessions(cwd, count) {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const dir = join(agentDir, "sessions", safePath);
	mkdirSync(dir, { recursive: true });
	for (let i = 0; i < count; i++) {
		const ts = 1750000000000 + i * 60_000;
		const stamp = new Date(ts).toISOString();
		const id = `sess-${String(i).padStart(2, "0")}`;
		writeFileSync(
			join(dir, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`),
			[
				JSON.stringify({ type: "session", version: 3, id, timestamp: stamp, cwd }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: stamp,
					message: { role: "user", content: [{ type: "text", text: `会话 ${i}` }], timestamp: ts },
				}),
			].join("\n") + "\n",
		);
	}
}
seedSessions(projA, 16);

const stateFile = join(dataDir, "client-state.json");
writeFileSync(
	stateFile,
	JSON.stringify(
		{
			[CLIENT_ID]: {
				lastCwd: projA,
				projects: projects.map((path, i) => ({ path, lastUsed: 5000 + i })),
				removedProjects: [],
			},
		},
		null,
		2,
	),
);

const server = spawn(process.execPath, ["dist/server/index.js"], {
	cwd: REPO_ROOT,
	env: {
		...process.env,
		PI_WEB_PORT: String(PORT),
		PI_WEB_DATA_DIR: dataDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_WEB_CWD: projA,
	},
	stdio: "ignore",
});

let failures = 0;
function check(name, ok, extra = "") {
	console.log(`${ok ? "✓" : "✗"} ${name}${extra ? " — " + extra : ""}`);
	if (!ok) failures++;
}

function savedOrderNames() {
	try {
		const state = JSON.parse(readFileSync(stateFile, "utf8"))[CLIENT_ID];
		return (state?.projects ?? []).map((p) => p.path.split(/[\\/]/).pop());
	} catch {
		return [];
	}
}
async function waitSavedOrder(expected, ms = 4000) {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (JSON.stringify(savedOrderNames()) === JSON.stringify(expected)) return true;
		await sleep(60);
	}
	return false;
}

async function waitServer() {
	for (let i = 0; i < 100; i++) {
		await sleep(200);
		try {
			if (await portUp(PORT)) return;
		} catch {
			/* starting */
		}
	}
	throw new Error(`server did not start on ${PORT}`);
}

async function main() {
	await waitServer();
	const browser = await chromium.launch({ executablePath: CHROME_PATH });
	const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
	const pageErrors = [];
	page.on("pageerror", (e) => pageErrors.push(String(e)));
	await page.addInitScript((cid) => {
		try {
			sessionStorage.setItem("pi-web-client-id", cid);
		} catch {
			/* ignore */
		}
	}, CLIENT_ID);
	await page.goto(`http://localhost:${PORT}/`);
	await page.waitForSelector(".boot-wait", { state: "hidden", timeout: 60000 });
	await page.waitForSelector(".topbar", { timeout: 8000 });
	await page.waitForFunction(() => document.querySelectorAll(".project-tree-scroll .lp-tree-project").length === 4, {
		timeout: 15000,
	});
	await page.waitForSelector(".lp-tree-session-row", { timeout: 10000 });

	const order = () =>
		page.evaluate(() =>
			Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).map(
				(el) => el.querySelector(".lp-tree-project-row .project-name")?.textContent ?? "",
			),
		);
	const waitOrder = (expected) =>
		page.waitForFunction(
			(exp) => {
				const got = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).map(
					(el) => el.querySelector(".lp-tree-project-row .project-name")?.textContent ?? "",
				);
				return got.length === exp.length && got.every((x, i) => x === exp[i]);
			},
			expected,
			{ timeout: 5000 },
		);
	const rowRect = (name) =>
		page.evaluate((n) => {
			const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
				(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === n,
			);
			const row = el?.querySelector(".lp-tree-project-row");
			const name = el?.querySelector(".lp-tree-project-row .project-name");
			if (!row || !name) return null;
			const r = row.getBoundingClientRect();
			const nr = name.getBoundingClientRect();
			return {
				x: r.x,
				y: r.y,
				width: r.width,
				height: r.height,
				cx: nr.x + Math.min(24, nr.width / 2),
				cy: r.y + r.height / 2,
			};
		}, name);
	const listRect = () =>
		page.evaluate(() => {
			const el = document.querySelector(".project-tree-scroll");
			const r = el.getBoundingClientRect();
			return {
				x: r.x,
				y: r.y,
				width: r.width,
				height: r.height,
				scrollTop: el.scrollTop,
				scrollHeight: el.scrollHeight,
				clientHeight: el.clientHeight,
			};
		});
	const sessionRectIn = (name, index) =>
		page.evaluate(
			({ n, i }) => {
				const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
					(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === n,
				);
				const rows = el?.querySelectorAll(".lp-tree-session-row") ?? [];
				const row = rows[Math.min(i, rows.length - 1)];
				if (!row) return null;
				const r = row.getBoundingClientRect();
				return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
			},
			{ n: name, i: index },
		);
	const drag = async (fromName, to, { holdMs = 80, release = true } = {}) => {
		const from = await rowRect(fromName);
		await page.mouse.move(from.cx, from.cy);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 8 });
		if (holdMs) await sleep(holdMs);
		if (release) await page.mouse.up();
	};

	check("初始项目顺序与界面结构正常（无新增手柄/排序按钮）", JSON.stringify(await order()) === JSON.stringify(names));
	check(
		"项目行没有额外拖拽手柄/排序按钮",
		await page.evaluate(
			() =>
				document.querySelectorAll(
					".project-tree-scroll .lp-tree-project-row .lp-project-drag-handle, .project-tree-scroll .lp-project-sort-btn",
				).length === 0,
		),
	);

	// 标记一个会话元素，验证拖动/排序过程中不会重挂载
	await page.evaluate(() => {
		const first = document.querySelector(".project-tree-scroll .lp-tree-session-row");
		if (first) first.dataset.keep = "1";
	});

	// ---- 1) 拖动折叠项目 B 到展开项目 A 的目录行上方 ----
	{
		const [a, fromB] = [await rowRect("A"), await rowRect("B")];
		await page.mouse.move(fromB.cx, fromB.cy);
		await page.mouse.down();
		await page.mouse.move(a.cx, a.cy, { steps: 8 });
		await sleep(120);
		const during = await page.evaluate(() => {
			const float = document.querySelector(".lp-project-drag-float");
			const dragging = document.querySelector(".lp-project-dragging");
			const indicator = document.querySelector(".lp-project-drop-indicator");
			const indicatorVisible = !!indicator && getComputedStyle(indicator).display !== "none";
			const sessionEls = document.querySelectorAll(".project-tree-scroll .lp-tree-session-row");
			return {
				floatExists: !!float,
				floatText: float?.textContent?.trim() ?? "",
				floatHasName: !!float?.querySelector(".project-name"),
				floatHasIcon: !!float?.querySelector("svg"),
				floatSessionCount:
					float?.querySelectorAll(".lp-tree-session-row, .session-item, .lp-tree-children").length ?? 0,
				draggingClass: !!dragging,
				draggingName: dragging?.querySelector(".project-name")?.textContent ?? "",
				draggingOpacity: dragging ? Number(getComputedStyle(dragging).opacity) : 1,
				floatOpacity: float ? Number(getComputedStyle(float).opacity) : 0,
				floatPointerEvents: float ? getComputedStyle(float).pointerEvents : "",
				indicatorVisible,
				indicatorColor: indicator ? getComputedStyle(indicator).backgroundColor : "",
				indicatorHeight: indicator ? getComputedStyle(indicator).height : "",
				sessionCount: sessionEls.length,
				keepConnected: !!document.querySelector('[data-keep="1"]'),
				orderUnchangedDuringDrag: Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project"))
					.map((el) => el.querySelector(".lp-tree-project-row .project-name")?.textContent)
					.join(","),
			};
		});
		check(
			"拖动时浮层仅显示目录图标与项目名 B",
			during.floatExists && during.floatText === "B" && during.floatHasName && during.floatHasIcon,
		);
		check(
			"浮层不包含会话 DOM、固定定位且 pointer-events:none",
			during.floatSessionCount === 0 && during.floatPointerEvents === "none",
		);
		check(
			"原目录行降低透明度并带拖动类",
			during.draggingClass && during.draggingName === "B" && during.draggingOpacity < 1,
		);
		check(
			"显示主题强调色水平插入指示线",
			during.indicatorVisible && during.indicatorHeight === "2px" && during.indicatorColor !== "rgba(0, 0, 0, 0)",
			`${during.indicatorColor} ${during.indicatorHeight}`,
		);
		check(
			"拖动期间不实时重排列表，下属会话不跟随/不重挂载",
			during.orderUnchangedDuringDrag === "A,B,C,D" && during.sessionCount === 5 && during.keepConnected,
		);
		await page.mouse.up();
		await waitOrder(["B", "A", "C", "D"]);
		check("松开后完成排序 B 到 A 前方", JSON.stringify(await order()) === JSON.stringify(["B", "A", "C", "D"]));
		check(
			"拖动结束后阻止误触点击：当前活动项目仍为 A，A 仍保持展开且会话未重挂载",
			await page.evaluate(() => {
				const activeName = document.querySelector(".project-item.active .project-name")?.textContent;
				const aEl = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
					(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
				);
				return (
					activeName === "A" &&
					(aEl?.querySelectorAll(".lp-tree-session-row").length ?? 0) === 5 &&
					!!document.querySelector('[data-keep="1"]')
				);
			}),
		);
		check(
			"排序自动保存到服务端（client-state 持久化顺序更新）",
			await waitSavedOrder(["B", "A", "C", "D"]),
			savedOrderNames().join(","),
		);
		check(
			"拖动后浮层与指示线已清理",
			await page.evaluate(
				() =>
					!document.querySelector(".lp-project-drag-float") &&
					!document.querySelector(".lp-project-drop-indicator") &&
					!document.querySelector(".lp-project-dragging"),
			),
		);
	}

	// ---- 2) 展开项目：靠近目录行 → 插到项目前；进入会话区 → 插到项目后 ----
	{
		const [a, fromD] = [await rowRect("A"), await rowRect("D")];
		await drag("D", { x: a.cx, y: a.cy }, { holdMs: 120 });
		await waitOrder(["B", "D", "A", "C"]);
		check(
			"拖到展开项目目录行附近优先插到该项目前方",
			JSON.stringify(await order()) === JSON.stringify(["B", "D", "A", "C"]),
		);
	}
	{
		const session = await sessionRectIn("A", 2);
		await drag("D", { x: session.cx, y: session.cy }, { holdMs: 120 });
		await waitOrder(["B", "A", "D", "C"]);
		check(
			"进入展开项目下属会话区域后判断插到该项目后方",
			JSON.stringify(await order()) === JSON.stringify(["B", "A", "D", "C"]),
		);
		check(
			"展开项目会话保持原数量且未重挂载",
			await page.evaluate(() => {
				const aEl = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
					(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
				);
				return (
					(aEl?.querySelectorAll(".lp-tree-session-row").length ?? 0) === 5 &&
					!!document.querySelector('[data-keep="1"]')
				);
			}),
		);
		check("排序自动保存（展开项目）", await waitSavedOrder(["B", "A", "D", "C"]), savedOrderNames().join(","));
	}

	// ---- 3) 自动滚动（底部 + 顶部）+ 拖到底部 ----
	{
		// 展开 A 的全部 16 条会话并缩小视口，确保列表出现滚动条（大项目场景）
		await sleep(150);
		await page.evaluate(() => {
			const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
				(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
			);
			el?.querySelector(".lp-tree-more")?.click();
		});
		await page.waitForFunction(
			() => {
				const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
					(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
				);
				return (el?.querySelectorAll(".lp-tree-session-row").length ?? 0) === 16;
			},
			{ timeout: 5000 },
		);
		await page.setViewportSize({ width: 1200, height: 620 });
		await sleep(100);
		const list = await listRect();
		check("展开长项目后列表可滚动", list.scrollHeight > list.clientHeight, `${list.scrollHeight}/${list.clientHeight}`);
		await page.evaluate(() => {
			document.querySelector(".project-tree-scroll").scrollTop = 0;
		});
		const fromB = await rowRect("B");
		await page.mouse.move(fromB.cx, fromB.cy);
		await page.mouse.down();
		// 先超过阈值进入拖拽，再停在列表底部边缘触发自动滚动
		await page.mouse.move(fromB.cx, fromB.cy + 20, { steps: 3 });
		await page.mouse.move(list.x + list.width / 2, list.y + list.height - 8, { steps: 6 });
		await sleep(900);
		const scrolledBottom = (await listRect()).scrollTop;
		check("拖动至列表底部自动滚动", scrolledBottom > 0, `scrollTop=${scrolledBottom}`);
		await page.mouse.up();
		await waitOrder(["A", "D", "C", "B"]);
		check(
			"自动滚动后松开可拖到列表底部（B 排到最后）",
			JSON.stringify(await order()) === JSON.stringify(["A", "D", "C", "B"]),
		);

		// 顶部自动滚动：把 B（当前最后，滚到底部可见）拖回顶部
		const fromB2 = await rowRect("B");
		if (fromB2) {
			await page.mouse.move(fromB2.cx, fromB2.cy);
			await page.mouse.down();
			await page.mouse.move(fromB2.cx, fromB2.cy - 20, { steps: 3 });
			await page.mouse.move(list.x + list.width / 2, list.y + 8, { steps: 6 });
			await sleep(900);
			const scrolledTop = (await listRect()).scrollTop;
			check("拖动至列表顶部自动滚动", scrolledTop < scrolledBottom, `scrollTop=${scrolledTop}`);
			await page.mouse.up();
			await waitOrder(["B", "A", "D", "C"]);
			check("顶部自动滚动松开放到列表顶部", JSON.stringify(await order()) === JSON.stringify(["B", "A", "D", "C"]));
			check("自动滚动排序保存", await waitSavedOrder(["B", "A", "D", "C"]), savedOrderNames().join(","));
			check(
				"长项目拖动后会话仍完整（16 条，未重挂载）",
				await page.evaluate(() => {
					const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
						(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
					);
					return (
						(el?.querySelectorAll(".lp-tree-session-row").length ?? 0) === 16 &&
						!!document.querySelector('[data-keep="1"]')
					);
				}),
			);
		} else {
			check("拖动至列表顶部自动滚动（B 行可见）", false, "B row not visible");
		}
	}

	// ---- 4) 无效区域松开保持原顺序 ----
	{
		await page.evaluate(() => {
			document.querySelector(".project-tree-scroll").scrollTop = 0;
		});
		const before = await order();
		const fromC = await rowRect("C");
		await page.mouse.move(fromC.cx, fromC.cy);
		await page.mouse.down();
		await page.mouse.move(fromC.cx, 8, { steps: 6 }); // 项目列表之外的顶部栏区域
		await sleep(120);
		await page.mouse.up();
		await sleep(250);
		check("拖动至无效区域后松开保持原顺序", JSON.stringify(await order()) === JSON.stringify(before));
	}

	// ---- 5) 原有单击 / 展开箭头行为不受影响 ----
	{
		await page.evaluate(() => {
			document.querySelector(".project-tree-scroll").scrollTop = 0;
		});
		const before = await order();
		const aEl = await rowRect("A");
		await page.mouse.click(aEl.cx, aEl.cy); // 单击目录行：收起 A
		await page.waitForFunction(
			() => {
				const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
					(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
				);
				return (el?.querySelectorAll(".lp-tree-session-row").length ?? 0) === 0;
			},
			{ timeout: 3000 },
		);
		check("普通单击项目目录保持原有展开/收起功能且不改顺序", JSON.stringify(await order()) === JSON.stringify(before));
		// 点击展开箭头（不做拖拽位移）
		const toggle = await page.evaluate(() => {
			const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
				(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
			);
			const t = el?.querySelector(".lp-tree-toggle");
			const r = t.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		});
		await page.mouse.click(toggle.x, toggle.y);
		await page.waitForFunction(
			() => {
				const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
					(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "A",
				);
				return (el?.querySelectorAll(".lp-tree-session-row").length ?? 0) > 0;
			},
			{ timeout: 3000 },
		);
		check("点击展开箭头正常展开且不改顺序", JSON.stringify(await order()) === JSON.stringify(before));

		// 按住展开箭头移动：不应进入拖拽
		const toggle2 = await page.evaluate(() => {
			const el = Array.from(document.querySelectorAll(".project-tree-scroll .lp-tree-project")).find(
				(e) => e.querySelector(".lp-tree-project-row .project-name")?.textContent === "C",
			);
			const t = el?.querySelector(".lp-tree-toggle");
			const r = t.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		});
		await page.mouse.move(toggle2.x, toggle2.y);
		await page.mouse.down();
		await page.mouse.move(toggle2.x + 2, toggle2.y + 30, { steps: 4 });
		await sleep(100);
		const noDrag = await page.evaluate(
			() => !document.querySelector(".lp-project-drag-float") && !document.querySelector(".lp-project-dragging"),
		);
		await page.mouse.move(toggle2.x, toggle2.y);
		await page.mouse.up();
		await sleep(150);
		check("按住展开箭头移动不触发拖拽", noDrag && JSON.stringify(await order()) === JSON.stringify(before));
	}

	// ---- 6) 连续快速拖动 + 刷新保留 ----
	{
		await page.evaluate(() => {
			document.querySelector(".project-tree-scroll").scrollTop = 0;
		});
		// 先收拢 A 减少高度，避免拖拽跨大段会话区
		const aNow = await rowRect("A");
		await page.mouse.click(aNow.cx, aNow.cy);
		await sleep(150);
		// 快速连续两次拖动：C 到顶部，D 到顶部
		const cRect = await rowRect("C");
		const topRect1 = await rowRect((await order())[0]);
		await page.mouse.move(cRect.cx, cRect.cy);
		await page.mouse.down();
		await page.mouse.move(topRect1.cx, topRect1.cy - 4, { steps: 5 });
		await sleep(30);
		await page.mouse.up();
		await sleep(30);
		const dRect = await rowRect("D");
		const topRect = await rowRect((await order())[0]);
		await page.mouse.move(dRect.cx, dRect.cy);
		await page.mouse.down();
		await page.mouse.move(topRect.cx, topRect.cy - 4, { steps: 5 });
		await sleep(30);
		await page.mouse.up();
		await waitOrder(["D", "C", "B", "A"]);
		check("连续快速拖动最终顺序正确", JSON.stringify(await order()) === JSON.stringify(["D", "C", "B", "A"]));
		check("连续拖动最终顺序已保存", await waitSavedOrder(["D", "C", "B", "A"]), savedOrderNames().join(","));
		await page.reload();
		await page.waitForSelector(".topbar", { timeout: 8000 });
		await page.waitForFunction(() => document.querySelectorAll(".project-tree-scroll .lp-tree-project").length === 4, {
			timeout: 12000,
		});
		await waitOrder(["D", "C", "B", "A"]);
		check("刷新页面后保留拖动后的项目排列", JSON.stringify(await order()) === JSON.stringify(["D", "C", "B", "A"]));
	}

	// ---- 7) 浅色主题下拖动样式正常（不落盘：拖到无效区域取消） ----
	{
		await page.setViewportSize({ width: 1200, height: 900 });
		await page.evaluate(() => localStorage.setItem("ccui:theme", "vs-code-light"));
		await page.reload();
		await page.waitForSelector(".topbar", { timeout: 8000 });
		await page.waitForFunction(() => document.querySelectorAll(".project-tree-scroll .lp-tree-project").length === 4, {
			timeout: 12000,
		});
		const from = await rowRect("C");
		const to = await rowRect("A");
		await page.mouse.move(from.cx, from.cy);
		await page.mouse.down();
		await page.mouse.move(to.cx, to.cy - 4, { steps: 6 });
		await sleep(120);
		const light = await page.evaluate(() => {
			const float = document.querySelector(".lp-project-drag-float");
			const indicator = document.querySelector(".lp-project-drop-indicator");
			return {
				floatBg: float ? getComputedStyle(float).backgroundColor : "",
				floatVisible: !!float && getComputedStyle(float).display !== "none",
				indicatorVisible: !!indicator && getComputedStyle(indicator).display !== "none",
				indicatorBg: indicator ? getComputedStyle(indicator).backgroundColor : "",
			};
		});
		check(
			"浅色主题下浮层与指示线样式正常",
			light.floatVisible &&
				light.indicatorVisible &&
				light.floatBg !== "rgba(0, 0, 0, 0)" &&
				light.indicatorBg !== "rgba(0, 0, 0, 0)",
			JSON.stringify(light),
		);
		await page.mouse.move(5, 5, { steps: 4 });
		await page.mouse.up();
		await sleep(150);
		check("浅色主题取消拖动后保持原顺序", JSON.stringify(await order()) === JSON.stringify(["D", "C", "B", "A"]));
		await page.evaluate(() => localStorage.removeItem("ccui:theme"));
	}

	// ---- 8) 拖动当前活动项目不切换会话；保存失败恢复原顺序并提示 ----
	{
		await sleep(150);
		const activeBefore = await page.evaluate(() => ({
			project: document.querySelector(".project-item.active .project-name")?.textContent ?? null,
			session: document.querySelector(".lp-tree-session-row .session-item.active .session-title")?.textContent ?? null,
		}));
		const aRect = await rowRect("A");
		const dRect = await rowRect("D");
		await page.mouse.move(aRect.cx, aRect.cy);
		await page.mouse.down();
		await page.mouse.move(dRect.cx, dRect.cy - 4, { steps: 8 });
		await sleep(120);
		await page.mouse.up();
		await waitOrder(["A", "D", "C", "B"]);
		const activeAfter = await page.evaluate(() => ({
			project: document.querySelector(".project-item.active .project-name")?.textContent ?? null,
			session: document.querySelector(".lp-tree-session-row .session-item.active .session-title")?.textContent ?? null,
		}));
		check(
			"拖动当前活动项目只改项目排序，不切换当前项目/会话",
			activeBefore.project === "A" && activeAfter.project === "A" && activeAfter.session === activeBefore.session,
			JSON.stringify({ activeBefore, activeAfter }),
		);
		check("拖动当前活动项目仍自动保存新顺序", await waitSavedOrder(["A", "D", "C", "B"]), savedOrderNames().join(","));

		// 保存失败：把 client-state.json 换成同名目录，令原子 rename 落盘失败
		await sleep(150);
		renameSync(stateFile, stateFile + ".bak");
		mkdirSync(stateFile);
		try {
			const cRect = await rowRect("C");
			const topRect = await rowRect("A");
			await page.mouse.move(cRect.cx, cRect.cy);
			await page.mouse.down();
			await page.mouse.move(topRect.cx, topRect.cy - 4, { steps: 8 });
			await sleep(120);
			await page.mouse.up();
			await waitOrder(["A", "D", "C", "B"]);
			await sleep(120);
			const noticeText = await page.evaluate(() =>
				Array.from(document.querySelectorAll(".notice-text"))
					.map((el) => el.textContent ?? "")
					.join(" | "),
			);
			check("保存失败恢复原顺序并提示用户", noticeText.includes("项目排序保存失败"), noticeText);
		} finally {
			rmSync(stateFile, { recursive: true, force: true });
			renameSync(stateFile + ".bak", stateFile);
		}
	}

	check("页面无运行时 JS 错误", pageErrors.length === 0, pageErrors.join(" | "));
	await browser.close();
}

try {
	await main();
} catch (err) {
	console.error(`✗ ${err.stack || err.message}`);
	failures++;
} finally {
	try {
		server.kill();
	} catch {
		/* gone */
	}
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
console.log("\n✅ project reorder browser test passed");
