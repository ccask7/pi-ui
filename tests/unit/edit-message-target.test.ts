import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientSession } from "../../server/agent-service.js";

function makeContext() {
	const root = mkdtempSync(join(tmpdir(), "piweb-edit-target-"));
	const file = join(root, "s1.jsonl");
	const emit = vi.fn();
	const fork = vi.fn(async () => ({ cancelled: false }));
	const flushSnapshot = vi.fn();
	const prompt = vi.fn(async (..._args: unknown[]) => {});
	const session = {
		sessionId: "s1",
		sessionFile: file,
		model: undefined,
		modelRuntime: null,
		agent: { state: { model: null } },
		thinkingLevel: undefined,
		sessionManager: {
			buildContextEntries: () => [
				{
					id: "entry-1",
					type: "message",
					message: { role: "user", timestamp: 1000, content: "old question" },
				},
			],
		},
	};
	const conv = { id: "c1", cwd: root, sessionFile: file, session, runtime: { fork } };
	const ctx = Object.assign(Object.create(ClientSession.prototype), {
		activeId: "c1",
		clientId: "client-1",
		convs: new Map([["c1", conv]]),
		settingsSvc: {
			current: {
				visionBridgeEnabled: false,
				visionBridgeModel: null,
				visionBridgePromptMode: "append",
				visionBridgePrompt: "",
			},
		},
		quiesceBlocked: () => false,
		emit,
		flushSnapshot,
		getLang: () => "en",
		bindSession: async () => {},
		prompt,
	}) as unknown as Parameters<typeof ClientSession.prototype.editMessage.call>[0] & Record<string, unknown>;
	return {
		root,
		file,
		ctx,
		emit,
		fork,
		flushSnapshot,
		prompt,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

describe("edit_message target validation and attachment preflight", () => {
	it.each([
		["conversationId", { conversationId: "other-conv" }],
		["sessionId", { sessionId: "other-session" }],
		["sessionFile", { sessionFile: "/different/session.jsonl" }],
	])("rejects stale %s before forking or sending", async (_name, target) => {
		const { ctx, fork, emit, cleanup } = makeContext();
		try {
			await ClientSession.prototype.editMessage.call(
				ctx as never,
				"u-1000-1",
				"edited question",
				undefined,
				target as never,
			);
			expect(fork).not.toHaveBeenCalled();
			expect(emit).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "notice",
					level: "warning",
					text: expect.stringContaining("编辑重发已失效"),
				}),
			);
		} finally {
			cleanup();
		}
	});

	it("aborts before fork when any attachment fails validation", async () => {
		const { ctx, fork, emit, flushSnapshot, cleanup, file } = makeContext();
		try {
			await ClientSession.prototype.editMessage.call(
				ctx as never,
				"u-1000-1",
				"edited question",
				[{ path: "missing-image.png", mode: "reference" }],
				{
					conversationId: "c1",
					sessionId: "s1",
					sessionFile: file,
				},
			);
			expect(fork).not.toHaveBeenCalled();
			expect(flushSnapshot).toHaveBeenCalled();
			expect(emit).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "notice",
					level: "error",
					text: expect.stringContaining("附件无法恢复"),
				}),
			);
		} finally {
			cleanup();
		}
	});
});

it("validates and reuses prepared asides for a 2–5 MiB workspace path image without treating it as pasted >2MiB", async () => {
	const { ctx, fork, prompt, emit, file, cleanup, root } = makeContext();
	try {
		const png = Buffer.alloc(2_581_713);
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
		const img = join(root, "big.png");
		writeFileSync(img, png);
		await ClientSession.prototype.editMessage.call(
			ctx as never,
			"u-1000-1",
			"edited with path image",
			[{ path: "big.png", mode: "reference", name: "big.png", size: png.length }],
			{ conversationId: "c1", sessionId: "s1", sessionFile: file },
		);
		expect(fork).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledTimes(1);
		const asides = (prompt.mock.calls[0] as unknown[])[3] as Array<{
			message?: { content?: Array<{ type: string; data?: string }> };
		}>;
		expect(asides).toHaveLength(1);
		const content = asides[0].message?.content ?? [];
		expect(content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(content[0].data?.length ?? 0).toBeGreaterThan(2_000_000);
		expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
	} finally {
		cleanup();
	}
});
