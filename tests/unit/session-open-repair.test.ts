import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientSession } from "../../server/agent-service.js";
import { COMPACTION_PENDING_TYPE } from "../../server/compaction-markers.js";

const header = JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp" });
const entry = (id: string, parentId: string | null, message: unknown) =>
	JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message });
const assistantCall = (id: string) => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name: "bash", arguments: {} }],
});
const pending = (id: string, parentId: string | null) =>
	JSON.stringify({ type: "custom", id, parentId, timestamp: "t", customType: COMPACTION_PENDING_TYPE, data: {} });

function makeCtx() {
	const notices: Array<{ type: string; level?: string; text?: string }> = [];
	const ctx = Object.assign(Object.create(ClientSession.prototype), {
		emit: (msg: { type: string; level?: string; text?: string }) => notices.push(msg),
	});
	return { ctx, notices };
}

function repairBeforeOpen(ctx: unknown, file: string) {
	return Reflect.apply(ClientSession.prototype["repairTranscriptFileBeforeOpen"], ctx, [file]);
}

describe("repairTranscriptFileBeforeOpen 单扫描串联", () => {
	it("健康文件尾部悬空工具复用扫描结果补一次，重复打开不再追加也不重复提示", () => {
		const dir = mkdtempSync(join(tmpdir(), "open-repair-"));
		const file = join(dir, "s.jsonl");
		writeFileSync(file, [header, entry("m1", null, assistantCall("call-1"))].join("\n") + "\n", "utf8");
		const { ctx, notices } = makeCtx();

		expect(repairBeforeOpen(ctx, file)).toBeNull();
		expect(notices).toHaveLength(1);
		expect(notices[0].text).toContain("1 个无结果的工具调用");
		const healed = readFileSync(file, "utf8");
		expect(healed.match(/synthetic-tool-result/g)?.length).toBe(1);

		expect(repairBeforeOpen(ctx, file)).toBeNull();
		expect(notices).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe(healed);
	});

	it("原有修复已改写文件时不再基于旧记录追加尾部合成结果", () => {
		const dir = mkdtempSync(join(tmpdir(), "open-repair-"));
		const file = join(dir, "s.jsonl");
		const raw = [header, pending("p1", null), entry("m1", "p1", assistantCall("call-1"))].join("\n") + "\n";
		writeFileSync(file, raw, "utf8");
		const { ctx, notices } = makeCtx();

		const repair = repairBeforeOpen(ctx, file) as { changed?: boolean; removedPending?: number } | null;
		expect(repair?.changed).toBe(true);
		expect(repair?.removedPending).toBe(1);
		expect(notices.some((n) => n.text?.includes("压缩上下文"))).toBe(true);
		expect(readFileSync(file, "utf8").includes("synthetic-tool-result")).toBe(false);

		// 下一轮打开时已健康，才按正常尾部修复流程补写。
		expect(repairBeforeOpen(ctx, file)).toBeNull();
		expect(readFileSync(file, "utf8").match(/synthetic-tool-result/g)?.length).toBe(1);
	});

	it("文件不可读时安全回退，不抛错也不伪造追加", () => {
		const dir = mkdtempSync(join(tmpdir(), "open-repair-"));
		const missing = join(dir, "missing.jsonl");
		const { ctx, notices } = makeCtx();
		expect(repairBeforeOpen(ctx, missing)).toBeNull();
		expect(notices).toEqual([]);
	});
});

describe("noticeInterruptedCompaction 幂等", () => {
	it("残留 pending 只提示一次并移除标记", () => {
		const dir = mkdtempSync(join(tmpdir(), "open-repair-"));
		const file = join(dir, "s.jsonl");
		writeFileSync(file, [header, pending("p1", null)].join("\n") + "\n", "utf8");
		const { ctx, notices } = makeCtx();
		const conv = { session: { sessionFile: file } };
		Reflect.apply(ClientSession.prototype["noticeInterruptedCompaction"], ctx, [conv]);
		expect(notices).toHaveLength(1);
		expect(notices[0].text).toContain("压缩上下文");
		const cleaned = readFileSync(file, "utf8");
		expect(cleaned.includes("ccui/compaction-pending")).toBe(false);
		Reflect.apply(ClientSession.prototype["noticeInterruptedCompaction"], ctx, [conv]);
		expect(notices).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe(cleaned);
	});
});
