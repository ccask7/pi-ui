/**
 * Connection-bound image references for snapshots.
 *
 * Historical images used to ride every full snapshot as inline data URLs. This
 * registry projects UiImageBlock entries to opaque imageRef tokens for clients
 * that negotiated the capability in `hello`, keeps the original data URL only
 * on the server, and serves authorized blocks on demand over the same socket.
 *
 * Security / lifetime:
 *  - refs are high-entropy random tokens, bound to one WebSocket connection,
 *    one conversation and one actual image block object/version;
 *  - legacy connections and old clients keep receiving inline dataUrl;
 *  - snapshots/deltas never mutate SDK messages, plugin data or the cached
 *    UiMessage objects; only changed paths get shallow projected copies;
 *  - switching/editing/reconnecting/disconnecting revokes refs immediately
 *    and cancels pending transfers;
 *  - full snapshots prune refs for blocks that disappeared, while deltas keep
 *    unchanged refs for the conversation.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { ServerMessage, UiImageBlock, UiMessage, UiState } from "./protocol.js";

const MAX_CONCURRENT_TRANSFERS = 4;
const MAX_PENDING_REQUESTS = 16;
/** A single framed response above this size is split into bounded chunks. */
const SINGLE_FRAME_CHARS = 1_500_000;
const CHUNK_CHARS = 400_000;
/** Upper bound for one image's data URL (existing path-image cap is 5 MiB → ~7M chars). */
const MAX_IMAGE_CHARS = 8 * 1024 * 1024;
/** Sum of data URL lengths actively in flight on one connection. */
const MAX_INFLIGHT_CHARS = 8 * 1024 * 1024;
/** Flow control while sending image frames: wait for socket drain + low-water. */
const SEND_BUFFER_HIGH_WATER = 256 * 1024;
const SEND_RETRY_MS = 8;

export type ImagePriority = "visible" | "user";

interface ImageRefRecord {
	ref: string;
	key: string;
	connectionId: string;
	conversationId: string;
	version: number;
	dataUrl: string;
	mimeType?: string;
	width?: number;
	height?: number;
	source: "history" | "streaming";
}

interface QueueItem {
	requestId: number;
	ref: string;
	entry: ImageRefRecord;
	priority: ImagePriority;
}

interface ActiveTransfer {
	requestId: number;
	ref: string;
	key: string;
	generation: number;
	chars: number;
	timer: ReturnType<typeof setTimeout> | null;
	finished: boolean;
}

export interface ImageConnection {
	id: string;
	clientId: string;
	capable: boolean;
	closed: boolean;
	conversationId: string | null;
	refs: Map<string, ImageRefRecord>;
	byVersion: Map<string, string>;
	queue: QueueItem[];
	active: Map<number, ActiveTransfer>;
	inflightChars: number;
	generation: number;
	send: ((msg: ServerMessage, onSent?: (ok: boolean) => void) => void) | null;
	bufferedAmount: (() => number) | null;
	stats: {
		requested: number;
		served: number;
		failed: number;
		chunks: number;
		charsSent: number;
		revoked: number;
	};
}

let nextBlockVersion = 1;
const blockVersions = new WeakMap<object, number>();

function blockVersion(block: UiImageBlock): number {
	const key = block as unknown as object;
	let version = blockVersions.get(key);
	if (version === undefined) {
		version = nextBlockVersion++;
		blockVersions.set(key, version);
	}
	return version;
}

function makeRef(): string {
	return `img_${randomBytes(18).toString("base64url")}`;
}

function mimeFromDataUrl(dataUrl: string): string | undefined {
	const m = /^data:([^;,]+)[;,]/.exec(dataUrl);
	return m?.[1] || undefined;
}

