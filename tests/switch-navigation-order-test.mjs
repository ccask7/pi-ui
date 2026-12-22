// Rapid A -> B -> C navigation ordering + stale snapshot ack regression (protocol level).
// Run: npm run build && node tests/switch-navigation-order-test.mjs [port]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const PORT = Number(process.argv[2] || 8971);
const base = mkdtempSync(join(tmpdir(), "pi-switch-nav-"));
const work = join(base, "work");
const data = join(base, "data");
const agent = join(base, "agent");
const sessions = join(agent, "sessions");
for (const d of [work, data, sessions]) mkdirSync(d, { recursive: true });

function seed(id, turns) {
	const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-08-04T00:00:00.000Z", cwd: work })];
	let parent = null;
	let seq = 0;
	for (let t = 0; t < turns; t++) {
		seq++;
		const u = `m${seq}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: u,
				parentId: parent,
				timestamp: "2026-08-04T00:00:01.000Z",
				message: {
					role: "user",
					content: [{ type: "text", text: `NAV-${id}-q${t}` }],
					timestamp: 1722700800000 + t * 2,
				},
			}),
		);
		parent = u;
		seq++;
		const a = `m${seq}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: a,
				parentId: parent,
				timestamp: "2026-08-04T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: `answer-${t} ` + "x".repeat(120) }],
					api: "openai-completions",
					provider: "perf",
					model: "mock",
					stopReason: "stop",
					timestamp: 1722700801000 + t * 2,
				},
			}),
		);
		parent = a;
	}
	const file = join(sessions, `2026-08-04T00-00-00-000Z_${id}.jsonl`);
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return file;
}

const A = seed("nav-a", 120);
const B = seed("nav-b", 120);
const C = seed("nav-c", 120);

const server = spawn(process.execPath, ["dist/server/index.js"], {
	cwd: fileURLToPath(new URL("../", import.meta.url)),
	env: {
		...process.env,
		PI_WEB_PORT: String(PORT),
		PI_WEB_CWD: work,
		PI_WEB_DATA_DIR: data,
		PI_CODING_AGENT_DIR: agent,
		PI_CODING_AGENT_SESSION_DIR: sessions,
	},
	stdio: "ignore",
	windowsHide: true,
});

let ws;
try {
	const started = Date.now();
	while (Date.now() - started < 15000) {
		try {
			if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) break;
		} catch {}
		await sleep(100);
	}
	ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
	await new Promise((res, rej) => {
		ws.once("open", res);
		ws.once("error", rej);
	});
	const snapshots = [];
	const acks = new Map();
	let current = null;
	ws.on("message", (raw) => {
		const msg = JSON.parse(raw.toString());
		if (msg.type === "snapshot") {
			current = msg.state;
			snapshots.push(msg);
			if (msg.switchAck) acks.set(msg.switchAck.requestId, msg.switchAck);
		}
	});
	ws.send(JSON.stringify({ type: "hello", clientId: "nav-order-test", protocolVersion: 27 }));
	const waitFor = async (pred, ms = 15000) => {
		const start = Date.now();
		while (Date.now() - start < ms) {
			if (pred()) return;
			await sleep(30);
		}
		throw new Error("timeout");
	};
	await waitFor(() => current !== null);

	// Fire A/B/C without waiting for each response (rapid clicks).
	ws.send(JSON.stringify({ type: "switch_session", path: A, requestId: 1 }));
	ws.send(JSON.stringify({ type: "switch_session", path: B, requestId: 2 }));
	ws.send(JSON.stringify({ type: "switch_session", path: C, requestId: 3 }));
	await waitFor(() => acks.get(3)?.ok === true);
	if (resolve(current.sessionFile) !== resolve(C)) {
		throw new Error(`expected final active C, got ${current.sessionFile}`);
	}
	const finalConv = current.conversationId;
	// Any late old request must not overwrite the final active conversation.
	await sleep(400);
	if (resolve(current.sessionFile) !== resolve(C) || current.conversationId !== finalConv) {
		throw new Error("stale navigation overwrote final active conversation");
	}
	// A stale ack snapshot must have been ordered before/never after final ack.
	const ackOrder = snapshots.filter((m) => m.switchAck).map((m) => m.switchAck.requestId);
	const lastAck = ackOrder.at(-1);
	if (lastAck !== 3) throw new Error(`last snapshot ack is ${lastAck}, expected 3`);

	// Failure path: invalid session path must clear pending with ok=false and keep C active.
	ws.send(JSON.stringify({ type: "switch_session", path: join(base, "outside.jsonl"), requestId: 4 }));
	await waitFor(() => acks.has(4));
	if (acks.get(4).ok !== false) throw new Error("invalid switch should ack ok=false");
	if (resolve(current.sessionFile) !== resolve(C)) throw new Error("failed switch changed active conversation");

	console.log("PASS: rapid A/B/C ordering, stale runtime rejection, final active conversation, failure ack");
} finally {
	try {
		ws?.close();
	} catch {}
	try {
		server.kill("SIGTERM");
	} catch {}
	await sleep(200);
	try {
		rmSync(base, { recursive: true, force: true });
	} catch {}
}
