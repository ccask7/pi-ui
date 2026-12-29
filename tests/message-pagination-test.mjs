// Run with node tests/message-pagination-test.mjs. Bundle the real component in memory.
// Synthetic conversations, isolated Chrome context, no running server or model required.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const source = `import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { LanguageProvider } from "./web/src/i18n";
import { MessageList } from "./web/src/components/MessageList";
import { applyMessageDelta } from "./web/src/message-delta";
import { openExportImage } from "./web/src/export-image-state";
import "./web/src/styles.css";

const root = createRoot(document.getElementById("root"));
const props = {liveOutputs:new Map(), toolStatuses:new Map()};
const msg = (id, role, text) => ({id, role, timestamp:12345, content:[{type:"text",text}]});
let state, key=0;
const paint = () => flushSync(() => root.render(
  <LanguageProvider><MessageList key={key} state={state} {...props}/></LanguageProvider>
));
window.seed = (n, attachments = 0) => {
  const messages = [];
  for (let i=0;i<n;i++) {
    messages.push(msg("u"+i,"user","question-"+i+"-end"));
    if (i === n-1) {
      for (let j=0;j<attachments;j++) {
        messages.push({...msg("f"+j,"custom","content"),customType:"file",details:{name:"file-"+j+".txt"}});
      }
    }
    messages.push(msg("a"+i,"assistant","answer-"+i+"-end"));
  }
  state = {conversationId:String(++key),messages, queue:{steering:[],followUp:[]},isStreaming:false,streamingMessage:null};
  paint();
};
window.stream = text => {
  state = {...state,isStreaming:true,streamingMessage:msg("stream-54321","assistant",text)};
  state.streamingMessage.timestamp = 54321;
  paint();
};
window.firstDelta = text => {
  state = applyMessageDelta({...state,stats:{tokens:{}}}, {
    type:"message_delta", conversationId:state.conversationId, seq:1, messageId:"stream-54321", usage:null,
    assistantMessageEvent:{type:"text_delta",contentIndex:0,delta:text}
  });
  paint();
};
window.finish = () => {
  const messages = [...state.messages,{...state.streamingMessage,id:"final"}];
  // The checkpoint may contain both the final reply and its transient copy.
  state = {...state,messages,isStreaming:false};
  paint();
};
window.settle = () => {
  state = {...state,streamingMessage:null};
  paint();
};
let retryLive;
window.startRetry = () => {
  retryLive = msg("stream-54321","assistant","partial ".repeat(3000));
  retryLive.timestamp = 54321;
  state = {
    conversationId:String(++key),
    messages:[msg("u-retry","user","short question")],
    queue:{steering:[],followUp:[]},
    isStreaming:true,
    streamingMessage:retryLive,
    retry:null,
  };
  paint();
};
window.waitRetry = () => {
  state = {...state,streamingMessage:null,retry:{attempt:1,maxAttempts:3,delayMs:2000,errorMessage:"API request timed out"}};
  paint();
};
window.failRetry = () => {
  const final = {...retryLive,id:"a-54321-1",stopReason:"error",errorMessage:"API request timed out"};
  state = {...state,messages:[...state.messages,final],streamingMessage:null,isStreaming:false,retry:null};
  paint();
};
window.openExportImage = openExportImage;
window.seedActivityReplay = () => {
  const u1 = {...msg("u-a","user","question A"),timestamp:1000};
  const a = {...msg("a-a","assistant","answer A"),timestamp:2000,stopReason:"stop",
    content:[{type:"thinking",thinking:"done"},{type:"toolCall",id:"tool-a",name:"read",argumentsText:"{}"},{type:"text",text:"answer A"}]};
  const result = {...msg("result-a","toolResult","ok"),timestamp:4000,toolCallId:"tool-a"};
  state = {conversationId:String(++key),messages:[u1,a,result],queue:{steering:[],followUp:[]},isStreaming:false,streamingMessage:null,stats:{tokens:{}}};
  paint();
};
window.appendSecondQuestion = () => {
  state = {...state,isStreaming:true,messages:[...state.messages,{...msg("u-b","user","question B"),timestamp:5000}]};
  paint();
};
window.emptySecondFrame = () => {
  state = {...state,streamingMessage:{id:"stream-6000",role:"assistant",timestamp:6000,content:[]}};
  paint();
};
window.secondDelta = () => {
  state = applyMessageDelta(state, {type:"message_delta",conversationId:state.conversationId,
    seq:1,messageId:"stream-6000",usage:null,assistantMessageEvent:{type:"text_delta",contentIndex:0,delta:"answer B"}});
  paint();
};`;
const { outputFiles } = await build({
	stdin: { contents: source, resolveDir: root, loader: "tsx" },
	bundle: true,
	jsx: "automatic",
	format: "esm",
	write: false,
	outdir: "out",
	define: { "process.env.NODE_ENV": '"production"' },
	loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty" },
});
const browser = await chromium.launch({ executablePath: CHROME_PATH });
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
	page.setDefaultTimeout(8000);
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message));
	await page.route("**/*", (route) =>
		route.fulfill(
			route.request().isNavigationRequest()
				? {
						contentType: "text/html",
						body: '<!doctype html><div id="root" style="display:flex;flex-direction:column;height:100vh"></div>',
					}
				: { json: { packs: [] } },
		),
	);
	await page.goto("http://127.0.0.1:8959/");
	await page.addStyleTag({ content: outputFiles.find((f) => f.path.endsWith(".css")).text });
	await page.addScriptTag({ type: "module", content: outputFiles.find((f) => f.path.endsWith(".js")).text });
	await page.waitForFunction(() => typeof window.seed === "function");
	const bottom = () =>
		page.waitForFunction(() => {
			const el = document.querySelector(".messages");
			return el.scrollTop > 400 && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
		});
	const users = page.locator(".messages .msg-user");
	await page.evaluate(() => window.seed(42));
	// 同步首屏必须已用实际内容高度填满可视内容区（不能等异步缓冲）。
	const syncFill = await page.evaluate(() => {
		const root = document.querySelector(".messages");
		const content = document.querySelector(".messages-content");
		const style = getComputedStyle(root);
		const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
		const visible = root.clientHeight - padding;
		const height = content.getBoundingClientRect().height;
		return { height, visible, filled: height >= visible - 1 };
	});
	assert.ok(
		syncFill.filled,
		`sync first screen not filled: content=${syncFill.height.toFixed(1)} visible=${syncFill.visible.toFixed(1)}`,
	);
	await bottom();
	const initialUsers = await users.count();
	assert.ok(initialUsers > 1 && initialUsers < 42, `dynamic first window should be partial, got ${initialUsers}`);
	assert.notEqual(await users.first().getAttribute("data-msg-id"), "u0");
	assert.equal(await page.locator(".qn-bar").count(), 42);
	const filled = await page.evaluate(() => {
		const el = document.querySelector(".messages");
		return el.scrollHeight >= el.clientHeight * 1.5;
	});
	assert.ok(filled, "dynamic first window should fill viewport plus buffer");

	// Record an anchor message immediately before the scroll event and after two-frame alignment.
	const probe = await page.evaluate(() => {
		const el = document.querySelector(".messages");
		el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
		el.scrollTop = 120;
		const rootTop = el.getBoundingClientRect().top;
		const nodes = [...el.querySelectorAll("[data-lazy-id]")];
		const anchor = nodes.find((n) => n.getBoundingClientRect().bottom > rootTop) ?? nodes[0];
		return {
			id: anchor.dataset.lazyId,
			offset: anchor.getBoundingClientRect().top - rootTop,
			count: document.querySelectorAll(".messages .msg-user").length,
		};
	});
	await page.waitForFunction(
		(prev) =>
			document.querySelectorAll(".messages .msg-user").length > prev && !document.querySelector(".anchor-paging"),
		probe.count,
	);
	const after = await page.evaluate((id) => {
		const el = document.querySelector(".messages");
		return el.querySelector(`[data-msg-id="${id}"]`).getBoundingClientRect().top - el.getBoundingClientRect().top;
	}, probe.id);
	assert.ok(Math.abs(probe.offset - after) <= 1, "Visible message moved by " + (after - probe.offset) + " px");
	assert.equal(await page.locator(".msg-lazy-ph,.msg-collapsed").count(), 0);
	const live = page.locator(".messages [data-msg-id='stream-54321']");
	await page.evaluate(() => window.firstDelta("new"));
	assert.equal(await live.count(), 1);
	assert.equal(await live.getAttribute("data-role"), "assistant");
	assert.equal(await live.locator(".stream-cursor").count(), 1);
	await page.evaluate(() => window.stream("new reply"));
	await page.waitForFunction(() =>
		document.querySelector('[data-msg-id="stream-54321"]')?.textContent.includes("new reply"),
	);
	assert.equal(await live.count(), 1);
	assert.equal(await page.locator(".messages .stream-cursor").count(), 1);
	await page.evaluate(() => window.finish());
	assert.equal(await live.count(), 0);
	assert.equal(await page.locator(".messages [data-msg-id='final']").count(), 1);
	await page.evaluate(() => window.settle());
	assert.equal(await page.locator(".messages .stream-cursor").count(), 0);
	assert.equal(await page.getByText("new reply", { exact: true }).count(), 1);
	await page.waitForFunction(() => document.querySelector(".scroll-bottom"));
	await page.locator(".scroll-bottom").click();
	await bottom();

	await page.keyboard.press("Control+f");
	await page.locator(".search-input").fill("answer-12-end");
	await page.waitForFunction(() => CSS.highlights.get("msg-search-active")?.size === 1);
	assert.equal(
		await page.evaluate(() => Array.from(CSS.highlights.get("msg-search-active"))[0].toString()),
		"answer-12-end",
	);
	await page.keyboard.press("Escape");
	await page
		.locator(".qn-bar")
		.first()
		.evaluate((el) => el.click());
	await page.locator('.messages [data-msg-id="u0"].msg-flash').waitFor();
	await page.waitForFunction(() => document.querySelector(".qn-bar.active")?.textContent.includes("question-0-end"));
	assert.equal(await users.count(), 42);
	await page.setViewportSize({ width: 1280, height: 1100 });
	await page.locator(".qn-list").waitFor({ state: "detached" });
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.locator(".qn-list").waitFor({ state: "attached" });
	await page
		.locator(".qn-list-item")
		.nth(25)
		.evaluate((el) => el.click());
	await page.locator('.messages [data-msg-id="u25"].msg-flash').waitFor();
	await page.waitForFunction(() =>
		document.querySelector(".qn-list-item.active")?.textContent.includes("question-25-end"),
	);

	await page.evaluate(() => window.seed(42));
	await bottom();
	await page.evaluate(() => {
		window.openExportImage("a40");
		window.openExportImage("u4");
	});
	await page.waitForFunction(() => document.querySelector(".saveimg-card-md")?.textContent.includes("question-4-end"));
	const preview = await page.locator(".saveimg-card-md").textContent();
	assert.ok(preview.indexOf("answer-40-end") > preview.indexOf("question-4-end"));
	await page.keyboard.press("Escape");
	await page.locator(".saveimg-dock").waitFor({ state: "detached" });
	await page.evaluate(() => window.seed(12, 85));
	await bottom();
	assert.equal(await users.count(), 1);
	assert.equal(await page.locator(".messages .msg-custom").count(), 85);
	assert.match(await page.locator('[data-msg-id="f0"]').textContent(), /file-0\.txt/);
	assert.match(await page.locator('[data-msg-id="f84"]').textContent(), /file-84\.txt/);

	// Auto-retry hides the transient failed message on the server. Keep the last
	// visible stream mounted during the backoff so removing that intermediate
	// state cannot collapse a long reply to scrollTop=0 before the final error.
	await page.evaluate(() => window.startRetry());
	await bottom();
	const retryBefore = await page.evaluate(() => document.querySelector(".messages").scrollTop);
	await page.evaluate(() => window.waitRetry());
	await page.locator(".retry-notice").waitFor();
	await page.waitForTimeout(250);
	const retryDuring = await page.evaluate(() => ({
		top: document.querySelector(".messages").scrollTop,
		gap: (() => {
			const el = document.querySelector(".messages");
			return el.scrollHeight - el.scrollTop - el.clientHeight;
		})(),
		streams: document.querySelectorAll(".messages [data-msg-id='stream-54321']").length,
		errors: document.querySelectorAll(".msg-error").length,
	}));
	assert.ok(
		retryDuring.top >= retryBefore && retryDuring.gap < 2,
		`retry must not jump to top: ${JSON.stringify({ retryBefore, retryDuring })}`,
	);
	assert.equal(retryDuring.streams, 1);
	assert.equal(retryDuring.errors, 0);
	await page.evaluate(() => window.failRetry());
	await page.locator(".msg-error").waitFor();
	await bottom();
	assert.equal(await page.locator(".messages [data-msg-id='stream-54321']").count(), 0);
	assert.equal(await page.locator(".messages [data-msg-id='a-54321-1']").count(), 1);
	// Replay both possible wire orders in real Chrome. The early-delta order
	// is also recorded by switch-session-background-test.mjs using a mock model.
	const prior = page.locator('[data-msg-id="a-a"]');
	const priorGroup = prior.locator(".activity-group");
	const checkPrior = async (label, title) => {
		assert.equal(await prior.count(), 1, label);
		assert.equal(await prior.locator(".activity-group.live").count(), 0, label);
		assert.equal(await priorGroup.locator(".activity-title").textContent(), title, label);
		assert.equal(await prior.locator(".activity-group.open").count(), 1, label);
		assert.ok(!(await prior.getAttribute("class")).includes("msg-stage"), label);
	};
	await page.evaluate(() => window.seedActivityReplay());
	await priorGroup.locator(".activity-head").click();
	const title = await priorGroup.locator(".activity-title").textContent();
	await page.evaluate(() => window.appendSecondQuestion());
	await checkPrior("formal-user-before-delta", title);
	assert.equal(await page.locator(".streaming-wait").count(), 1);
	await page.evaluate(() => window.emptySecondFrame());
	await checkPrior("empty-first-frame", title);
	assert.equal(await page.locator(".streaming-wait").count(), 0);
	assert.equal(await page.locator(".thinking-wait").count(), 1);
	await page.evaluate(() => window.secondDelta());
	assert.equal(await page.locator(".thinking-wait").count(), 0);
	assert.equal(await page.locator('[data-msg-id="stream-6000"]').count(), 1);
	await page.evaluate(() => window.finish());
	assert.equal(await page.locator('[data-msg-id="stream-6000"]').count(), 0);
	assert.equal(await page.locator('[data-msg-id="final"]').count(), 1);
	await checkPrior("formal handoff", title);

	await page.evaluate(() => window.seedActivityReplay());
	await priorGroup.locator(".activity-head").click();
	const earlyTitle = await priorGroup.locator(".activity-title").textContent();
	await page.evaluate(() => window.secondDelta());
	await checkPrior("delta-before-formal-user", earlyTitle);
	assert.equal(await page.locator(".qn-bar").count(), 1);
	assert.equal(await page.locator('[data-msg-id="stream-6000"]').count(), 1);
	await page.evaluate(() => window.appendSecondQuestion());
	await checkPrior("formal-user-takes-over", earlyTitle);
	assert.equal(await page.locator(".qn-bar").count(), 2);
	assert.equal(await page.locator('[data-msg-id="stream-6000"]').count(), 1);
	await page.evaluate(() => window.finish());
	assert.equal(await page.locator('[data-msg-id="stream-6000"]').count(), 0);
	assert.equal(await page.locator('[data-msg-id="final"]').count(), 1);
	await checkPrior("early-delta handoff", earlyTitle);
	assert.deepEqual(errors, []);
	console.log(
		"PASS: initial page, anchor, streaming, auto-retry scroll stability, back to bottom, search, question jump, export preview, oversized turn with attachments, both user/delta arrival orders",
	);
} finally {
	await browser.close();
}
