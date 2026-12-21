/**
 * LSP 依赖检查的严格超时与异常分类（mock node:fs/promises）：
 *  - 超时由独立定时器保证，不等慢文件系统查询返回；超时后立即清理进行中任务以便重试；
 *  - 权限/IO 异常归为 error（不能误报 missing）；文件不存在归 missing；
 *  - POSIX 文件存在但无执行位视为不是候选（missing）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({ stat: vi.fn(), access: vi.fn() }));
vi.mock("node:fs/promises", () => ({
	stat: (...args: unknown[]) => mocks.stat(...args),
	access: (...args: unknown[]) => mocks.access(...args),
}));

import { checkLspAvailability } from "../../server/lsp-tool.js";

let tempDir: string;
afterEach(() => {
	vi.unstubAllEnvs();
	mocks.stat.mockReset();
	mocks.access.mockReset();
	try {
		rmSync(tempDir, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
});

function mkDir() {
	tempDir = mkdtempSync(join(tmpdir(), "lsp-avail-"));
	vi.stubEnv("PATH", "");
	return tempDir;
}

const errCode = (code: string) => Object.assign(new Error(code), { code });

describe("checkLspAvailability 超时与异常分类", () => {
	it("严格超时：慢查询按设定时限返回 error，并立即清理进行中任务以便重试", async () => {
		const dir = mkDir();
		mocks.stat.mockImplementation(
			() => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 200)),
		);
		const t0 = performance.now();
		const res = await checkLspAvailability(dir, 20);
		const elapsed = performance.now() - t0;
		expect(res).toBe("error");
		expect(elapsed).toBeLessThan(120);
		// 超时后 inFlight 已清理：立刻重试（此时 stat 快速返回 ENOENT）得到 missing
		mocks.stat.mockRejectedValue(errCode("ENOENT"));
		const retryStart = performance.now();
		expect(await checkLspAvailability(dir, 500)).toBe("missing");
		expect(performance.now() - retryStart).toBeLessThan(200);
		// 让被取消的后台查询自然收尾，避免悬挂定时器
		await new Promise((r) => setTimeout(r, 220));
	});

	it("权限/IO 异常归为 error，不误报 missing", async () => {
		const dir = mkDir();
		mocks.stat.mockRejectedValue(errCode("EACCES"));
		expect(await checkLspAvailability(dir, 500)).toBe("error");
		mocks.stat.mockReset();
		mocks.stat.mockRejectedValue(errCode("EIO"));
		expect(await checkLspAvailability(dir, 500)).toBe("error");
	});

	it("文件不存在（ENOENT/ENOTDIR）归为 missing", async () => {
		const dir = mkDir();
		mocks.stat.mockRejectedValue(errCode("ENOENT"));
		expect(await checkLspAvailability(dir, 500)).toBe("missing");
		mocks.stat.mockRejectedValue(errCode("ENOTDIR"));
		expect(await checkLspAvailability(dir, 500)).toBe("missing");
	});

	it("POSIX 上存在但无执行权限的文件不是候选（missing）", async () => {
		if (process.platform === "win32") return;
		const dir = mkDir();
		mocks.stat.mockResolvedValue({ isFile: () => true });
		mocks.access.mockRejectedValue(errCode("EACCES"));
		expect(await checkLspAvailability(dir, 500)).toBe("missing");
	});
});
