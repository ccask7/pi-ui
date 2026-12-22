import { describe, expect, it } from "vitest";
import { ClientSession } from "../../server/agent-service.js";

interface Ack {
	requestId: number;
	ok: boolean;
	kind: "session" | "conversation";
	target: string;
}

function makeContext() {
	const flushed: (Ack | null)[] = [];
	const context: Record<string, unknown> = {
		navigationSeq: 1,
		navigationChain: Promise.resolve(),
		lastSwitchAckRequestId: null as number | null,
		isLatestNavigation: ClientSession.prototype["isLatestNavigation"],
		enqueueNavigation: ClientSession.prototype["enqueueNavigation"],
		flushSwitchSnapshot: (_trace: unknown, ack?: Ack | null) => {
			flushed.push(ack ?? null);
			if (ack) context.lastSwitchAckRequestId = ack.requestId;
		},
	};
	return { context, flushed };
}

describe("navigation ack completion", () => {
	it("任务提前返回未发 ack 时由统一收尾补发失败确认", async () => {
		const { context, flushed } = makeContext();
		await Reflect.apply(ClientSession.prototype["runNavigation"], context, [
			1,
			7,
			"session",
			"full.jsonl",
			async () => {},
		]);
		expect(flushed).toEqual([{ requestId: 7, ok: false, kind: "session", target: "full.jsonl" }]);
	});

	it("任务内部已发送成功/失败 ack 时不再重复补发", async () => {
		const { context, flushed } = makeContext();
		await Reflect.apply(ClientSession.prototype["runNavigation"], context, [
			1,
			8,
			"session",
			"ok.jsonl",
			async () => {
				(context.flushSwitchSnapshot as (trace: unknown, ack: Ack) => void)(null, {
					requestId: 8,
					ok: true,
					kind: "session",
					target: "ok.jsonl",
				});
			},
		]);
		expect(flushed).toEqual([{ requestId: 8, ok: true, kind: "session", target: "ok.jsonl" }]);
	});

	it("任务抛异常时仍补发失败确认，然后继续传播异常", async () => {
		const { context, flushed } = makeContext();
		await expect(
			Reflect.apply(ClientSession.prototype["runNavigation"], context, [
				1,
				9,
				"conversation",
				"c9",
				async () => {
					throw new Error("boom");
				},
			]),
		).rejects.toThrow("boom");
		expect(flushed).toEqual([{ requestId: 9, ok: false, kind: "conversation", target: "c9" }]);
	});

	it("已被更新请求取代的过期任务不补发 ack", async () => {
		const { context, flushed } = makeContext();
		await Reflect.apply(ClientSession.prototype["runNavigation"], context, [
			1,
			10,
			"session",
			"stale.jsonl",
			async () => {
				context.navigationSeq = 2;
			},
		]);
		expect(flushed).toEqual([]);
	});
});
