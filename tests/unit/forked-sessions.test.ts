import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { ClientSession, createPersistedForkedSessionManager } from "../../server/agent-service.js";

function sessionInfo(path: string, id: string, modified: number, parentSessionPath?: string) {
	return {
		path,
		id,
		cwd: resolve(path, ".."),
		name: id,
		created: new Date(0),
		modified: new Date(modified),
		messageCount: 1,
		firstMessage: id,
		allMessagesText: id,
		...(parentSessionPath ? { parentSessionPath } : {}),
	};
}

function listVisible(rows: ReturnType<typeof sessionInfo>[], archives = new Set<string>(), current?: string): string[] {
	const client: ClientSession = Object.assign(Object.create(ClientSession.prototype), {
		activeId: current ? "active" : undefined,
		convs: current ? new Map([["active", { session: { sessionFile: current } }]]) : new Map(),
	});
	return client["listSessions"](rows, archives, new Map()).map((s) => s.path);
}

describe("派生分支会话历史", () => {
	it("保留所有分支父会话与子会话，并继续遵守归档过滤", () => {
		const root = resolve("fork-fixture");
		const a = sessionInfo(resolve(root, "A"), "A", 1000);
		const b = sessionInfo(resolve(root, "B"), "B", 2000, a.path);
		const c = sessionInfo(resolve(root, "C"), "C", 3000, b.path);
		const d = sessionInfo(resolve(root, "D"), "D", 4000, a.path);
		const rows = [a, b, c, d];
		expect(listVisible(rows)).toEqual([d.path, c.path, b.path, a.path]);
		expect(listVisible(rows, new Set([resolve(b.path)]))).toEqual([d.path, c.path, a.path]);
	});

	it("第一条助手消息之前派生时保留第一条用户消息、父会话信息并延迟落盘", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pi-fork-test-"));
		const cwd = join(tmp, "workspace");
		const sessionDir = join(tmp, "sessions");
		try {
			const original = SessionManager.create(cwd, sessionDir);
			const userId = original.appendMessage({
				role: "user",
				content: [{ type: "text", text: "第一问" }],
				timestamp: Date.now(),
			} as never);
			original.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "旧回答" }],
				timestamp: Date.now(),
			} as never);
			const originalPath = original.getSessionFile()!;
			expect(existsSync(originalPath)).toBe(true);

			const forked = createPersistedForkedSessionManager(cwd, sessionDir, originalPath, userId);
			const forkedPath = forked.getSessionFile()!;
			// 分支尚无助手消息：SDK 延迟落盘，但上下文与父会话信息已在 Manager 内保留。
			expect(existsSync(forkedPath)).toBe(false);
			expect(forked.getHeader()?.parentSession).toBe(originalPath);
			const branchTexts = forked.buildSessionContext().messages.map((m) => {
				const content = (m as { content: { text?: string }[] }).content;
				return content[0]?.text;
			});
			expect(branchTexts).toEqual(["第一问"]);
			forked.appendSessionInfo("分支标题");

			// 首次助手回复后落盘：上下文不丢，标题与父会话来源都在。
			forked.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "新回答" }],
				timestamp: Date.now(),
			} as never);
			expect(existsSync(forkedPath)).toBe(true);
			const reopened = SessionManager.open(forkedPath, sessionDir);
			expect(reopened.getHeader()?.parentSession).toBe(originalPath);
			expect(reopened.getSessionName()).toBe("分支标题");
			expect(
				reopened.buildSessionContext().messages.map((m) => {
					const content = (m as { content: { text?: string }[] }).content;
					return content[0]?.text;
				}),
			).toEqual(["第一问", "新回答"]);

			// 原会话内容不被分支修改。
			const originalReloaded = SessionManager.open(originalPath, sessionDir);
			expect(
				originalReloaded.buildSessionContext().messages.map((m) => {
					const content = (m as { content: { text?: string }[] }).content;
					return content[0]?.text;
				}),
			).toEqual(["第一问", "旧回答"]);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("第一条用户消息之前派生会创建空分支并保留父会话信息", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pi-fork-empty-test-"));
		const cwd = join(tmp, "workspace");
		const sessionDir = join(tmp, "sessions");
		try {
			const original = SessionManager.create(cwd, sessionDir);
			original.appendMessage({
				role: "user",
				content: [{ type: "text", text: "原始问题" }],
				timestamp: Date.now(),
			} as never);
			const originalPath = original.getSessionFile()!;

			const empty = createPersistedForkedSessionManager(cwd, sessionDir, originalPath, null);
			const emptyPath = empty.getSessionFile()!;
			expect(existsSync(emptyPath)).toBe(false);
			expect(empty.getHeader()?.parentSession).toBe(originalPath);
			expect(empty.buildSessionContext().messages).toEqual([]);
			empty.appendSessionInfo("空分支");

			empty.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "首答" }],
				timestamp: Date.now(),
			} as never);
			expect(existsSync(emptyPath)).toBe(true);
			const reopened = SessionManager.open(emptyPath, sessionDir);
			expect(reopened.getHeader()?.parentSession).toBe(originalPath);
			expect(reopened.getSessionName()).toBe("空分支");
			expect(reopened.buildSessionContext().messages).toHaveLength(1);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