/** Cheap image dimension probe from the first few KB (no full decode/hash). */
export function imageDimensionsFromDataUrl(dataUrl: string): { width?: number; height?: number } {
	if (!dataUrl.startsWith("data:image/")) return {};
	const comma = dataUrl.indexOf(",");
	if (comma < 0) return {};
	const prefix = dataUrl.slice(Math.max(0, comma - 80), comma);
	let buf: Buffer;
	try {
		if (prefix.includes(";base64")) {
			buf = Buffer.from(dataUrl.slice(comma + 1, comma + 1 + 32_768), "base64");
		} else {
			const raw = decodeURIComponent(dataUrl.slice(comma + 1, comma + 1 + 4096));
			buf = Buffer.from(raw, "binary");
		}
	} catch {
		return {};
	}
	if (buf.length >= 24 && buf[0] === 0x89 && buf.subarray(1, 4).toString("ascii") === "PNG") {
		return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	}
	if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
		let i = 2;
		while (i + 3 < buf.length) {
			if (buf[i] !== 0xff) {
				i += 1;
				continue;
			}
			let marker = buf[i + 1];
			while (marker === 0xff && i + 2 < buf.length) {
				i += 1;
				marker = buf[i + 1];
			}
			if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) break;
			if (i + 3 >= buf.length) break;
			const len = buf.readUInt16BE(i + 2);
			if (len < 2 || i + 2 + len > buf.length) break;
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf);
			if (isSof && i + 8 < buf.length) {
				return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
			}
			i += 2 + len;
		}
	}
	return {};
}

function isInlineDataImage(block: UiImageBlock): boolean {
	return typeof block.dataUrl === "string" && block.dataUrl.startsWith("data:");
}

export class ImageRefRegistry {
	createConnection(): ImageConnection {
		return {
			id: randomUUID(),
			clientId: "",
			capable: false,
			closed: false,
			conversationId: null,
			refs: new Map(),
			byVersion: new Map(),
			queue: [],
			active: new Map(),
			inflightChars: 0,
			generation: 0,
			send: null,
			bufferedAmount: null,
			stats: { requested: 0, served: 0, failed: 0, chunks: 0, charsSent: 0, revoked: 0 },
		};
	}

	/** Called on hello once the client capability is known. */
	configure(conn: ImageConnection, clientId: string, capable: boolean): void {
		conn.clientId = clientId;
		if (capable !== conn.capable) {
			this.revokeConnection(conn);
			conn.capable = capable;
		}
	}

	/** Revoke every ref and stop queued/active transfers for this connection. */
	revokeConnection(conn: ImageConnection): void {
		const pendingIds = new Set<number>();
		for (const item of conn.queue) pendingIds.add(item.requestId);
		for (const transfer of conn.active.values()) pendingIds.add(transfer.requestId);
		if (!conn.closed && conn.send) {
			for (const requestId of pendingIds) {
				const item =
					conn.queue.find((queued) => queued.requestId === requestId) ??
					(conn.active.has(requestId) ? { ref: conn.active.get(requestId)?.ref ?? "" } : undefined);
				if (item) {
					conn.stats.failed += 1;
					conn.send({
						type: "image_error",
						requestId,
						imageRef: item.ref,
						ok: false,
						code: "expired",
						error: "Image reference is invalid or expired.",
					});
				}
			}
		}
		conn.generation += 1;
		conn.refs.clear();
		conn.byVersion.clear();
		conn.queue.length = 0;
		for (const transfer of conn.active.values()) {
			if (transfer.timer) clearTimeout(transfer.timer);
			transfer.timer = null;
			transfer.finished = true;
		}
		conn.active.clear();
		conn.inflightChars = 0;
		conn.conversationId = null;
		conn.stats.revoked += 1;
	}

	closeConnection(conn: ImageConnection): void {
		if (conn.closed) return;
		conn.closed = true;
		this.revokeConnection(conn);
		conn.send = null;
	}

	private ensureConversation(conn: ImageConnection, conversationId: string): void {
		if (conn.conversationId === conversationId) return;
		if (conn.conversationId !== null) this.revokeConnection(conn);
		conn.conversationId = conversationId;
	}

