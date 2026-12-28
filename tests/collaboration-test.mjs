// Session collaboration — server protocol smoke test (no model calls).
//
// Verifies: bundled plugin seeding (session-collab), plugin activation and
// native default with host-gated @ tools, collab_snapshot push on
// attach, typed collab_command → collab_ack round-trip, relation validation via
// the real WebSocket path, and persistence across a server restart.
//
// Usage: node tests/collaboration-test.mjs
import WebSocket from "ws";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { freePort, portUp } from "./lib/port-utils.mjs";

const PORT = Number(process.argv[2] || 8982);
const DATA_DIR = mkdtempSync(join(tmpdir(), "pi-web-collab-test-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (await portUp(PORT)) {
	console.error(`port ${PORT} busy — abort`);
	process.exit(2);
}

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
	if (cond) {
		pass++;
		console.log(`  ✓ ${name}`);
	} else {
		fail++;
		console.log(`  ✗ ${name} ${extra}`);
	}
}

function startServer() {
	const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
		env: {
			...process.env,
			PI_WEB_PORT: String(PORT),
			PI_WEB_DATA_DIR: DATA_DIR,
			PI_WEB_CWD: process.cwd(),
			PI_CODING_AGENT_DIR: join(DATA_DIR, "agent"),
		},
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stdout.on("data", (d) => process.stdout.write(`[srv] ${d}`));
	child.stderr.on("data", (d) => process.stdout.write(`[srv-err] ${d}`));
	return child;
}

async function stopServer(child) {
	if (!child || child.killed) return;
	try {
		process.kill(child.pid, "SIGTERM");
	} catch {
		// already gone
	}
	for (let i = 0; i < 40 && (await portUp(PORT)); i++) await sleep(100);
	if (await portUp(PORT)) freePort(PORT);
}

class Client {
	constructor(ws) {
		this.ws = ws;
		this.received = [];
		ws.on("message", (d) => this.received.push(JSON.parse(d.toString())));
	}
	send(m) {
		this.ws.send(JSON.stringify(m));
	}
	async waitFor(type, timeout = 8000, pred) {
		const start = Date.now();
		const types = Array.isArray(type) ? type : [type];
		while (Date.now() - start < timeout) {
			for (let i = 0; i < this.received.length; i++) {
				const m = this.received[i];
				if (!types.includes(m.type)) continue;
				if (pred && !pred(m)) continue;
				this.received.splice(i, 1);
				return m;
			}
			await sleep(40);
		}
		throw new Error(`timeout waiting for ${type}`);
	}
}

async function connect(clientId) {
	for (let i = 0; i < 80; i++) {
		try {
			const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
			await new Promise((res, rej) => {
				ws.on("open", res);
				ws.on("error", rej);
			});
			const c = new Client(ws);
			c.send({ type: "hello", clientId });
			await c.waitFor("ready");
			return c;
		} catch {
			await sleep(250);
		}
	}
	throw new Error("server not ready");
}

