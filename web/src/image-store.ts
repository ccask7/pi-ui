/**
 * On-demand image loader + bounded memory cache for snapshot imageRef blocks.
 *
 * - refs are solved over the existing authenticated WebSocket via get_image;
 * - automatic loading is driven by the shared OnDemandImage component only
 *   when the image actually enters the viewport (first frame never prefetches);
 * - queued requests are cancelled on conversation switch / disconnect and any
 *   late chunk for an older request id is ignored;
 * - cached bytes are limited (LRU by raw byte count and entry count), Blob URLs
 *   only live while cached or retained by a consumer and are revoked promptly.
 */
import { useEffect, useReducer } from "react";
import type { ClientMessage, ServerMessage, UiImageBlock } from "./types";

export const MAX_IMAGE_CACHE_BYTES = 48 * 1024 * 1024;
export const MAX_IMAGE_CACHE_ENTRIES = 120;
export const MAX_INFLIGHT_IMAGE_REQUESTS = 4;
export const MAX_IMAGE_REQUEST_QUEUE = 16;
const REQUEST_TIMEOUT_MS = 20_000;

export type ImagePriority = "visible" | "user";
type ImageDataMessage = Extract<ServerMessage, { type: "image_data" }>;
type ImageErrorMessage = Extract<ServerMessage, { type: "image_error" }>;

export interface ImageErrorInfo {
	code: string;
	message: string;
}

export interface ImageCacheEntry {
	ref: string;
	blob: Blob | null;
	url: string;
	mimeType: string;
	width?: number;
	height?: number;
	bytes: number;
	lastUsed: number;
	consumers: number;
	evicted: boolean;
	disposed: boolean;
}

export interface ImageResourceView {
	status: "idle" | "loading" | "loaded" | "error";
	url?: string;
	width?: number;
	height?: number;
	mimeType?: string;
	error?: ImageErrorInfo;
	retry?: () => void;
}

export interface ImageDebugStats {
	supported: boolean;
	conversationId: string | null;
	connections: number;
	requestsSent: number;
	responsesOk: number;
	responsesError: number;
	chunkMessages: number;
	charsReceived: number;
	cancelled: number;
	cacheHits: number;
	cacheMisses: number;
	evictions: number;
	queue: number;
	inflightRequests: number;
	cacheEntries: number;
	cacheBytes: number;
	cacheMaxBytes: number;
	cacheMaxEntries: number;
	retiredEntries: number;
}

interface PendingEntry {
	ref: string;
	priority: ImagePriority;
	sequence: number;
	deferred: Deferred<ImageCacheEntry>;
	requestId?: number;
	state: "queued" | "active" | "done";
	settled: boolean;
	timer?: ReturnType<typeof setTimeout>;
	chunks?: string[];
	chunkCount?: number;
	nextChunk?: number;
	mimeType?: string;
	width?: number;
	height?: number;
	receivedChars: number;
	epoch: number;
	conversationId: string | null;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
}

interface ImageStoreOptions {
	maxCacheBytes?: number;
	maxCacheEntries?: number;
	createObjectURL?: (blob: Blob) => string;
	revokeObjectURL?: (url: string) => void;
	blobFromDataUrl?: (dataUrl: string, mimeType?: string) => Promise<Blob>;
}

function deferred<T>(): Deferred<T> {
	let resolve!: Deferred<T>["resolve"];
	let reject!: Deferred<T>["reject"];
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	// Callers await the promise; this noop prevents unhandled-rejection noise
	// when a switch/disconnect cancels a request owned by an unmounting hook.
	promise.catch(() => {});
	return { promise, resolve, reject };
}

function errorFromCode(code: string, message: string): Error & { code?: string } {
	const err = new Error(message) as Error & { code?: string };
	err.code = code;
	return err;
}

async function defaultBlobFromDataUrl(dataUrl: string, mimeType?: string): Promise<Blob> {
	const m = /^data:([^,]*),(.*)$/s.exec(dataUrl);
	if (!m) throw new Error("Invalid image data URL");
	const meta = m[1];
	const payload = m[2];
	const mime = mimeType || meta.split(";")[0] || "application/octet-stream";
	if (/;base64(?:;|$)/i.test(meta)) {
		const binary = atob(payload);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return new Blob([bytes], { type: mime });
	}
	return new Blob([decodeURIComponent(payload)], { type: mime });
}