	private refForBlock(
		conn: ImageConnection,
		conversationId: string,
		block: UiImageBlock,
		source: "history" | "streaming",
		usedKeys: Set<string>,
	): UiImageBlock {
		const version = blockVersion(block);
		const key = `${conversationId}\u0001${version}`;
		let ref = conn.byVersion.get(key);
		let record = ref ? conn.refs.get(ref) : undefined;
		if (!record) {
			ref = makeRef();
			const dims =
				block.width !== undefined && block.height !== undefined
					? { width: block.width, height: block.height }
					: imageDimensionsFromDataUrl(block.dataUrl as string);
			record = {
				ref,
				key,
				connectionId: conn.id,
				conversationId,
				version,
				dataUrl: block.dataUrl as string,
				mimeType: block.mimeType ?? mimeFromDataUrl(block.dataUrl as string),
				width: block.width ?? dims.width,
				height: block.height ?? dims.height,
				source,
			};
			conn.refs.set(ref, record);
			conn.byVersion.set(key, ref);
		} else if (source === "history" && record.source === "streaming") {
			record.source = "history";
		}
		usedKeys.add(key);
		const { dataUrl: _drop, ...rest } = block;
		const projected: UiImageBlock = { ...rest, type: "image", imageRef: record.ref };
		if (record.mimeType) projected.mimeType = record.mimeType;
		if (record.width !== undefined) projected.width = record.width;
		if (record.height !== undefined) projected.height = record.height;
		return projected;
	}

	private projectOneMessage(
		conn: ImageConnection,
		message: UiMessage,
		conversationId: string,
		source: "history" | "streaming",
		usedKeys: Set<string>,
	): UiMessage {
		let changed = false;
		const blocks = message.content;
		const out: typeof blocks = new Array(blocks.length);
		for (let i = 0; i < blocks.length; i++) {
			const block = blocks[i];
			if (!block || typeof block !== "object" || block.type !== "image") {
				out[i] = block;
				continue;
			}
			const image = block as UiImageBlock;
			if (!isInlineDataImage(image)) {
				out[i] = block;
				continue;
			}
			// Oversized legacy images cannot be served via the bounded image
			// reference channel; keep the existing inline compatibility path
			// (browser display/export keeps working; global limits unchanged).
			if ((image.dataUrl as string).length > MAX_IMAGE_CHARS) {
				out[i] = block;
				continue;
			}
			const projected = this.refForBlock(conn, conversationId, image, source, usedKeys);
			if (projected !== block) changed = true;
			out[i] = projected;
		}
		return changed ? { ...message, content: out } : message;
	}

	private projectMessages(
		conn: ImageConnection,
		messages: UiMessage[],
		conversationId: string,
		source: "history" | "streaming",
		usedKeys: Set<string>,
	): UiMessage[] {
		let changed = false;
		const out: UiMessage[] = new Array(messages.length);
		for (let i = 0; i < messages.length; i++) {
			const projected = this.projectOneMessage(conn, messages[i], conversationId, source, usedKeys);
			if (projected !== messages[i]) changed = true;
			out[i] = projected;
		}
		return changed ? out : messages;
	}

	private pruneOwner(conn: ImageConnection, source: "streaming", usedKeys: Set<string>): void {
		for (const [ref, record] of conn.refs) {
			if (record.source === source && !usedKeys.has(record.key)) {
				conn.refs.delete(ref);
				conn.byVersion.delete(record.key);
			}
		}
	}

	private pruneUnused(conn: ImageConnection, usedKeys: Set<string>): void {
		for (const [ref, record] of conn.refs) {
			if (!usedKeys.has(record.key)) {
				conn.refs.delete(ref);
				conn.byVersion.delete(record.key);
			}
		}
	}