let server;
try {
	server = startServer();
	const c = await connect("collab-test-client");
	await c.waitFor(["snapshot", "snapshot_delta"]);
	check(
		"bundled session-collab plugin seeded into dataDir",
		existsSync(join(DATA_DIR, "plugins", "session-collab", "manifest.json")),
	);
	const pluginsMsg = await c.waitFor("plugins", 10000);
	const collabPlugin = pluginsMsg.plugins.find((p) => p.id === "session-collab");
	check(
		"session-collab plugin listed and active",
		!!collabPlugin && collabPlugin.active === true,
		JSON.stringify(collabPlugin),
	);
	check(
		"native mode has host definitions for explicit @ mentions",
		collabPlugin?.settingsValues?.dispatchMode === "native" && collabPlugin.agentTools?.length === 8,
	);

	// Saving plugin settings must keep the same plugin-list shape (active stays true).
	c.send({ type: "plugin_settings", pluginId: "session-collab", values: { enableDispatch: true } });
	const pluginsAfterSave = await c.waitFor("plugins", 8000, (m) =>
		m.plugins.some((p) => p.id === "session-collab" && p.settingsValues?.dispatchMode === "collaboration"),
	);
	const afterPlugin = pluginsAfterSave.plugins.find((p) => p.id === "session-collab");
	check("plugin list after settings save keeps active=true", afterPlugin?.active === true, JSON.stringify(afterPlugin));
	check("enabling AI dispatch registers collab tools", (afterPlugin?.agentTools?.length ?? 0) === 8);

	const snap = await c.waitFor("collab_snapshot", 8000);
	check(
		"collab_snapshot pushed on attach",
		typeof snap.revision === "number" && Array.isArray(snap.links) && Array.isArray(snap.tasks),
	);

	// snapshot command round-trip
	c.send({
		type: "collab_command",
		requestId: "req-snap-1",
		command: { kind: "snapshot", projectCwd: snap.projectCwd },
	});
	const ackSnap = await c.waitFor("collab_ack", 5000, (m) => m.requestId === "req-snap-1");
	check("snapshot command acknowledged", ackSnap.ok === true);

	// attach unknown sessions → NOT_FOUND (validated by host, not UI)
	c.send({
		type: "collab_command",
		requestId: "req-attach-1",
		command: {
			kind: "attach",
			parentSessionId: "missing-parent",
			childSessionId: "missing-child",
			projectCwd: snap.projectCwd,
		},
	});
	const ackAttach = await c.waitFor("collab_ack", 5000, (m) => m.requestId === "req-attach-1");
	check(
		"attach of unknown sessions rejected with NOT_FOUND",
		ackAttach.ok === false && ackAttach.errorCode === "NOT_FOUND",
		JSON.stringify(ackAttach),
	);

	// self-attach rejected before session lookup is not possible without ids; still validated as conflict
	c.send({
		type: "collab_command",
		requestId: "req-attach-self",
		command: {
			kind: "attach",
			parentSessionId: "missing-parent",
			childSessionId: "missing-parent",
			projectCwd: snap.projectCwd,
		},
	});
	const ackSelf = await c.waitFor("collab_ack", 5000, (m) => m.requestId === "req-attach-self");
	check(
		"self-attach rejected (RELATION_CONFLICT)",
		ackSelf.ok === false && ackSelf.errorCode === "RELATION_CONFLICT",
		JSON.stringify(ackSelf),
	);

	// unauthorized project snapshot rejected
	c.send({
		type: "collab_command",
		requestId: "req-snap-bad",
		command: { kind: "snapshot", projectCwd: join(DATA_DIR, "not-a-known-project") },
	});
	const ackBad = await c.waitFor("collab_ack", 5000, (m) => m.requestId === "req-snap-bad");
	check(
		"snapshot for unknown project rejected",
		ackBad.ok === false && ackBad.errorCode === "FORBIDDEN",
		JSON.stringify(ackBad),
	);

	// Disabling the plugin via settings must actually deactivate it: active=false,
	// AI tools removed, and new collaboration requests rejected (DISABLED).
	c.send({ type: "set_settings", disabledPlugins: ["session-collab"] });
	const pluginsDisabled = await c.waitFor("plugins", 10000, (m) =>
		m.plugins.some((p) => p.id === "session-collab" && p.active === false),
	);
	const offPlugin = pluginsDisabled.plugins.find((p) => p.id === "session-collab");
	check(
		"disabled plugin listed as active=false without collab tools",
		offPlugin?.active === false && !(offPlugin?.agentTools?.length > 0),
		JSON.stringify(offPlugin),
	);
	c.send({
		type: "collab_command",
		requestId: "req-attach-disabled",
		command: {
			kind: "attach",
			parentSessionId: "missing-parent",
			childSessionId: "missing-child",
			projectCwd: snap.projectCwd,
		},
	});
	const ackDisabled = await c.waitFor("collab_ack", 5000, (m) => m.requestId === "req-attach-disabled");
	check(
		"disabled plugin rejects new attach with DISABLED",
		ackDisabled.ok === false && ackDisabled.errorCode === "DISABLED",
		JSON.stringify(ackDisabled),
	);
	// Re-enable for the restart persistence check.
	c.send({ type: "set_settings", disabledPlugins: [] });
	await c.waitFor("plugins", 10000, (m) => m.plugins.some((p) => p.id === "session-collab" && p.active === true));

	// Persisted state survives a real server restart (empty revision preserved).
	const before = snap.revision;
	c.ws.close();
	await stopServer(server);
	server = startServer();
	const c2 = await connect("collab-test-client");
	await c2.waitFor(["snapshot", "snapshot_delta"]);
	const snap2 = await c2.waitFor("collab_snapshot", 10000);
	check(
		"collab_snapshot returned after restart with same revision",
		snap2.revision === before && snap2.projectCwd === snap.projectCwd,
		`${before} vs ${snap2.revision}`,
	);
	c2.ws.close();
} catch (err) {
	fail++;
	console.error("FAILED:", err);
} finally {
	await stopServer(server);
	try {
		rmSync(DATA_DIR, { recursive: true, force: true });
	} catch {
		// ignore
	}
	console.log(`\n${pass} passed, ${fail} failed`);
	process.exitCode = fail ? 1 : 0;
}
