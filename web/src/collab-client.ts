/**
 * Client-side request/ack plumbing for collaboration commands.
 *
 * One pending entry per requestId; collab_ack resolves it. Used by the left
 * panel dialogs/menu actions so failures surface instead of silently hanging.
 */
import type { ClientMessage, CollabCommand, ServerMessage } from "./types";

export type CollabAckMsg = Extract<ServerMessage, { type: "collab_ack" }>;

interface PendingEntry {
	resolve: (msg: CollabAckMsg) => void;
	timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingEntry>();
let seq = 0;

export function handleCollabAck(msg: CollabAckMsg): void {
	const entry = pending.get(msg.requestId);
	if (!entry) return;
	pending.delete(msg.requestId);
	clearTimeout(entry.timer);
	entry.resolve(msg);
}

export function clearCollabPending(): void {
	for (const requestId of pending.keys()) {
		handleCollabAck({
			type: "collab_ack",
			requestId,
			ok: false,
			errorCode: "STORAGE_ERROR",
			error: "连接中断，请核对任务状态 / Disconnected. Check task status before retrying.",
		});
	}
}

export function requestCollab(
	send: (msg: ClientMessage) => boolean | void,
	command: CollabCommand,
	timeoutMs = 20_000,
): Promise<CollabAckMsg> {
	const requestId = `ui-${++seq}-${Date.now()}`;
	return new Promise<CollabAckMsg>((resolve) => {
		const timer = setTimeout(() => {
			pending.delete(requestId);
			resolve({
				type: "collab_ack",
				requestId,
				ok: false,
				errorCode: "STORAGE_ERROR",
				error: "请求超时 / request timed out",
			});
		}, timeoutMs);
		pending.set(requestId, { resolve, timer });
		let sent = false;
		try {
			sent = send({ type: "collab_command", requestId, command }) !== false;
		} catch {
			// A closing socket can throw between the readyState check and send.
		}
		if (!sent) {
			handleCollabAck({
				type: "collab_ack",
				requestId,
				ok: false,
				errorCode: "STORAGE_ERROR",
				error: "连接不可用或会话切换中 / Disconnected or switching sessions",
			});
		}
	});
}

/** Canonical project identity matching the server's normalizeProjectCwd:
 *  Windows-style paths lowercase with forward slashes; POSIX paths keep case. */
export function normalizeCollabCwd(cwd: string): string {
	let s = String(cwd ?? "").trim();
	if (!s) return "";
	const winLike = /^[A-Za-z]:[\\/]/.test(s);
	if (winLike) {
		s = s.replace(/\\/g, "/").replace(/\/+$/, "");
		if (/^[A-Za-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
		return s.toLowerCase();
	}
	s = s.replace(/\/+$/, "");
	return s || "/";
}
