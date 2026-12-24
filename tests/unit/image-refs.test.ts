import { describe, expect, it } from "vitest";
import { ImageRefRegistry, imageDimensionsFromDataUrl } from "../../server/image-refs.js";
import type { ServerMessage, UiImageBlock, UiMessage, UiState } from "../../server/protocol.js";

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeSnapshot(conversationId: string, blocks: UiImageBlock[], extraMessages: UiMessage[] = []): ServerMessage {
	const msg: UiMessage = {
		id: "u1",
		role: "user",
		content: [{ type: "text", text: "hello" }, ...blocks],
	};
	const state = {
		conversationId,
		rev: 1,
		messages: [msg, ...extraMessages],
		streamingMessage: null,
	} as unknown as UiState;
	return { type: "snapshot", state };
}

function setup() {
	const registry = new ImageRefRegistry();
	const conn = registry.createConnection();
	registry.configure(conn, "client-1", true);
	const sent: ServerMessage[] = [];
	conn.send = (msg, onSent) => {
		sent.push(msg);
		onSent?.(true);
	};
	return { registry, conn, sent };
}

describe("imageDimensionsFromDataUrl", () => {
	it("reads PNG dimensions from the header", () => {
		expect(imageDimensionsFromDataUrl(PNG)).toEqual({ width: 20, height: 20 });
	});
	it("returns empty for non-data or malformed values", () => {
		expect(imageDimensionsFromDataUrl("https://example.test/a.png")).toEqual({});
		expect(imageDimensionsFromDataUrl("data:image/jpeg;base64,AAAA")).toEqual({});
	});
});

describe("ImageRefRegistry projection", () => {
	it("legacy connections keep inline dataUrl unchanged", () => {
		const registry = new ImageRefRegistry();
		const conn = registry.createConnection();
		registry.configure(conn, "legacy", false);
		const snapshot = makeSnapshot("conv-1", [{ type: "image", dataUrl: PNG, mimeType: "image/png" }]);
		expect(registry.projectMessage(snapshot, conn)).toBe(snapshot);
	});

	it("projects inline dataUrl to opaque ref without mutating source blocks", () => {
		const { registry, conn } = setup();
		const block: UiImageBlock = { type: "image", dataUrl: PNG, mimeType: "image/png" };
		const snapshot = makeSnapshot("conv-1", [block]);
		const projected = registry.projectMessage(snapshot, conn);
		const outBlock = (projected as Extract<ServerMessage, { type: "snapshot" }>).state.messages[0]
			.content[1] as UiImageBlock;
		expect(outBlock.dataUrl).toBeUndefined();
		expect(outBlock.imageRef).toMatch(/^img_[A-Za-z0-9_-]{20,}$/);
		expect(outBlock.mimeType).toBe("image/png");
		expect(outBlock.width).toBe(20);
		expect(outBlock.height).toBe(20);
		expect(block.dataUrl).toBe(PNG);
		expect(JSON.stringify(projected)).not.toContain("base64");
	});

	it("keeps the same ref for unchanged blocks and preserves refs across deltas", () => {
		const { registry, conn } = setup();
		const block: UiImageBlock = { type: "image", dataUrl: PNG, mimeType: "image/png" };
		const snapshot = makeSnapshot("conv-1", [block]);
		const first = registry.projectMessage(snapshot, conn) as Extract<ServerMessage, { type: "snapshot" }>;
		const ref1 = (first.state.messages[0].content[1] as UiImageBlock).imageRef;
		const snap = snapshot as Extract<ServerMessage, { type: "snapshot" }>;
		const second = registry.projectMessage({ ...snap, state: { ...snap.state, rev: 2 } }, conn);
		expect(
			((second as Extract<ServerMessage, { type: "snapshot" }>).state.messages[0].content[1] as UiImageBlock).imageRef,
		).toBe(ref1);
		const appendedBlock: UiImageBlock = { type: "image", dataUrl: PNG, mimeType: "image/png" };
		const appended: UiMessage = { id: "u2", role: "user", content: [appendedBlock] };
		const delta: ServerMessage = {
			type: "snapshot_delta",
			conversationId: "conv-1",
			rev: 2,
			baseRev: 1,
			appended: [appended],
			state: { conversationId: "conv-1", rev: 2, streamingMessage: null } as never,
		};
		const projectedDelta = registry.projectMessage(delta, conn) as Extract<ServerMessage, { type: "snapshot_delta" }>;
		expect((projectedDelta.appended[0].content[0] as UiImageBlock).imageRef).toMatch(/^img_/);
		expect(conn.refs.size).toBe(2);
		// unchanged ref remains usable after delta
		registry.requestImage(conn, 1, ref1 as string);
	});
});