	/** Project snapshot/snapshot_delta for a reference-capable connection. */
	projectMessage(msg: ServerMessage, conn: ImageConnection): ServerMessage {
		if (!conn.capable || conn.closed) return msg;
		if (msg.type === "snapshot") {
			const conversationId = msg.state.conversationId;
			this.ensureConversation(conn, conversationId);
			const usedKeys = new Set<string>();
			const streamUsed = new Set<string>();
			const messages = this.projectMessages(conn, msg.state.messages, conversationId, "history", usedKeys);
			const streaming = msg.state.streamingMessage
				? this.projectOneMessage(conn, msg.state.streamingMessage, conversationId, "streaming", streamUsed)
				: null;
			for (const key of streamUsed) usedKeys.add(key);
			this.pruneUnused(conn, usedKeys);
			if (messages === msg.state.messages && streaming === msg.state.streamingMessage) return msg;
			const state: UiState = { ...msg.state, messages, streamingMessage: streaming };
			return { ...msg, state };
		}
		if (msg.type === "snapshot_delta") {
			const conversationId = msg.state.conversationId;
			this.ensureConversation(conn, conversationId);
			const usedKeys = new Set<string>();
			const streamUsed = new Set<string>();
			const appended = this.projectMessages(conn, msg.appended, conversationId, "history", usedKeys);
			const streaming = msg.state.streamingMessage
				? this.projectOneMessage(conn, msg.state.streamingMessage, conversationId, "streaming", streamUsed)
				: null;
			this.pruneOwner(conn, "streaming", streamUsed);
			if (appended === msg.appended && streaming === msg.state.streamingMessage) return msg;
			return {
				...msg,
				appended,
				state: { ...msg.state, streamingMessage: streaming },
			};
		}
		return msg;
	}

	private replyError(
		conn: ImageConnection,
		requestId: number,
		imageRef: string,
		code: "expired" | "invalid" | "busy" | "too_large" | "unsupported",
		error: string,
	): void {
		conn.stats.failed += 1;
		if (!conn.send || conn.closed) return;
		conn.send({
			type: "image_error",
			requestId: Number.isInteger(requestId) ? requestId : 0,
			imageRef: typeof imageRef === "string" ? imageRef : "",
			ok: false,
			code,
			error,
		});
	}

	/** Handle a client get_image request (authorization + bounded queue). */
	requestImage(conn: ImageConnection, requestId: number, imageRef: string, priority: ImagePriority = "visible"): void {
		if (!conn.capable || conn.closed) {
			this.replyError(
				conn,
				requestId,
				imageRef,
				"unsupported",
				"Image references are not enabled for this connection.",
			);
			return;
		}
		if (!Number.isInteger(requestId) || requestId <= 0) {
			this.replyError(conn, requestId, imageRef, "invalid", "Invalid image request id.");
			return;
		}
		const ref = typeof imageRef === "string" ? imageRef : "";
		const entry = conn.refs.get(ref);
		if (!entry || entry.connectionId !== conn.id || entry.conversationId !== conn.conversationId) {
			this.replyError(conn, requestId, ref, "expired", "Image reference is invalid or expired.");
			return;
		}
		if (conn.active.has(requestId) || conn.queue.some((item) => item.requestId === requestId)) {
			this.replyError(conn, requestId, ref, "busy", "Duplicate image request id.");
			return;
		}
		if (conn.queue.length + conn.active.size >= MAX_PENDING_REQUESTS) {
			this.replyError(conn, requestId, ref, "busy", "Image request queue is full.");
			return;
		}
		if (entry.dataUrl.length > MAX_IMAGE_CHARS) {
			this.replyError(conn, requestId, ref, "too_large", "Image exceeds the bounded transfer limit.");
			return;
		}
		conn.stats.requested += 1;
		const item: QueueItem = {
			requestId,
			ref,
			entry,
			priority: priority === "visible" ? "visible" : "user",
		};
		if (item.priority === "visible") {
			let idx = conn.queue.findIndex((queued) => queued.priority !== "visible");
			if (idx < 0) idx = conn.queue.length;
			conn.queue.splice(idx, 0, item);
		} else {
			conn.queue.push(item);
		}
		this.pump(conn);
	}

	private pump(conn: ImageConnection): void {
		if (conn.closed) return;
		while (conn.active.size < MAX_CONCURRENT_TRANSFERS && conn.queue.length > 0) {
			const next = conn.queue[0];
			const len = next.entry.dataUrl.length;
			if (conn.inflightChars + len > MAX_INFLIGHT_CHARS) {
				if (conn.active.size > 0) break;
				// Single image already passed MAX_IMAGE_CHARS; defensive fallback.
				conn.queue.shift();
				this.replyError(conn, next.requestId, next.ref, "too_large", "Image exceeds the bounded transfer limit.");
				continue;
			}
			conn.queue.shift();
			this.startTransfer(conn, next);
		}
	}

