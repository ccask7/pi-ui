/* Composer resize E2E: dragging the composer to its maximum (or restoring a
 * persisted 720px height) must never collapse the conversation area to 0.
 * Run: npm run build && node tests/composer-resize-test.mjs
 */
import { CHROME_PATH } from "./lib/chrome.mjs";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { setTimeout as sleep } from "node:timers/promises";

const REPO_ROOT = fileURLToPath(new globalThis.URL("../", import.meta.url));
const PORT = 30000 + Math.floor(Math.random() * 10000);
const base = mkdtempSync(join(tmpdir(), "piweb-composer-resize-"));
const workdir = join(base, "work");
const dataDir = join(base, "data");
const agentDir = join(base, "agent");
mkdirSync(workdir, { recursive: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(agentDir, { recursive: true });

let failures = 0;
const check = (name, ok, extra = "") => {
	console.log(`${ok ? "✓" : "✗"} ${name}${extra ? " — " + extra : ""}`);
	if (!ok) failures++;
};

const server = spawn("node", ["dist/server/index.js"], {
	cwd: REPO_ROOT,
	env: {
		...process.env,
		PI_WEB_PORT: String(PORT),
		PI_WEB_CWD: workdir,
		PI_WEB_DATA_DIR: dataDir,
		PI_CODING_AGENT_DIR: agentDir,
	},
	stdio: "ignore",
});
let browser;
try {
	for (let i = 0; i < 80; i++) {
		try {
			const res = await fetch(`http://localhost:${PORT}/api/health`);
			if (res.ok) break;
		} catch {
			/* retry */
		}
		await sleep(250);
	}
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
	const page = await context.newPage();
	await page.addInitScript(() => {
		localStorage.setItem("ccui:composer-height", "720");
	});
	const errors = [];
	page.on("pageerror", (err) => errors.push(String(err)));
	await page.goto(`http://localhost:${PORT}`);
	await page.waitForSelector(".composer-tools", { timeout: 20000 });
	await page.waitForSelector(".inputbar textarea", { timeout: 20000 });
	await sleep(800);

	const measure = () =>
		page.evaluate(() => {
			const content = document.querySelector(".conversation-content");
			const main =
				document.querySelector(".messages-wrap") ||
				document.querySelector(".new-task-empty") ||
				document.querySelector(".boot-wait");
			const box = document.querySelector(".inputbar");
			const ta = document.querySelector(".inputbar textarea");
			return {
				contentH: content ? content.getBoundingClientRect().height : 0,
				mainClass: main?.className ?? "",
				mainH: main ? main.getBoundingClientRect().height : 0,
				boxH: box ? box.getBoundingClientRect().height : 0,
				taH: ta ? ta.getBoundingClientRect().height : 0,
				taMax: ta ? ta.style.maxHeight : "",
				stored: localStorage.getItem("ccui:composer-height"),
			};
		});

	const restored = await measure();
	check(
		"restoring persisted 720px still leaves the conversation area visible",
		restored.mainH >= 140,
		JSON.stringify(restored),
	);

	const handle = page.locator(".composer-resize");
	const hb = await handle.boundingBox();
	check("composer resize handle is visible", !!hb && hb.height > 0);
	if (hb) {
		await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
		await page.mouse.down();
		await page.mouse.move(hb.x + hb.width / 2, -400, { steps: 12 });
		await page.mouse.up();
		await sleep(200);
		const dragged = await measure();
		check("dragging to maximum keeps the conversation area visible", dragged.mainH >= 140, JSON.stringify(dragged));
		check("textarea grows compared with default", dragged.taH > 200, `taH=${dragged.taH}`);
		check("stored resize value stays within the hard limit", Number(dragged.stored) <= 720);
	}

	await page.setViewportSize({ width: 1280, height: 500 });
	await sleep(300);
	const shrunk = await measure();
	check("shrinking the window re-clamps the composer", shrunk.mainH >= 120, JSON.stringify(shrunk));
	check("no page errors", errors.length === 0, errors.join(" | "));
} finally {
	if (browser) await browser.close().catch(() => {});
	server.kill();
}
console.log(failures === 0 ? "\nALL OK" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