export async function blobToDataUrl(blob: Blob, mimeType?: string, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) throw errorFromCode("cancelled", "Image conversion cancelled");
	const mime = mimeType || blob.type || "application/octet-stream";
	if (typeof FileReader !== "undefined") {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			const onAbort = () => {
				reader.abort();
				reject(errorFromCode("cancelled", "Image conversion cancelled"));
			};
			const cleanup = () => signal?.removeEventListener("abort", onAbort);
			reader.onload = () => {
				cleanup();
				if (signal?.aborted) reject(errorFromCode("cancelled", "Image conversion cancelled"));
				else resolve(String(reader.result));
			};
			reader.onerror = () => {
				cleanup();
				reject(reader.error ?? new Error("Failed to read image bytes"));
			};
			reader.onabort = () => {
				cleanup();
				reject(errorFromCode("cancelled", "Image conversion cancelled"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			reader.readAsDataURL(blob);
		});
	}
	const bytes = new Uint8Array(await blob.arrayBuffer());
	if (signal?.aborted) throw errorFromCode("cancelled", "Image conversion cancelled");
	let binary = "";
	const step = 0x8000;
	for (let i = 0; i < bytes.length; i += step) {
		if (signal?.aborted) throw errorFromCode("cancelled", "Image conversion cancelled");
		binary += String.fromCharCode(...bytes.subarray(i, i + step));
	}
	return `data:${mime};base64,${btoa(binary)}`;
}

export { defaultBlobFromDataUrl as blobFromDataUrl };

export class ImageStore {
	private enabled = false;
	private sendFn: ((msg: ClientMessage) => boolean) | null = null;
	private epoch = 0;
	private conversationId: string | null = null;
	private cache = new Map<string, ImageCacheEntry>();
	private retired = new Set<ImageCacheEntry>();
	private cacheBytes = 0;
	private errors = new Map<string, ImageErrorInfo>();
	private pendingByRef = new Map<string, PendingEntry>();
	private activeByRequest = new Map<number, PendingEntry>();
	private queue: PendingEntry[] = [];
	private listeners = new Map<string, Set<() => void>>();
	private nextRequestId = 1;
	private sequence = 0;
	private maxCacheBytes: number;
	private maxCacheEntries: number;
	private makeObjectURL: (blob: Blob) => string;
	private revokeObjectURL: (url: string) => void;
	private decodeBlob: (dataUrl: string, mimeType?: string) => Promise<Blob>;
	private stats = {
		connections: 0,
		requestsSent: 0,
		responsesOk: 0,
		responsesError: 0,
		chunkMessages: 0,
		charsReceived: 0,
		cancelled: 0,
		cacheHits: 0,
		cacheMisses: 0,
		evictions: 0,
	};

	constructor(options: ImageStoreOptions = {}) {
		this.maxCacheBytes = options.maxCacheBytes ?? MAX_IMAGE_CACHE_BYTES;
		this.maxCacheEntries = options.maxCacheEntries ?? MAX_IMAGE_CACHE_ENTRIES;
		this.makeObjectURL =
			options.createObjectURL ??
			((blob) => {
				try {
					if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") return URL.createObjectURL(blob);
				} catch {
					/* Node/jsdom may expose a non-functional stub */
				}
				return `data:${blob.type || "image/png"};base64,`;
			});
		this.revokeObjectURL =
			options.revokeObjectURL ??
			((url) => {
				try {
					if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
				} catch {
					/* ignore */
				}
			});
		this.decodeBlob = options.blobFromDataUrl ?? defaultBlobFromDataUrl;
		this.publishDebug();
	}

	/** New WebSocket connection: drop old refs/cache and cancel everything. */
	beginConnection(): void {
		this.epoch += 1;
		this.stats.connections += 1;
		this.enabled = false;
		this.sendFn = null;
		this.cancelAll("connection");
		this.clearCache();
		this.errors.clear();
		this.conversationId = null;
		this.notifyAll();
		this.publishDebug();
	}

	/** After `ready` confirms server-side imageRefs capability. */
	configureTransport(send: ((msg: ClientMessage) => boolean) | null, supported: boolean): void {
		this.sendFn = send;
		this.enabled = supported && !!send;
		if (!this.enabled) {
			this.cancelAll("unsupported");
			this.clearCache();
			this.errors.clear();
		}
		this.notifyAll();
		this.publishDebug();
	}

