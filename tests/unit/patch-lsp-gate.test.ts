/**
 * patch 工具的 LSP 诊断追加必须按所属运行实例实时门控：
 * diagnosticsEnabled() 返回 false（工具关闭或预设禁止）时跳过 getLiveLspDiagnostics，
 * 补丁本身照常成功；返回 true 时才追加诊断。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { diagMock } = vi.hoisted(() => ({ diagMock: vi.fn(async (_path: string, _cwd: string) => "DIAG-ERROR") }));
vi.mock("../../server/lsp-tool.js", () => ({
	getLiveLspDiagnostics: (path: string, cwd: string) => diagMock(path, cwd),
}));

import { computeFileHash } from "../../server/hashline-engine.js";
import { makePatchTool } from "../../server/patch-tool.js";

let tempDir: string;
beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "patch-lsp-gate-"));
	diagMock.mockClear();
});
afterEach(() => {
	try {
		rmSync(tempDir, { recursive: true, force: true });
	} catch {}
});

async function runPatch(diagnosticsEnabled?: () => boolean) {
	const initial = "const a = 1;\nconst b = 2;\n";
	writeFileSync(join(tempDir, "x.ts"), initial);
	const patch = `\n[x.ts#${computeFileHash(initial)}]\nPUT 1.=1:\n+const a = 3;\n`;
	const tool = makePatchTool({ cwd: tempDir, ownerId: "c1", diagnosticsEnabled });
	const exec = tool.execute as unknown as (
		id: string,
		p: { patch: string },
	) => Promise<{ content: { type: string; text: string }[]; details: { ok: boolean } }>;
	return exec("call-1", { patch });
}

describe("patch 工具 LSP 诊断门控", () => {
	it("所属会话禁用 LSP 时跳过诊断调用，补丁仍成功且不含诊断文本", async () => {
		const res = await runPatch(() => false);
		expect(res.details.ok).toBe(true);
		expect(diagMock).not.toHaveBeenCalled();
		expect(res.content[0].text).not.toContain("Live LSP diagnostics");
	});

	it("所属会话启用 LSP 时调用诊断并追加输出", async () => {
		const res = await runPatch(() => true);
		expect(res.details.ok).toBe(true);
		expect(diagMock).toHaveBeenCalledTimes(1);
		expect(res.content[0].text).toContain("Live LSP diagnostics");
		expect(res.content[0].text).toContain("DIAG-ERROR");
	});

	it("未注入回调时保持原有行为（调用诊断）", async () => {
		await runPatch(undefined);
		expect(diagMock).toHaveBeenCalledTimes(1);
	});
});