describe("ImageRefRegistry authorization and lifecycle", () => {
	it("serves authorized bytes and rejects other connections, unknown ids, and revoked refs", () => {
		const { registry, conn, sent } = setup();
		const snapshot = makeSnapshot("conv-1", [{ type: "image", dataUrl: PNG, mimeType: "image/png" }]);
		const projected = registry.projectMessage(snapshot, conn) as Extract<ServerMessage, { type: "snapshot" }>;
		const ref = (projected.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		registry.requestImage(conn, 1, ref);
		const data = sent.find((m) => m.type === "image_data") as Extract<ServerMessage, { type: "image_data" }>;
		expect(data.dataUrl).toBe(PNG);
		expect(data.mimeType).toBe("image/png");

		const other = registry.createConnection();
		registry.configure(other, "client-2", true);
		const otherSent: ServerMessage[] = [];
		other.send = (m) => otherSent.push(m);
		registry.requestImage(other, 2, ref);
		expect(otherSent[0]).toMatchObject({ type: "image_error", code: "expired", requestId: 2 });

		const forged: ServerMessage[] = [];
		conn.send = (m) => forged.push(m);
		registry.requestImage(conn, 3, "img_forged_guess");
		expect(forged[0]).toMatchObject({ type: "image_error", code: "expired", requestId: 3 });

		registry.revokeConnection(conn);
		registry.requestImage(conn, 4, ref);
		expect(forged.some((m) => m.type === "image_error" && m.requestId === 4)).toBe(true);
	});

	it("revokes refs when switching conversation and prunes removed blocks on full resync", () => {
		const { registry, conn } = setup();
		const block: UiImageBlock = { type: "image", dataUrl: PNG, mimeType: "image/png" };
		const snap1 = registry.projectMessage(makeSnapshot("conv-1", [block]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const ref1 = (snap1.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		registry.projectMessage(makeSnapshot("conv-2", [block]), conn);
		expect(conn.refs.has(ref1)).toBe(false);
		const errors: ServerMessage[] = [];
		conn.send = (m) => errors.push(m);
		registry.requestImage(conn, 9, ref1);
		expect(errors[0]).toMatchObject({ type: "image_error", code: "expired" });

		const blockA: UiImageBlock = { type: "image", dataUrl: PNG };
		const blockB: UiImageBlock = { type: "image", dataUrl: PNG };
		const snapWithTwo = registry.projectMessage(makeSnapshot("conv-2", [blockA, blockB]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const refB = (snapWithTwo.state.messages[0].content[2] as UiImageBlock).imageRef as string;
		expect(conn.refs.size).toBe(2);
		// full resync without blockB prunes it; unchanged blockA keeps its ref
		registry.projectMessage(makeSnapshot("conv-2", [blockA]), conn);
		expect(conn.refs.size).toBe(1);
		expect(conn.refs.has(refB)).toBe(false);
	});

	it("same message id with a different image block mints a new ref and drops the old one", () => {
		const { registry, conn, sent } = setup();
		const png2 =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const first = registry.projectMessage(makeSnapshot("conv-1", [{ type: "image", dataUrl: PNG }]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const ref1 = (first.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		const second = registry.projectMessage(makeSnapshot("conv-1", [{ type: "image", dataUrl: png2 }]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const ref2 = (second.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		expect(ref2).not.toBe(ref1);
		registry.requestImage(conn, 30, ref1);
		registry.requestImage(conn, 31, ref2);
		const errors = sent.filter((m) => m.type === "image_error");
		const data = sent.filter((m) => m.type === "image_data") as Array<Extract<ServerMessage, { type: "image_data" }>>;
		expect(errors.some((e) => e.type === "image_error" && e.requestId === 30 && e.code === "expired")).toBe(true);
		expect(data.find((d) => d.requestId === 31)?.dataUrl).toBe(png2);
	});

	it("snapshot without images returns the original message object untouched", () => {
		const { registry, conn } = setup();
		const snapshot = makeSnapshot("conv-1", []);
		expect(registry.projectMessage(snapshot, conn)).toBe(snapshot);
	});

	it("keeps oversized legacy images inline instead of minting an unfetchable ref", () => {
		const { registry, conn, sent } = setup();
		const huge = `data:image/jpeg;base64,${"A".repeat(8 * 1024 * 1024 + 10)}`;
		const block: UiImageBlock = { type: "image", dataUrl: huge, mimeType: "image/jpeg" };
		const snapshot = makeSnapshot("conv-1", [block]);
		const projected = registry.projectMessage(snapshot, conn);
		const outBlock = (projected as Extract<ServerMessage, { type: "snapshot" }>).state.messages[0]
			.content[1] as UiImageBlock;
		expect(outBlock.imageRef).toBeUndefined();
		expect(outBlock.dataUrl).toBe(huge);
		expect(conn.refs.size).toBe(0);
		expect(sent).toHaveLength(0);
	});

	it("chunks data URLs above the single-frame safety threshold", async () => {
		const { registry, conn, sent } = setup();
		const large = `data:image/jpeg;base64,${"A".repeat(1_600_000)}`;
		const block: UiImageBlock = { type: "image", dataUrl: large, mimeType: "image/jpeg" };
		const snap = registry.projectMessage(makeSnapshot("conv-1", [block]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const ref = (snap.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		registry.requestImage(conn, 11, ref);
		const first = sent.find((m) => m.type === "image_data") as Extract<ServerMessage, { type: "image_data" }>;
		expect(first.dataUrl).toBeUndefined();
		expect(first.chunkIndex).toBe(0);
		expect(first.chunkCount).toBe(5);
		expect((first.data ?? "").length).toBeLessThanOrEqual(400_000);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const chunks = sent.filter(
			(m): m is Extract<ServerMessage, { type: "image_data" }> => m.type === "image_data" && m.requestId === 11,
		);
		expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2, 3, 4]);
		expect(chunks.map((c) => c.data ?? "").join("")).toBe(large);
	});

	it("throttles chunked image frames on send completion and bufferedAmount", async () => {
		const registry = new ImageRefRegistry();
		const conn = registry.createConnection();
		registry.configure(conn, "flow", true);
		const sent: Array<{ msg: Extract<ServerMessage, { type: "image_data" }>; done: (ok: boolean) => void }> = [];
		conn.bufferedAmount = () => 0;
		conn.send = (msg, onSent) => {
			sent.push({ msg: msg as Extract<ServerMessage, { type: "image_data" }>, done: onSent ?? (() => {}) });
		};
		const large = `data:image/jpeg;base64,${"A".repeat(1_600_000)}`;
		const snap = registry.projectMessage(makeSnapshot("conv-1", [{ type: "image", dataUrl: large }]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const ref = (snap.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		registry.requestImage(conn, 60, ref);
		expect(sent).toHaveLength(1);
		// Callback completion advances to the next chunk (after a timer tick).
		sent[0].done(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(sent).toHaveLength(2);
		// High socket backlog blocks the next frame even after send callback.
		conn.bufferedAmount = () => 2 * 1024 * 1024;
		sent[1].done(true);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(sent).toHaveLength(2);
		// Once drained, the next frame is scheduled.
		conn.bufferedAmount = () => 0;
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(sent).toHaveLength(3);
		registry.revokeConnection(conn);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(sent.filter((entry) => entry.msg.type === "image_data")).toHaveLength(3);
	});

	it("bounds pending queue and reports explicit busy errors", () => {
		const { registry, conn, sent } = setup();
		const large = `data:image/jpeg;base64,${"A".repeat(1_600_000)}`;
		const snap = registry.projectMessage(makeSnapshot("conv-1", [{ type: "image", dataUrl: large }]), conn) as Extract<
			ServerMessage,
			{ type: "snapshot" }
		>;
		const ref = (snap.state.messages[0].content[1] as UiImageBlock).imageRef as string;
		for (let i = 0; i < 16; i++) registry.requestImage(conn, 100 + i, ref);
		registry.requestImage(conn, 200, ref);
		expect(sent.find((m) => m.type === "image_error" && m.requestId === 200)).toMatchObject({ code: "busy" });
		registry.closeConnection(conn);
	});
});