	/** Active conversation changed: old refs are revoked server-side; cancel
	 * pending transfers and release cached Blob URLs from the old conversation. */
	setConversation(conversationId: string | null): void {
		if (this.conversationId === conversationId) return;
		this.conversationId = conversationId;
		this.cancelAll("switch");
		this.clearCache();
		this.errors.clear();
		this.notifyAll();
		this.publishDebug();
	}

	isSupported(): boolean {
		return this.enabled;
	}

	peekEntry(ref: string): ImageCacheEntry | undefined {
		return this.cache.get(ref);
	}

	peekError(ref: string): ImageErrorInfo | undefined {
		return this.errors.get(ref);
	}

	isPending(ref: string): boolean {
		return this.pendingByRef.has(ref);
	}

	subscribe(ref: string, listener: () => void): () => void {
		let set = this.listeners.get(ref);
		if (!set) {
			set = new Set();
			this.listeners.set(ref, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
			if (set && set.size === 0) this.listeners.delete(ref);
		};
	}

	private notifyRef(ref: string): void {
		const set = this.listeners.get(ref);
		if (!set) return;
		for (const listener of Array.from(set)) listener();
	}

	private notifyAll(): void {
		for (const ref of Array.from(this.listeners.keys())) this.notifyRef(ref);
	}

	retain(entry: ImageCacheEntry): void {
		entry.consumers += 1;
	}

	release(entry: ImageCacheEntry): void {
		entry.consumers = Math.max(0, entry.consumers - 1);
		if (entry.evicted && entry.consumers === 0) this.disposeEntry(entry);
	}

	private disposeEntry(entry: ImageCacheEntry): void {
		if (entry.disposed) return;
		entry.disposed = true;
		this.revokeObjectURL(entry.url);
		entry.blob = null;
		this.retired.delete(entry);
		this.publishDebug();
	}

	private clearCache(): void {
		const entries = Array.from(this.cache.values());
		this.cache.clear();
		this.cacheBytes = 0;
		for (const entry of entries) {
			entry.evicted = true;
			if (entry.consumers === 0) this.disposeEntry(entry);
			else this.retired.add(entry);
		}
		for (const entry of Array.from(this.retired)) {
			if (entry.consumers === 0) this.disposeEntry(entry);
		}
	}

	private evictOne(): boolean {
		const oldest = this.cache.values().next().value as ImageCacheEntry | undefined;
		if (!oldest) return false;
		this.cache.delete(oldest.ref);
		this.cacheBytes = Math.max(0, this.cacheBytes - oldest.bytes);
		oldest.evicted = true;
		this.stats.evictions += 1;
		if (oldest.consumers === 0) this.disposeEntry(oldest);
		else this.retired.add(oldest);
		return true;
	}

	private putCache(entry: ImageCacheEntry): void {
		if (entry.bytes > this.maxCacheBytes) {
			// Single image larger than the whole cache: keep it only for the
			// current consumer, never retained in the bounded LRU.
			entry.evicted = true;
			this.retired.add(entry);
			return;
		}
		while (
			(this.cache.size >= this.maxCacheEntries || this.cacheBytes + entry.bytes > this.maxCacheBytes) &&
			this.cache.size > 0
		) {
			if (!this.evictOne()) break;
		}
		this.cache.set(entry.ref, entry);
		this.cacheBytes += entry.bytes;
	}

	private touch(entry: ImageCacheEntry): void {
		if (entry.evicted || !this.cache.has(entry.ref)) return;
		this.cache.delete(entry.ref);
		this.cache.set(entry.ref, entry);
		entry.lastUsed = Date.now();
	}

	private cancelAll(reason: string): void {
		const pendings = [...this.pendingByRef.values()];
		this.pendingByRef.clear();
		this.activeByRequest.clear();
		this.queue = [];
		for (const pending of pendings) {
			const err = errorFromCode("cancelled", `Image request cancelled (${reason})`);
			this.settleReject(pending, err);
		}
		if (pendings.length > 0) this.stats.cancelled += pendings.length;
	}

	private settleResolve(pending: PendingEntry, entry: ImageCacheEntry): void {
		if (pending.settled) return;
		pending.settled = true;
		pending.state = "done";
		pending.deferred.resolve(entry);
	}

	private settleReject(pending: PendingEntry, err: unknown): void {
		if (pending.settled) return;
		pending.settled = true;
		pending.state = "done";
		if (pending.timer) clearTimeout(pending.timer);
		pending.deferred.reject(err);
	}

	private failPending(pending: PendingEntry, code: string, message: string): void {
		if (pending.settled) return;
		if (pending.requestId !== undefined) this.activeByRequest.delete(pending.requestId);
		if (this.pendingByRef.get(pending.ref) === pending) this.pendingByRef.delete(pending.ref);
		this.errors.set(pending.ref, { code, message });
		this.stats.responsesError += 1;
		this.settleReject(pending, errorFromCode(code, message));
		this.notifyRef(pending.ref);
		this.pump();
		this.publishDebug();
	}

	ensure(ref: string, opts: { priority?: ImagePriority; retry?: boolean } = {}): Promise<ImageCacheEntry> {
		const cached = this.cache.get(ref);
		if (cached) {
			this.touch(cached);
			this.stats.cacheHits += 1;
			this.publishDebug();
			return Promise.resolve(cached);
		}
		const existing = this.pendingByRef.get(ref);
		if (existing) return existing.deferred.promise;
		const previousError = this.errors.get(ref);
		if (previousError && !opts.retry) {
			return Promise.reject(errorFromCode(previousError.code, previousError.message));
		}
		if (previousError) this.errors.delete(ref);
		if (!this.enabled || !this.sendFn) {
			const message = "Image references are not supported on this connection";
			this.errors.set(ref, { code: "unsupported", message });
			this.notifyRef(ref);
			return Promise.reject(errorFromCode("unsupported", message));
		}
		if (this.queue.length + this.activeByRequest.size >= MAX_IMAGE_REQUEST_QUEUE) {
			const message = "Image request queue is full";
			this.errors.set(ref, { code: "busy", message });
			this.notifyRef(ref);
			return Promise.reject(errorFromCode("busy", message));
		}
		const pending: PendingEntry = {
			ref,
			priority: opts.priority === "user" ? "user" : "visible",
			sequence: ++this.sequence,
			deferred: deferred<ImageCacheEntry>(),
			state: "queued",
			settled: false,
			receivedChars: 0,
			epoch: this.epoch,
			conversationId: this.conversationId,
		};
		this.pendingByRef.set(ref, pending);
		this.stats.cacheMisses += 1;
		this.queue.push(pending);
		this.queue.sort((a, b) => {
			if (a.priority !== b.priority) return a.priority === "visible" ? -1 : 1;
			return a.sequence - b.sequence;
		});
		this.notifyRef(ref);
		this.pump();
		this.publishDebug();
		return pending.deferred.promise;
	}

	retry(ref: string, priority: ImagePriority = "user"): void {
		this.errors.delete(ref);
		this.notifyRef(ref);
		void this.ensure(ref, { priority, retry: true }).catch(() => {});
	}

	private pump(): void {
		while (this.activeByRequest.size < MAX_INFLIGHT_IMAGE_REQUESTS && this.queue.length > 0) {
			const next = this.queue.shift() as PendingEntry;
			if (next.settled || next.epoch !== this.epoch || next.conversationId !== this.conversationId) {
				continue;
			}
			const requestId = this.nextRequestId++;
			const sent = this.sendFn?.({
				type: "get_image",
				requestId,
				imageRef: next.ref,
				priority: next.priority,
			});
			if (!sent) {
				this.failPending(next, "disconnected", "WebSocket is not connected");
				continue;
			}
			next.requestId = requestId;
			next.state = "active";
			this.activeByRequest.set(requestId, next);
			this.stats.requestsSent += 1;
			next.timer = setTimeout(() => {
				if (this.activeByRequest.get(requestId) === next) {
					this.activeByRequest.delete(requestId);
					if (this.pendingByRef.get(next.ref) === next) this.pendingByRef.delete(next.ref);
					this.errors.set(next.ref, { code: "timeout", message: "Image request timed out" });
					this.settleReject(next, errorFromCode("timeout", "Image request timed out"));
					this.notifyRef(next.ref);
					this.pump();
					this.publishDebug();
				}
			}, REQUEST_TIMEOUT_MS);
		}
	}

	/** Feed image_data / image_error messages received on the active socket. */
	receive(msg: ImageDataMessage | ImageErrorMessage): void {
		const pending = this.activeByRequest.get(msg.requestId);
		if (!pending) return; // stale response from an old request/conversation/connection
		if (msg.imageRef !== pending.ref) {
			this.failPending(pending, "invalid", "Image response does not match the request");
			return;
		}
		if (msg.type === "image_error") {
			this.failPending(pending, msg.code, msg.error || "Image request failed");
			return;
		}
		if (pending.epoch !== this.epoch || pending.conversationId !== this.conversationId) {
			this.failPending(pending, "cancelled", "Image request is stale");
			return;
		}
		if (msg.chunkIndex !== undefined && msg.chunkCount !== undefined) {
			if (!Number.isInteger(msg.chunkIndex) || msg.chunkIndex < 0 || msg.chunkIndex >= msg.chunkCount) {
				this.failPending(pending, "invalid", "Invalid image chunk index");
				return;
			}
			if (typeof msg.data !== "string") {
				this.failPending(pending, "invalid", "Missing image chunk data");
				return;
			}
			this.stats.chunkMessages += 1;
			this.stats.charsReceived += msg.data.length;
			pending.receivedChars += msg.data.length;
			if (msg.chunkIndex === 0) {
				pending.chunks = new Array(msg.chunkCount);
				pending.chunkCount = msg.chunkCount;
				pending.nextChunk = 0;
				pending.mimeType = msg.mimeType;
				pending.width = msg.width;
				pending.height = msg.height;
			}
			if (!pending.chunks || pending.chunkCount !== msg.chunkCount) {
				this.failPending(pending, "invalid", "Image chunk sequence mismatch");
				return;
			}
			if (msg.chunkIndex !== pending.nextChunk) {
				this.failPending(pending, "invalid", "Image chunk arrived out of order");
				return;
			}
			pending.chunks[msg.chunkIndex] = msg.data;
			pending.nextChunk = msg.chunkIndex + 1;
			if (pending.nextChunk < msg.chunkCount) return;
			const dataUrl = pending.chunks.join("");
			pending.chunks = undefined;
			void this.completePending(pending, dataUrl, {
				mimeType: msg.mimeType ?? pending.mimeType,
				width: msg.width ?? pending.width,
				height: msg.height ?? pending.height,
			});
			return;
		}
		if (typeof msg.dataUrl !== "string" || !msg.dataUrl) {
			this.failPending(pending, "invalid", "Missing image data");
			return;
		}
		this.stats.charsReceived += msg.dataUrl.length;
		pending.receivedChars += msg.dataUrl.length;
		void this.completePending(pending, msg.dataUrl, {
			mimeType: msg.mimeType,
			width: msg.width,
			height: msg.height,
		});
	}

	private async completePending(
		pending: PendingEntry,
		dataUrl: string,
		meta: { mimeType?: string; width?: number; height?: number },
	): Promise<void> {
		if (pending.settled) return;
		if (pending.timer) {
			clearTimeout(pending.timer);
			pending.timer = undefined;
		}
		try {
			const blob = await this.decodeBlob(dataUrl, meta.mimeType);
			if (!blob || blob.size === 0) throw new Error("Decoded image is empty");
			if (pending.settled) return;
			if (pending.epoch !== this.epoch || pending.conversationId !== this.conversationId) {
				// Stale result after a switch/reconnect: never publish into the new conversation.
				this.failPending(pending, "cancelled", "Image request is stale");
				return;
			}
			const mimeType = meta.mimeType || blob.type || "image/png";
			const entry: ImageCacheEntry = {
				ref: pending.ref,
				blob,
				url: this.makeObjectURL(blob),
				mimeType,
				width: meta.width,
				height: meta.height,
				bytes: blob.size,
				lastUsed: Date.now(),
				consumers: 0,
				evicted: false,
				disposed: false,
			};
			this.putCache(entry);
			if (pending.requestId !== undefined) this.activeByRequest.delete(pending.requestId);
			if (this.pendingByRef.get(pending.ref) === pending) this.pendingByRef.delete(pending.ref);
			this.errors.delete(pending.ref);
			this.stats.responsesOk += 1;
			this.settleResolve(pending, entry);
			this.notifyRef(pending.ref);
			this.pump();
			this.publishDebug();
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.failPending(pending, "decode", message);
		}
	}

	/** Explicit operation (edit re-send, export, copy): fetch original bytes as data URL. */
	async resolveDataUrl(
		ref: string,
		signal?: AbortSignal,
	): Promise<{ dataUrl: string; mimeType?: string; bytes: number }> {
		if (signal?.aborted) throw errorFromCode("cancelled", "Image request cancelled");
		const entry = await this.ensure(ref, { priority: "user", retry: true });
		if (signal?.aborted) throw errorFromCode("cancelled", "Image request cancelled");
		this.retain(entry);
		try {
			if (!entry.blob) throw errorFromCode("expired", "Image bytes were released");
			const dataUrl = await blobToDataUrl(entry.blob, entry.mimeType, signal);
			return { dataUrl, mimeType: entry.mimeType, bytes: entry.blob?.size ?? entry.bytes };
		} finally {
			this.release(entry);
		}
	}

	getDebugStats(): ImageDebugStats {
		return {
			supported: this.enabled,
			conversationId: this.conversationId,
			connections: this.stats.connections,
			requestsSent: this.stats.requestsSent,
			responsesOk: this.stats.responsesOk,
			responsesError: this.stats.responsesError,
			chunkMessages: this.stats.chunkMessages,
			charsReceived: this.stats.charsReceived,
			cancelled: this.stats.cancelled,
			cacheHits: this.stats.cacheHits,
			cacheMisses: this.stats.cacheMisses,
			evictions: this.stats.evictions,
			queue: this.queue.length,
			inflightRequests: this.activeByRequest.size,
			cacheEntries: this.cache.size,
			cacheBytes: this.cacheBytes,
			cacheMaxBytes: this.maxCacheBytes,
			cacheMaxEntries: this.maxCacheEntries,
			retiredEntries: this.retired.size,
		};
	}

	private publishDebug(): void {
		if (typeof window === "undefined") return;
		try {
			(window as unknown as { __ccuiImageStats?: ImageDebugStats }).__ccuiImageStats = this.getDebugStats();
		} catch {
			/* ignore */
		}
	}
}

export const imageStore = new ImageStore();

/** Resolve an UiImageBlock (legacy dataUrl or imageRef) to original data URL bytes. */
export async function resolveImageBlockDataUrl(
	image: Pick<UiImageBlock, "dataUrl" | "imageRef" | "mimeType">,
	signal?: AbortSignal,
): Promise<{ dataUrl: string; mimeType?: string }> {
	if (signal?.aborted) throw errorFromCode("cancelled", "Image request cancelled");
	if (typeof image.dataUrl === "string" && image.dataUrl.length > 0) {
		const mm = /^data:([^;,]+)[;,]/.exec(image.dataUrl);
		return { dataUrl: image.dataUrl, mimeType: image.mimeType ?? mm?.[1] };
	}
	if (typeof image.imageRef === "string" && image.imageRef) {
		const res = await imageStore.resolveDataUrl(image.imageRef, signal);
		return { dataUrl: res.dataUrl, mimeType: image.mimeType ?? res.mimeType };
	}
	throw errorFromCode("invalid", "Image has neither dataUrl nor imageRef");
}

/** Shared hook used by Message / AttachmentCard / ToolCallBlock. */
export function useImageResource(
	ref: string | undefined,
	opts: { active?: boolean; priority?: ImagePriority } = {},
): ImageResourceView {
	const [, force] = useReducer((n: number) => n + 1, 0);
	const active = opts.active === true;
	const priority: ImagePriority = opts.priority === "user" ? "user" : "visible";

	useEffect(() => {
		if (!ref) return;
		return imageStore.subscribe(ref, force);
	}, [ref]);

	useEffect(() => {
		if (!ref || !active) return;
		void imageStore.ensure(ref, { priority }).catch(() => {});
	}, [ref, active, priority]);

	const entry = ref ? imageStore.peekEntry(ref) : undefined;
	useEffect(() => {
		if (!entry) return;
		imageStore.retain(entry);
		return () => imageStore.release(entry);
	}, [entry]);

	const error = ref ? imageStore.peekError(ref) : undefined;
	const loading = ref ? imageStore.isPending(ref) : false;
	let status: ImageResourceView["status"] = "idle";
	if (ref) {
		if (entry) status = "loaded";
		else if (error) status = "error";
		else if (loading || active) status = "loading";
	}
	return {
		status,
		url: entry?.url,
		width: entry?.width,
		height: entry?.height,
		mimeType: entry?.mimeType,
		error,
		retry: ref ? () => imageStore.retry(ref, priority) : undefined,
	};
}
