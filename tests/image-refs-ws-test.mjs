/**
 * End-to-end WebSocket test for server-side image references:
 * legacy inline compatibility, capability negotiation, authorized on-demand
 * fetch, bounded chunking, cross-connection rejection, revocation on switch,
 * and disconnect cleanup. Runs against the built server in an isolated temp dir.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { portUp } from "./lib/port-utils.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const PORT = Number(process.env.IMAGE_REFS_TEST_PORT || 8978);
const base = mkdtempSync(join(tmpdir(), "piweb-image-refs-ws-"));
const WORK = join(base, "work");
const DATA = join(base, "data");
const AGENT = join(base, "agent");
const SESSIONS = join(AGENT, "sessions");
mkdirSync(WORK, { recursive: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(SESSIONS, { recursive: true });

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_B64 = PNG.slice(PNG.indexOf(",") + 1);
const LARGE = `data:image/jpeg;base64,${"A".repeat(1_600_000)}`;
const LARGE_B64 = LARGE.slice(LARGE.indexOf(",") + 1);

// Build a valid ~4.9 MiB PNG (1280x1280 RGB noise) with Node zlib so the
// mid-transfer switch test uses a real decodable image under the existing cap.
const crcTable = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();
function crc32(buf) {
	let c = 0xffffffff;
	for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(td), 0);
	return Buffer.concat([len, td, crc]);
}
function makeLargePng() {
	const w = 1280;
	const h = 1280;
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const stride = w * 3 + 1;
	const raw = Buffer.alloc(stride * h);
	let s = 0x12345678 >>> 0;
	for (let y = 0; y < h; y++) {
		const row = y * stride;
		raw[row] = 0;
		for (let i = 1; i < stride; i++) {
			s ^= s << 13;
			s ^= s >>> 17;
			s ^= s << 5;
			raw[row + i] = s & 255;
		}
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function seedSession(id, messageBlocks, ts = 1722700800000) {
	const file = join(SESSIONS, `2026-08-04T00-00-00-000Z_${id}.jsonl`);
	const lines = [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-08-04T00:00:00.000Z", cwd: WORK }),
		JSON.stringify({
			type: "message",
			id: `${id}-m1`,
			parentId: null,
			timestamp: new Date(ts).toISOString(),
			message: { role: "user", content: messageBlocks, timestamp: ts },
		}),
	];
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return file;
}

const sessionA = seedSession(
	"image-a",
	[
		{ type: "text", text: "with images" },
		{ type: "image", data: PNG_B64, mimeType: "image/png" },
		{ type: "image", data: LARGE_B64, mimeType: "image/jpeg" },
	],
	1722700900000,
);
const sessionB = seedSession("image-b", [{ type: "text", text: "no images" }]);
const BIG_PNG = makeLargePng();
const BIG_DATA_URL = `data:image/png;base64,${BIG_PNG.toString("base64")}`;
const sessionBig = seedSession(
	"image-big",
	[
		{ type: "text", text: "big image" },
		{ type: "image", data: BIG_PNG.toString("base64"), mimeType: "image/png" },
	],
	1722700950000,
);

let attempts = 0;
function check(name, ok, extra = "") {
	attempts += 1;
	console.log(`${ok ? "✓" : "✗"} ${name}${extra ? ` — ${extra}` : ""}`);
	if (!ok) failures.push(name);
}
const failures = [];

let server = null;
function cleanup() {
	try {
		server?.kill();
	} catch {}
	server = null;
	try {
		rmSync(base, { recursive: true, force: true });
	} catch {}
}
process.on("exit", cleanup);
process.on("SIGINT", () => {
	cleanup();
	process.exit(130);
});

async function startServer() {
	if (await portUp(PORT)) throw new Error(`port ${PORT} in use`);
	server = spawn(process.execPath, ["dist/server/index.js"], {
		cwd: REPO,
		env: {
			...process.env,
			PI_WEB_PORT: String(PORT),
			PI_WEB_CWD: WORK,
			PI_WEB_DATA_DIR: DATA,
			PI_CODING_AGENT_DIR: AGENT,
			PI_CODING_AGENT_SESSION_DIR: SESSIONS,
			PI_WEB_ALLOW_ORIGINS: `http://localhost:${PORT},http://127.0.0.1:${PORT}`,
		},
		stdio: "ignore",
	});
	for (let i = 0; i < 80; i++) {
		if (await portUp(PORT)) return;
		await sleep(150);
	}
	throw new Error("server did not start");
}

async function connect(clientId, imageRefs, initialPath = sessionA) {
	const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
	const messages = [];
	ws.on("message", (data) => {
		try {
			messages.push(JSON.parse(data.toString()));
		} catch {}
	});
	await new Promise((resolve, reject) => {
		ws.once("open", resolve);
		ws.once("error", reject);
	});
	ws.send(
		JSON.stringify({
			type: "hello",
			clientId,
			protocolVersion: 30,
			...(imageRefs ? { imageRefs: true } : {}),
		}),
	);
	const waitFor = async (type, pred = () => true, timeoutMs = 20000) => {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			const hit = messages.find((m) => m.type === type && pred(m));
			if (hit) return hit;
			await sleep(25);
		}
		throw new Error(`timeout waiting for ${type} from ${clientId}`);
	};
	const ready = await waitFor("ready");
	ws.send(JSON.stringify({ type: "switch_session", path: initialPath, requestId: 1 }));
	const snapshot = await waitFor(
		"snapshot",
		(m) => m.switchAck?.requestId === 1 || m.state?.messages?.some((x) => x.content?.some((b) => b.type === "image")),
	);
	return { ws, messages, ready, snapshot, waitFor, send: (msg) => ws.send(JSON.stringify(msg)) };
}

try {
	await startServer();

	const legacy = await connect("legacy-client", false);
	check("legacy ready has no imageRefs marker", legacy.ready.imageRefs === undefined);
	const legacyImgs = legacy.snapshot.state.messages.flatMap((m) => m.content.filter((b) => b.type === "image"));
	check("legacy snapshot keeps inline dataUrl", legacyImgs.length === 2 && legacyImgs[0].dataUrl === PNG);
	check(
		"legacy snapshot has no imageRef",
		legacyImgs.every((b) => b.imageRef === undefined),
	);

	const refClient = await connect("ref-client", true);
	check("reference-capable ready confirms imageRefs", refClient.ready.imageRefs === true);
	const refImgs = refClient.snapshot.state.messages
		.flatMap((m) => m.content.filter((b) => b.type === "image"))
		.filter(Boolean);
	check("reference snapshot strips inline dataUrl", refImgs.length === 2 && refImgs.every((b) => !b.dataUrl));
	check(
		"reference blocks carry opaque imageRef",
		refImgs.every((b) => /^img_/.test(b.imageRef)),
	);
	check(
		"reference snapshot stays small",
		JSON.stringify(refClient.snapshot).length < 20_000,
		`${JSON.stringify(refClient.snapshot).length} bytes`,
	);
	check(
		"low-cost dimensions preserved on ref round",
		refImgs.some((b) => b.width === 1 && b.height === 1),
	);

	// Authorized fetch: small single frame.
	refClient.send({ type: "get_image", requestId: 1, imageRef: refImgs[0].imageRef, priority: "visible" });
	const smallRes = await refClient.waitFor("image_data", (m) => m.requestId === 1);
	check("authorized get_image returns original bytes", smallRes.dataUrl === PNG && smallRes.mimeType === "image/png");

	// A failed fork must not revoke the current conversation's image refs.
	refClient.send({ type: "fork_session", messageId: "does-not-exist", position: "before" });
	await refClient.waitFor("notice", (m) => m.level === "error" && /找不到|not found/i.test(m.text), 5000);
	refClient.send({ type: "get_image", requestId: 40, imageRef: refImgs[0].imageRef, priority: "visible" });
	const afterFailedFork = await refClient.waitFor("image_data", (m) => m.requestId === 40, 5000);
	check("failed fork keeps original image ref usable", afterFailedFork.dataUrl === PNG);

	// Large image is chunked within the per-frame bound and reassembles exactly.
	refClient.send({ type: "get_image", requestId: 2, imageRef: refImgs[1].imageRef, priority: "visible" });
	const firstChunk = await refClient.waitFor("image_data", (m) => m.requestId === 2);
	check(
		"large image uses bounded chunks",
		firstChunk.chunkCount > 1 && (firstChunk.data ?? "").length <= 400_000,
		`chunks=${firstChunk.chunkCount}`,
	);
	const start = Date.now();
	while (Date.now() - start < 5000) {
		const chunks = refClient.messages.filter((m) => m.type === "image_data" && m.requestId === 2);
		if (chunks.length >= firstChunk.chunkCount) break;
		await sleep(20);
	}
	const chunks = refClient.messages
		.filter((m) => m.type === "image_data" && m.requestId === 2)
		.sort((a, b) => a.chunkIndex - b.chunkIndex);
	check("chunked image reassembles byte-identically", chunks.map((c) => c.data ?? "").join("") === LARGE);

	// Cross-connection and forged references are rejected explicitly.
	legacy.send({ type: "get_image", requestId: 3, imageRef: refImgs[0].imageRef });
	const legacyErr = await legacy.waitFor("image_error", (m) => m.requestId === 3);
	check("legacy connection cannot use get_image", legacyErr.code === "unsupported" && legacyErr.ok === false);
	const otherRef = await connect("ref-client-other", true);
	otherRef.send({ type: "get_image", requestId: 20, imageRef: refImgs[0].imageRef });
	const otherErr = await otherRef.waitFor("image_error", (m) => m.requestId === 20);
	check("other authorized connection cannot read this connection's ref", otherErr.code === "expired");
	otherRef.ws.close();
	refClient.send({ type: "get_image", requestId: 4, imageRef: "img_forged_guess" });
	const forgedErr = await refClient.waitFor("image_error", (m) => m.requestId === 4);
	check("forged ref returns explicit error", forgedErr.code === "expired" && forgedErr.ok === false);

	// Disconnect revokes old refs; reconnect gets a fresh connection scope.
	const oldRef = refImgs[0].imageRef;
	refClient.ws.close();
	await sleep(100);
	const refClient2 = await connect("ref-client-2", true);
	refClient2.send({ type: "get_image", requestId: 5, imageRef: oldRef });
	const reconnectErr = await refClient2.waitFor("image_error", (m) => m.requestId === 5);
	check("ref from prior connection is rejected after reconnect", reconnectErr.code === "expired");

	const refImgs2 = refClient2.snapshot.state.messages
		.flatMap((m) => m.content.filter((b) => b.type === "image"))
		.filter(Boolean);
	// Switch to the image-less session and verify old refs are revoked.
	refClient2.send({ type: "switch_session", path: sessionB, requestId: 10 });
	const switched = await refClient2.waitFor("snapshot", (m) => m.switchAck?.requestId === 10);
	check("switch session ack ok", switched.switchAck?.ok === true);
	refClient2.send({ type: "get_image", requestId: 6, imageRef: refImgs2[0].imageRef });
	const switchedErr = await refClient2.waitFor("image_error", (m) => m.requestId === 6);
	check("old ref is revoked after conversation switch", switchedErr.code === "expired");

	// Switching back mints fresh refs (different token, same original bytes).
	refClient2.send({ type: "switch_session", path: sessionA, requestId: 11 });
	const back = await refClient2.waitFor("snapshot", (m) => m.switchAck?.requestId === 11);
	const backImgs = back.state.messages.flatMap((m) => m.content.filter((b) => b.type === "image"));
	check("ref token is not reused after switching away/back", backImgs[0]?.imageRef && backImgs[0].imageRef !== oldRef);
	refClient2.send({ type: "get_image", requestId: 7, imageRef: backImgs[0].imageRef });
	const backBytes = await refClient2.waitFor("image_data", (m) => m.requestId === 7);
	check("fresh ref still serves original bytes", backBytes.dataUrl === PNG);

	refClient2.ws.close();
	legacy.ws.close();

	// Mid-transfer switch with a real ~4.9 MiB PNG must still receive the matching
	// successful ack promptly (and failed navigation must ack ok=false).
	const big = await connect("big-ref-client", true, sessionBig);
	const bigImgs = big.snapshot.state.messages.flatMap((m) => m.content.filter((b) => b.type === "image"));
	check("big image is referenced", bigImgs.length === 1 && !!bigImgs[0].imageRef && !bigImgs[0].dataUrl);
	big.send({ type: "get_image", requestId: 500, imageRef: bigImgs[0].imageRef, priority: "visible" });
	const bigFirstChunk = await big.waitFor("image_data", (m) => m.requestId === 500, 20000);
	check("big image starts chunked transfer", bigFirstChunk.chunkCount > 1);
	const switchStart = Date.now();
	big.send({ type: "switch_session", path: sessionB, requestId: 501 });
	const switchedAck = await big.waitFor("snapshot", (m) => m.switchAck?.requestId === 501, 5000);
	const switchMs = Date.now() - switchStart;
	check(
		"mid-transfer switch receives matching ack promptly",
		switchedAck.switchAck?.ok === true && switchMs < 2000,
		`${switchMs}ms`,
	);

	// Failure navigation during a transfer also receives matching ok=false ack.
	big.send({ type: "switch_session", path: sessionBig, requestId: 502 });
	const backBig = await big.waitFor("snapshot", (m) => m.switchAck?.requestId === 502, 5000);
	const backBigImgs = backBig.state.messages.flatMap((m) => m.content.filter((b) => b.type === "image"));
	big.send({ type: "get_image", requestId: 503, imageRef: backBigImgs[0].imageRef, priority: "visible" });
	await big.waitFor("image_data", (m) => m.requestId === 503, 20000);
	const failStart = Date.now();
	big.send({ type: "switch_session", path: join(base, "missing-target.jsonl"), requestId: 504 });
	const failAck = await big.waitFor("snapshot", (m) => m.switchAck?.requestId === 504, 5000);
	check(
		"failed navigation during transfer receives matching failure ack",
		failAck.switchAck?.ok === false && Date.now() - failStart < 2000,
		`${Date.now() - failStart}ms`,
	);
	big.ws.close();
	await sleep(80);
} catch (err) {
	console.error(err);
	failures.push("exception");
}

cleanup();
if (failures.length > 0) {
	console.error("IMAGE REFS WS TEST FAILED:", failures);
	process.exit(1);
}
console.log("PASS: image references WebSocket end-to-end");
