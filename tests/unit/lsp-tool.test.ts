import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	checkLspAvailability,
	lspProbeCount,
	resetLspProbeCount,
	makeLspTool,
	LSP_TOOL_NAME,
	globalLspPool,
	LspClient,
} from "../../server/lsp-tool.js";

describe("Native LSP Tool", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "lsp-tool-test-"));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {}
	});

	afterAll(async () => {
		await globalLspPool.shutdownAll();
	});

	function makeBin(dir: string, name: string): string {
		mkdirSync(dir, { recursive: true });
		const file = join(dir, process.platform === "win32" ? `${name}.cmd` : name);
		writeFileSync(file, "", { mode: 0o755 });
		try {
			chmodSync(file, 0o755);
		} catch {}
		return file;
	}

	it("按项目分别检测，结果不缓存：安装/卸载立即生效", async () => {
		const emptyPath = join(tempDir, "empty-path");
		mkdirSync(emptyPath, { recursive: true });
		vi.stubEnv("PATH", emptyPath);
		const projectA = join(tempDir, "project-a");
		const projectB = join(tempDir, "project-b");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
		expect(await checkLspAvailability(projectB)).toBe("missing");
		const local = join(projectA, "node_modules", ".bin");
		const tool = makeBin(local, "vtsls");
		expect(await checkLspAvailability(projectA)).toBe("available");
		expect(await checkLspAvailability(projectB)).toBe("missing");
		rmSync(tool);
		expect(await checkLspAvailability(projectA)).toBe("missing");
		makeBin(local, "vtsls");
		expect(await checkLspAvailability(projectA)).toBe("available");
	});

	it("PATH 含空格、同名目录不算程序、POSIX 要求可执行位", async () => {
		const binDir = join(tempDir, "bin with spaces");
		mkdirSync(binDir, { recursive: true });
		vi.stubEnv("PATH", binDir);
		const project = join(tempDir, "project");
		mkdirSync(project, { recursive: true });
		expect(await checkLspAvailability(project)).toBe("missing");
		// 同名目录不能当作可执行程序
		mkdirSync(join(binDir, "clangd"), { recursive: true });
		expect(await checkLspAvailability(project)).toBe("missing");
		rmSync(join(binDir, "clangd"), { recursive: true, force: true });
		if (process.platform === "win32") {
			makeBin(binDir, "clangd");
			expect(await checkLspAvailability(project)).toBe("available");
		} else {
			const plain = join(binDir, "clangd");
			writeFileSync(plain, "", { mode: 0o644 });
			chmodSync(plain, 0o644);
			expect(await checkLspAvailability(project)).toBe("missing");
			chmodSync(plain, 0o755);
			expect(await checkLspAvailability(project)).toBe("available");
		}
	});

	it("同项目并发检查复用同一个进行中 Promise；超时返回 error 且不缓存", async () => {
		const emptyPath = join(tempDir, "empty-path");
		mkdirSync(emptyPath, { recursive: true });
		vi.stubEnv("PATH", emptyPath);
		const project = join(tempDir, "project");
		mkdirSync(project, { recursive: true });
		resetLspProbeCount();
		const p1 = checkLspAvailability(project);
		const p2 = checkLspAvailability(project);
		expect(p2).toBe(p1);
		expect(await p1).toBe("missing");
		expect(lspProbeCount()).toBeGreaterThan(0);
		const p3 = checkLspAvailability(project);
		expect(p3).not.toBe(p1);
		expect(await p3).toBe("missing");
		// 超时（deadline 已过）→ error
		expect(await checkLspAvailability(project, -1)).toBe("error");
		// 空目录快速失败为 error，不发起任何探测
		resetLspProbeCount();
		expect(await checkLspAvailability("")).toBe("error");
		expect(lspProbeCount()).toBe(0);
	});

	it("exports proper tool definition", () => {
		const tool = makeLspTool({ cwd: tempDir, ownerId: "test-owner" });
		expect(tool.name).toBe(LSP_TOOL_NAME);
		const actionProps = tool.parameters.properties.action as any;
		const actions = actionProps.enum || actionProps.anyOf?.map((x: any) => x.const);
		expect(actions).toContain("definition");
		expect(actions).toContain("references");
		expect(actions).toContain("hover");
		expect(actions).toContain("diagnostics");
	});

	it("returns error cleanly for non-existent file", async () => {
		const tool = makeLspTool({ cwd: tempDir });
		const exec = tool.execute as unknown as (
			_id: string,
			p: any,
		) => Promise<{
			content: Array<{ type: "text"; text: string }>;
			details: any;
		}>;
		const res = await exec("call-1", {
			action: "definition",
			path: "does_not_exist.ts",
			line: 1,
			character: 1,
		});

		expect(res.details.ok).toBe(false);
		expect(res.content[0].text).toContain("File not found");
	});

	it("returns informative error when file type has no LSP mapping", async () => {
		const tool = makeLspTool({ cwd: tempDir });
		const exec = tool.execute as unknown as (
			_id: string,
			p: any,
		) => Promise<{
			content: Array<{ type: "text"; text: string }>;
			details: any;
		}>;
		const filePath = "data.xyz";
		writeFileSync(join(tempDir, filePath), "some data");

		const res = await exec("call-2", {
			action: "definition",
			path: filePath,
			line: 1,
		});

		expect(res.details.ok).toBe(false);
		expect(res.content[0].text).toContain("No language server mapping");
	});

	it("speaks JSON-RPC 2.0 with a mock language server process", async () => {
		// 编写一个极简的标准 mock LSP 进程脚本，测试完整的协议与传输编解码
		const mockServerScript = join(tempDir, "mock-lsp-server.mjs");
		const mockCode = `
import { createInterface } from "readline";

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");
    if (headerEnd === -1) break;
    const header = buffer.slice(0, headerEnd).toString("utf8");
    const lenMatch = header.match(/Content-Length:\\s*(\\d+)/i);
    if (!lenMatch) {
      buffer = buffer.slice(headerEnd + 4);
      continue;
    }
    const len = parseInt(lenMatch[1], 10);
    if (buffer.length < headerEnd + 4 + len) break;
    const body = JSON.parse(buffer.slice(headerEnd + 4, headerEnd + 4 + len).toString("utf8"));
    buffer = buffer.slice(headerEnd + 4 + len);

    handleMessage(body);
  }
});

function send(msg) {
  const payload = JSON.stringify(msg);
  const wire = \`Content-Length: \${Buffer.byteLength(payload, "utf8")}\\r\\n\\r\\n\${payload}\`;
  process.stdout.write(wire);
}

function handleMessage(msg) {
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
  } else if (msg.method === "textDocument/definition") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [{
        uri: msg.params.textDocument.uri,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } }
      }]
    });
  } else if (msg.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        contents: { kind: "markdown", value: "*(mock)* **function greet(name: string): void**" }
      }
    });
  } else if (msg.method === "textDocument/references") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        { uri: msg.params.textDocument.uri, range: { start: { line: 5, character: 2 }, end: { line: 5, character: 7 } } }
      ]
    });
  } else if (msg.method === "textDocument/didOpen") {
    // 模拟推送诊断
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri: msg.params.textDocument.uri,
        diagnostics: [
          {
            range: { start: { line: 1, character: 4 }, end: { line: 1, character: 10 } },
            severity: 1,
            message: "Mock type error: Cannot find name 'foo'",
            code: 2304
          }
        ]
      }
    });
  }
}
`;
		writeFileSync(mockServerScript, mockCode);

		const client = new LspClient(tempDir, "mock", process.execPath, [mockServerScript], "typescript", () => {});
		await client.start();

		const testFile = join(tempDir, "test.ts");
		writeFileSync(testFile, "const x = 1;\nfoo();\n");
		const uri = await client.syncDocument(testFile);

		// 1. Definition
		const defRes = await client.request("textDocument/definition", {
			textDocument: { uri },
			position: { line: 0, character: 6 },
		});
		expect(Array.isArray(defRes)).toBe(true);
		expect(defRes[0].range.start.line).toBe(0);

		// 2. Hover
		const hoverRes = await client.request("textDocument/hover", {
			textDocument: { uri },
			position: { line: 0, character: 6 },
		});
		expect(hoverRes.contents.value).toContain("function greet");

		// 3. References
		const refRes = await client.request("textDocument/references", {
			textDocument: { uri },
			position: { line: 0, character: 6 },
			context: { includeDeclaration: true },
		});
		expect(refRes.length).toBe(1);
		expect(refRes[0].range.start.line).toBe(5);

		// 4. Diagnostics (via publishDiagnostics notification)
		await new Promise((r) => setTimeout(r, 80));
		const diags = client.getDiagnostics(uri);
		expect(diags.length).toBe(1);
		expect(diags[0].message).toContain("Mock type error");
		expect(diags[0].code).toBe(2304);

		await client.shutdown();
	});

	it("returns error cleanly when path attempts traversal outside workspace", async () => {
		const tool = makeLspTool({ cwd: tempDir });
		const exec = tool.execute as unknown as (
			_id: string,
			p: any,
		) => Promise<{
			content: Array<{ type: "text"; text: string }>;
			details: any;
		}>;

		const res = await exec("call-traversal", {
			action: "definition",
			path: "../outside.ts",
			line: 1,
		});

		expect(res.details.ok).toBe(false);
		expect(res.content[0].text).toContain("Path traversal denied");
	});

	it("缺少依赖报错后可重试安装；同项目并发调用只启动一次", async () => {
		const noPath = join(tempDir, "nopath");
		mkdirSync(noPath, { recursive: true });
		vi.stubEnv("PATH", noPath);
		const project = join(tempDir, "proj");
		mkdirSync(project, { recursive: true });
		const first = await globalLspPool.getClient(project, "a.ts");
		expect("error" in first).toBe(true);
		if ("error" in first) expect(first.error).toContain("not found");

		const mockScript = join(tempDir, "mock-lsp.mjs");
		const counter = join(tempDir, "starts.txt");
		writeFileSync(
			mockScript,
			`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "start\\n");
let buffer = Buffer.alloc(0);
function send(msg) {
	const p = JSON.stringify(msg);
	process.stdout.write(\`Content-Length: \${Buffer.byteLength(p, "utf8")}\\r\\n\\r\\n\${p}\`);
}
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const i = buffer.indexOf("\\r\\n\\r\\n");
		if (i < 0) break;
		const m = buffer.slice(0, i).toString().match(/Content-Length:\\s*(\\d+)/i);
		const len = parseInt(m[1], 10);
		if (buffer.length < i + 4 + len) break;
		const body = JSON.parse(buffer.slice(i + 4, i + 4 + len));
		buffer = buffer.slice(i + 4 + len);
		if (body.method === "initialize") send({ jsonrpc: "2.0", id: body.id, result: { capabilities: {} } });
		else if (body.method === "shutdown") send({ jsonrpc: "2.0", id: body.id, result: null });
		else if (body.method && body.id !== undefined) send({ jsonrpc: "2.0", id: body.id, result: null });
	}
});
`,
		);
		const binDir = join(project, "node_modules", ".bin");
		mkdirSync(binDir, { recursive: true });
		if (process.platform === "win32") {
			writeFileSync(
				join(binDir, "typescript-language-server.cmd"),
				`@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`,
			);
		} else {
			const shim = join(binDir, "typescript-language-server");
			writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { mode: 0o755 });
			chmodSync(shim, 0o755);
		}

		// 首次失败后安装模拟依赖，再次调用成功（失败分支也清理了 inFlight）
		const [r1, r2] = await Promise.all([
			globalLspPool.getClient(project, "a.ts"),
			globalLspPool.getClient(project, "a.ts"),
		]);
		expect("client" in r1).toBe(true);
		expect("client" in r2).toBe(true);
		if ("client" in r1 && "client" in r2) expect(r1.client).toBe(r2.client);
		expect(readFileSync(counter, "utf8").trim().split(/\r?\n/)).toHaveLength(1);
		if ("client" in r1) await r1.client.shutdown();
	});

	it("handles shutdown cleanly and rejects requests when pool is shutting down", async () => {
		await globalLspPool.shutdownAll();
		const res = await globalLspPool.getClient(tempDir, "test.ts");
		expect("error" in res).toBe(true);
		if ("error" in res) {
			expect(res.error).toContain("shutting down");
		}
	});
});
