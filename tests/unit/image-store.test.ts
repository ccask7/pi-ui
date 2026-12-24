// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { blobToDataUrl, ImageStore } from "../../web/src/image-store.js";
import type { ClientMessage, ServerMessage } from "../../web/src/types.js";

function makeStore(overrides: { maxCacheBytes?: number; maxCacheEntries?: number } = {}) {
	const sent: ClientMessage[] = [];
	let nextUrl = 0;
	const revoked: string[] = [];
	const store = new ImageStore({
		maxCacheBytes: overrides.maxCacheBytes ?? 1024,
		maxCacheEntries: overrides.maxCacheEntries ?? 4,
		createObjectURL: () => `blob:test-${++nextUrl}`,
		revokeObjectURL: (url) => revoked.push(url),
		blobFromDataUrl: async (dataUrl, mimeType) => {
			const len = Math.min(512, Math.max(1, Math.floor(dataUrl.length / 8)));
			return new Blob([new Uint8Array(len)], { type: mimeType || "image/png" });
		},
	});
	store.beginConnection();
	store.configureTransport((msg) => {
		sent.push(msg);
		return true;
	}, true);
	store.setConversation("conv-1");
	return { store, sent, revoked };
}

function imageData(
	requestId: number,
	imageRef: string,
	dataUrl: string,
	extra: Record<string, unknown> = {},
): ServerMessage {
	return {
		type: "image_data",
		requestId,
		imageRef,
		ok: true,
		dataUrl,
		mimeType: "image/png",
		...extra,
	} as ServerMessage;
}

