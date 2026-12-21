import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	findDanglingToolCalls,
	findTrailingDanglingToolCalls,
	healDanglingToolCallFile,
} from "../../server/dangling-tools.js";

const assistantWithCalls = (ids: string[]) => ({
	role: "assistant",
	content: ids.map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })),
});

const toolResult = (id: string) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: [{ type: "text", text: "ok" }],
	isError: false,
	timestamp: Date.now(),
});

describe("findDanglingToolCalls", () => {
	it("healthy transcript has none", () => {
		const msgs = [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			assistantWithCalls(["a"]),
			toolResult("a"),
		];
		expect(findDanglingToolCalls(msgs)).toEqual([]);
	});

	it("trailing toolCall without result is dangling", () => {
		const msgs = [{ role: "user", content: [] }, assistantWithCalls(["a"]), toolResult("a"), assistantWithCalls(["b"])];
		expect(findDanglingToolCalls(msgs)).toEqual([{ toolCallId: "b", toolName: "bash" }]);
	});

	it("only the unmatched call is reported", () => {
		const msgs = [assistantWithCalls(["a", "b"]), toolResult("a")];
		expect(findDanglingToolCalls(msgs)).toEqual([{ toolCallId: "b", toolName: "bash" }]);
	});

	it("accepts SessionManager entries with { message } wrapper", () => {
		const entries = [
			{ type: "message", id: "1", parentId: null, message: assistantWithCalls(["x"]) },
			{ type: "message", id: "2", parentId: "1", message: { role: "user", content: [] } },
		];
		expect(findDanglingToolCalls(entries)).toEqual([{ toolCallId: "x", toolName: "bash" }]);
	});
});

describe("healDanglingToolCallFile", () => {
	it("appends one synthetic toolResult per dangling call, chained", () => {
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const header = JSON.stringify({ type: "session", id: "s1", cwd: "/tmp" });
		const a = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: assistantWithCalls(["call-1", "call-2"]),
		});
		writeFileSync(file, `${header}\n${a}\n`, "utf8");
		const n = healDanglingToolCallFile(file);
		expect(n).toBe(2);
		const lines = readFileSync(file, "utf8").trim().split("\n");
		expect(lines.length).toBe(4);
		const e1 = JSON.parse(lines[2]);
		const e2 = JSON.parse(lines[3]);
		expect(e1.message.role).toBe("toolResult");
		expect(e1.message.toolCallId).toBe("call-1");
		expect(e1.parentId).toBe("m1");
		expect(e2.parentId).toBe(e1.id);
		expect(e2.message.toolCallId).toBe("call-2");
		// healed file is clean on second pass
		expect(healDanglingToolCallFile(file)).toBe(0);
	});

	it("不会在无关消息之后追加历史悬空调用的结果", () => {
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const raw = [
			JSON.stringify({ type: "session", id: "s1" }),
			JSON.stringify({ type: "message", id: "m1", parentId: null, message: assistantWithCalls(["old-call"]) }),
			JSON.stringify({
				type: "message",
				id: "m2",
				parentId: "m1",
				message: { role: "user", content: [{ type: "text", text: "next topic" }] },
			}),
			JSON.stringify({
				type: "message",
				id: "m3",
				parentId: "m2",
				message: { role: "assistant", content: [{ type: "text", text: "plain answer" }] },
			}),
		].join("\n");
		writeFileSync(file, `${raw}\n`, "utf8");

		expect(findTrailingDanglingToolCalls([assistantWithCalls(["old-call"]), { role: "user", content: [] }])).toEqual(
			[],
		);
		expect(healDanglingToolCallFile(file)).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(`${raw}\n`);
	});

	it("healthy file is untouched", () => {
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const raw = [
			JSON.stringify({ type: "session", id: "s1" }),
			JSON.stringify({ type: "message", id: "m1", parentId: null, message: assistantWithCalls(["a"]) }),
			JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: toolResult("a") }),
		].join("\n");
		writeFileSync(file, `${raw}\n`, "utf8");
		expect(healDanglingToolCallFile(file)).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(`${raw}\n`);
	});
});