	private releaseTransfer(conn: ImageConnection, transfer: ActiveTransfer, served: boolean): void {
		if (transfer.finished) return;
		transfer.finished = true;
		if (transfer.timer) {
			clearTimeout(transfer.timer);
			transfer.timer = null;
		}
		conn.active.delete(transfer.requestId);
		conn.inflightChars = Math.max(0, conn.inflightChars - transfer.chars);
		if (served) conn.stats.served += 1;
		this.pump(conn);
	}

	/** Send one image frame only when the socket buffer is below the high-water
	 * mark, and wait for ws's send callback before releasing/advancing. */
	private sendFrame(conn: ImageConnection, transfer: ActiveTransfer, msg: ServerMessage, onSent: () => void): void {
		const attempt = (): void => {
			if (transfer.finished) return;
			if (!conn.send || conn.closed) {
				this.releaseTransfer(conn, transfer, false);
				return;
			}
			if ((conn.bufferedAmount?.() ?? 0) > SEND_BUFFER_HIGH_WATER) {
				transfer.timer = setTimeout(attempt, SEND_RETRY_MS);
				return;
			}
			let called = false;
			const done = (ok: boolean): void => {
				if (called) return;
				called = true;
				if (transfer.finished) return;
				if (!ok) {
					this.releaseTransfer(conn, transfer, false);
					return;
				}
				onSent();
			};
			try {
				conn.send(msg, done);
			} catch {
				done(false);
			}
		};
		attempt();
	}

	private startTransfer(conn: ImageConnection, item: QueueItem): void {
		const { entry, ref, requestId } = item;
		const dataUrl = entry.dataUrl;
		const len = dataUrl.length;
		conn.inflightChars += len;
		const transfer: ActiveTransfer = {
			requestId,
			ref,
			key: entry.key,
			generation: conn.generation,
			chars: len,
			timer: null,
			finished: false,
		};
		conn.active.set(requestId, transfer);
		if (len <= SINGLE_FRAME_CHARS) {
			this.sendFrame(
				conn,
				transfer,
				{
					type: "image_data",
					requestId,
					imageRef: ref,
					ok: true,
					...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
					...(entry.width !== undefined ? { width: entry.width } : {}),
					...(entry.height !== undefined ? { height: entry.height } : {}),
					dataUrl,
				},
				() => {
					conn.stats.charsSent += len;
					this.releaseTransfer(conn, transfer, true);
				},
			);
			return;
		}
		const chunkCount = Math.ceil(len / CHUNK_CHARS);
		const sendNext = (chunkIndex: number): void => {
			if (transfer.finished) return;
			const stillAuthorized =
				!conn.closed && conn.generation === transfer.generation && conn.refs.get(ref)?.key === transfer.key;
			if (!stillAuthorized) {
				const expired = !conn.closed && conn.generation === transfer.generation;
				this.releaseTransfer(conn, transfer, false);
				if (expired) this.replyError(conn, requestId, ref, "expired", "Image reference expired during transfer.");
				return;
			}
			const start = chunkIndex * CHUNK_CHARS;
			const data = dataUrl.slice(start, start + CHUNK_CHARS);
			this.sendFrame(
				conn,
				transfer,
				{
					type: "image_data",
					requestId,
					imageRef: ref,
					ok: true,
					...(chunkIndex === 0
						? {
								...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
								...(entry.width !== undefined ? { width: entry.width } : {}),
								...(entry.height !== undefined ? { height: entry.height } : {}),
							}
						: {}),
					chunkIndex,
					chunkCount,
					data,
				},
				() => {
					conn.stats.chunks += 1;
					conn.stats.charsSent += data.length;
					if (chunkIndex + 1 >= chunkCount) {
						this.releaseTransfer(conn, transfer, true);
						return;
					}
					transfer.timer = setTimeout(() => sendNext(chunkIndex + 1), 0);
				},
			);
		};
		sendNext(0);
	}
}