describe("ImageStore", () => {
	it("coalesces concurrent requests, caches by ref, and resolves explicit data URLs", async () => {
		const { store, sent } = makeStore();
		const p1 = store.ensure("ref-1", { priority: "visible" });
		const p2 = store.ensure("ref-1", { priority: "visible" });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ type: "get_image", imageRef: "ref-1", priority: "visible" });
		const req = sent[0] as Extract<ClientMessage, { type: "get_image" }>;
		store.receive(imageData(req.requestId, "ref-1", "data:image/png;base64,AAAA", { width: 12, height: 8 }) as never);
		const [e1, e2] = await Promise.all([p1, p2]);
		expect(e1).toBe(e2);
		expect(e1.url).toBe("blob:test-1");
		expect(e1.width).toBe(12);
		expect(e1.height).toBe(8);
		const hit = await store.ensure("ref-1");
		expect(hit).toBe(e1);
		expect(store.getDebugStats().cacheHits).toBe(1);
		const resolved = await store.resolveDataUrl("ref-1");
		expect(resolved.dataUrl).toMatch(/^data:image\/png;base64,/);
		expect(resolved.mimeType).toBe("image/png");
	});

	it("assembles bounded chunks and ignores out-of-order/unknown responses", async () => {
		const { store, sent } = makeStore();
		const p = store.ensure("chunked", { priority: "visible" });
		const req = sent[0] as Extract<ClientMessage, { type: "get_image" }>;
		store.receive({
			type: "image_data",
			requestId: req.requestId,
			imageRef: "chunked",
			ok: true,
			mimeType: "image/jpeg",
			width: 760,
			height: 235,
			chunkIndex: 0,
			chunkCount: 3,
			data: "data:image/jpeg;base64,",
		});
		store.receive({
			type: "image_data",
			requestId: req.requestId,
			imageRef: "chunked",
			ok: true,
			chunkIndex: 2,
			chunkCount: 3,
			data: "CCCC",
		});
		// Out of order fails explicitly instead of silently concatenating.
		await expect(p).rejects.toMatchObject({ code: "invalid" });
		expect(store.peekError("chunked")?.code).toBe("invalid");
		// Late responses for an unknown request id are ignored.
		store.receive(imageData(999, "ghost", "data:image/png;base64,AAAA") as never);
		expect(store.peekEntry("ghost")).toBeUndefined();
	});

	it("serves complete chunk assemblies", async () => {
		const { store, sent } = makeStore();
		const p = store.ensure("chunked-ok", { priority: "visible" });
		const req = sent[0] as Extract<ClientMessage, { type: "get_image" }>;
		for (const [index, data] of ["data:image/jpeg;base64,", "AAAA", "BBBB"].entries()) {
			store.receive({
				type: "image_data",
				requestId: req.requestId,
				imageRef: "chunked-ok",
				ok: true,
				...(index === 0 ? { mimeType: "image/jpeg", width: 100, height: 50 } : {}),
				chunkIndex: index,
				chunkCount: 3,
				data,
			});
		}
		const entry = await p;
		expect(entry.mimeType).toBe("image/jpeg");
		expect(entry.width).toBe(100);
		expect(store.getDebugStats().chunkMessages).toBe(3);
	});

	it("prioritizes visible requests over queued user requests and bounds concurrency", async () => {
		const { store, sent } = makeStore({ maxCacheEntries: 20 });
		const active = Array.from({ length: 4 }, (_, i) => store.ensure(`a${i}`, { priority: "visible" }));
		expect(sent.filter((m) => m.type === "get_image")).toHaveLength(4);
		const user = store.ensure("user-queued", { priority: "user" });
		const visible = store.ensure("visible-queued", { priority: "visible" });
		const firstReq = sent[0] as Extract<ClientMessage, { type: "get_image" }>;
		store.receive(imageData(firstReq.requestId, "a0", "data:image/png;base64,AAAA") as never);
		await active[0];
		expect((sent[4] as Extract<ClientMessage, { type: "get_image" }>).imageRef).toBe("visible-queued");
		const nextReq = sent[4] as Extract<ClientMessage, { type: "get_image" }>;
		// Remaining requests stay pending; switch cancels them.
		store.setConversation("conv-2");
		await expect(user).rejects.toMatchObject({ code: "cancelled" });
		await expect(visible).rejects.toMatchObject({ code: "cancelled" });
		const stats = store.getDebugStats();
		expect(stats.queue).toBe(0);
		expect(stats.inflightRequests).toBe(0);
		expect(stats.cacheEntries).toBe(0);
		expect(store.peekError("user-queued")).toBeUndefined();
		// stale response after switch is ignored
		store.receive(imageData(nextReq.requestId, "visible-queued", "data:image/png;base64,AAAA") as never);
		expect(store.peekEntry("visible-queued")).toBeUndefined();
		void active;
	});

	it("limits cache by bytes/entries, defers revoke while retained, and frees on release", async () => {
		const { store, sent, revoked } = makeStore({ maxCacheBytes: 64, maxCacheEntries: 2 });
		const load = async (ref: string) => {
			const p = store.ensure(ref, { priority: "visible" });
			const req = sent.at(-1) as Extract<ClientMessage, { type: "get_image" }>;
			store.receive(imageData(req.requestId, ref, "data:image/png;base64," + "A".repeat(80)) as never);
			return p;
		};
		const e1 = await load("r1");
		const e2 = await load("r2");
		expect(store.getDebugStats().cacheEntries).toBe(2);
		store.retain(e1);
		const e3 = await load("r3");
		expect(store.getDebugStats().cacheBytes).toBeLessThanOrEqual(64);
		expect(e1.disposed).toBe(false);
		expect(revoked).not.toContain(e1.url);
		expect(store.getDebugStats().cacheEntries).toBe(2);
		void e2;
		void e3;
		store.release(e1);
		expect(e1.disposed).toBe(true);
		expect(revoked).toContain(e1.url);
	});

	it("reports explicit errors and retries without dropping the failure state", async () => {
		const { store, sent } = makeStore({ maxCacheEntries: 10 });
		const p = store.ensure("bad", { priority: "visible" });
		const req = sent[0] as Extract<ClientMessage, { type: "get_image" }>;
		store.receive({
			type: "image_error",
			requestId: req.requestId,
			imageRef: "bad",
			ok: false,
			code: "expired",
			error: "expired",
		});
		await expect(p).rejects.toMatchObject({ code: "expired" });
		expect(store.peekError("bad")?.code).toBe("expired");
		// Without retry flag the previous failure is surfaced immediately.
		await expect(store.ensure("bad")).rejects.toMatchObject({ code: "expired" });
		store.retry("bad", "user");
		expect(sent).toHaveLength(2);
		const retryReq = sent[1] as Extract<ClientMessage, { type: "get_image" }>;
		expect(retryReq.priority).toBe("user");
		store.receive(imageData(retryReq.requestId, "bad", "data:image/png;base64,AAAA") as never);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(store.peekEntry("bad")).toBeDefined();
		expect(store.peekError("bad")).toBeUndefined();
	});
});

it("aborts FileReader-based image conversion when the edit signal is cancelled", async () => {
	const ac = new AbortController();
	const p = blobToDataUrl(new Blob([new Uint8Array(2 * 1024 * 1024)], { type: "image/png" }), "image/png", ac.signal);
	ac.abort();
	await expect(p).rejects.toMatchObject({ code: "cancelled" });
});