describe("healDanglingToolCallsFromScan 与单扫描复用", () => {
	const header = JSON.stringify({ type: "session", id: "s1", cwd: "/tmp" });
	const msgEntry = (id: string, parentId: string | null, message: unknown) =>
		JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message });

	it("复用已解析记录处理部分返回与尾部元数据，重复调用不重复追加", async () => {
		const { scanSessionTranscript } = await import("../../server/compaction-markers.js");
		const { healDanglingToolCallsFromScan } = await import("../../server/dangling-tools.js");
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const raw =
			[
				header,
				"{dirty",
				msgEntry("m1", null, assistantWithCalls(["call-1", "call-2"])),
				msgEntry("m2", "m1", toolResult("call-1")),
				JSON.stringify({ type: "custom", id: "meta1", parentId: "m2", timestamp: "t", customType: "x" }),
			].join("\n") + "\n";
		writeFileSync(file, raw, "utf8");
		const scan = scanSessionTranscript(raw);
		expect(scan.result.changed).toBe(false);
		expect(scan.lastId).toBe("meta1");
		expect(healDanglingToolCallsFromScan(file, raw, scan.entries, scan.lastId)).toBe(1);
		const lines = readFileSync(file, "utf8").trim().split("\n");
		const added = JSON.parse(lines.at(-1)!);
		expect(added.parentId).toBe("meta1");
		expect(added.message.toolCallId).toBe("call-2");
		expect(lines).toHaveLength(6);

		const nextRaw = readFileSync(file, "utf8");
		const nextScan = scanSessionTranscript(nextRaw);
		expect(healDanglingToolCallsFromScan(file, nextRaw, nextScan.entries, nextScan.lastId)).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(nextRaw);
	});

	it("检测到外部追加后重读并重新判断，不按旧 lastId 写入", async () => {
		const { scanSessionTranscript } = await import("../../server/compaction-markers.js");
		const { healDanglingToolCallsFromScan } = await import("../../server/dangling-tools.js");
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const raw = [header, msgEntry("m1", null, assistantWithCalls(["call-1"]))].join("\n") + "\n";
		writeFileSync(file, raw, "utf8");
		const scan = scanSessionTranscript(raw);
		// 外部写入一条用户消息：原尾部的悬空调用不再位于消息尾，不能补写。
		const external = raw + msgEntry("m2", "m1", { role: "user", content: [{ type: "text", text: "next" }] });
		writeFileSync(file, external, "utf8");
		expect(healDanglingToolCallsFromScan(file, raw, scan.entries, scan.lastId)).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(external);

		// 外部追加的是新的悬空调用：按新内容和新 lastId 位置补写。
		const file2 = join(dir, "s2.jsonl");
		const raw2 = [header, msgEntry("m1", null, assistantWithCalls(["old"]))].join("\n") + "\n";
		writeFileSync(file2, raw2, "utf8");
		const scan2 = scanSessionTranscript(raw2);
		const external2 = raw2 + msgEntry("m2", "m1", assistantWithCalls(["new"])) + "\n";
		writeFileSync(file2, external2, "utf8");
		expect(healDanglingToolCallsFromScan(file2, raw2, scan2.entries, scan2.lastId)).toBe(1);
		const lines = readFileSync(file2, "utf8").trim().split("\n");
		const added = JSON.parse(lines.at(-1)!);
		expect(added.parentId).toBe("m2");
		expect(added.message.toolCallId).toBe("new");
	});
});

describe("分支感知与末尾换行边界", () => {
	it("废弃分支上的悬空调用不会补写到当前分支", () => {
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const header = JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp" });
		const main = JSON.stringify({
			type: "message",
			id: "m-main",
			parentId: null,
			timestamp: "t",
			message: { role: "assistant", content: [{ type: "text", text: "main answer" }] },
		});
		const abandoned = JSON.stringify({
			type: "message",
			id: "m-abandoned",
			parentId: "m-main",
			timestamp: "t",
			message: assistantWithCalls(["abandoned-call"]),
		});
		// 当前叶节点是挂在主线上的元数据；废弃分支消息物理位置在它前面。
		const currentMeta = JSON.stringify({
			type: "custom",
			id: "meta-current",
			parentId: "m-main",
			timestamp: "t",
			customType: "session-info",
			data: {},
		});
		const raw = [header, main, abandoned, currentMeta].join("\n") + "\n";
		writeFileSync(file, raw, "utf8");
		const entries = raw
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(findTrailingDanglingToolCalls(entries)).toEqual([]);
		expect(healDanglingToolCallFile(file)).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(raw);
	});

	it("文件末尾没有换行时先补换行再追加，保持每行都是合法 JSONL", () => {
		const dir = mkdtempSync(join(tmpdir(), "dangling-"));
		const file = join(dir, "s.jsonl");
		const header = JSON.stringify({ type: "session", id: "s1", cwd: "/tmp" });
		const assistant = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "t",
			message: assistantWithCalls(["call-1"]),
		});
		// 故意不带末尾换行。
		writeFileSync(file, `${header}\n${assistant}`, "utf8");
		expect(healDanglingToolCallFile(file)).toBe(1);
		const raw = readFileSync(file, "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		const lines = raw.split("\n").filter(Boolean);
		expect(lines).toHaveLength(3);
		for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
		const added = JSON.parse(lines[2]);
		expect(added.parentId).toBe("m1");
		expect(added.message.toolCallId).toBe("call-1");
	});
});
