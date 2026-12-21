import { it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ClientSession } from "../../server/agent-service.js";
import { defaultDisabledAgentTools } from "../../server/tool-manager.js";
import { ClientStateStore } from "../../server/client-state.js";

it("runs the real SDK loop offline, restores tools and pauses at a tool boundary", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ccui-tokens-"));
	const agentDir = join(dir, "agent"),
		cwd = join(dir, "project");
	mkdirSync(agentDir);
	mkdirSync(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_WEB_DATA_DIR", dir);
	let cs: ClientSession | undefined;
	try {
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-model", cacheWarming: "off" }),
		);
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					mock: {
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:8999",
						apiKey: "mock",
						models: [{ id: "mock-model", name: "Mock", input: ["text"], contextWindow: 64000, maxTokens: 4096 }],
					},
				},
			}),
		);
		const store = new ClientStateStore(join(dir, "client-state.json"));
		cs = await ClientSession.create("test", cwd, store, { blank: true });
		const s = cs.session;
		expect(s.model?.provider).toBe("mock");
		const requests: string[][] = [];
		let nextTool = true;
		const payloads: string[] = [];
		s.agent.streamFunction = (model, context) => {
			requests.push(s.getActiveToolNames());
			payloads.push(JSON.stringify(context.messages));
			if (requests.length > 5) throw new Error("Unexpected extra request");
			const m = {
				role: "assistant",
				provider: model.provider,
				model: model.id,
				api: model.api,
				content: nextTool
					? [{ type: "toolCall", name: "read", id: "read" + requests.length, arguments: { path: "sample.txt" } }]
					: [{ type: "text", text: "ok" }],
				stopReason: nextTool ? "toolUse" : "stop",
				timestamp: Date.now(),
				usage: {
					input: 100,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 110,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			nextTool = requests.length === 2;
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "start", partial: m };
					yield { type: "done", message: m };
				},
				result: async () => m,
			} as unknown as ReturnType<typeof s.agent.streamFunction>;
		};
		// 本次迭代默认精简工具：本用例验证 smartTools 裁剪，先显式开启 delegate_task。
		await cs.setSettings({
			disabledAgentTools: defaultDisabledAgentTools().filter((n) => n !== "delegate_task"),
		});
		const all = s.getActiveToolNames();
		expect(all).toContain("delegate_task");
		writeFileSync(join(cwd, "sample.txt"), "sample".repeat(300));
		await cs.setSettings({ tokenPolicy: { smartTools: true } });
		await cs.setSettings({ tokenPolicy: { taskLimit: 10 } });
		expect(new ClientStateStore(join(dir, "client-state.json")).getSettings("second").tokenPolicy).toMatchObject({
			smartTools: true,
			taskLimit: 10,
		});
		await s.prompt("fix code");
		expect(requests[0]).not.toContain("delegate_task");
		expect(requests).toHaveLength(1);
		expect(cs["buildLightState"](1).stats.task).toMatchObject({ calls: 1, paused: true, input: 100 });
		expect(s.getActiveToolNames()).toEqual(all);
		await cs.setSettings({ tokenPolicy: { taskLimit: 0, compactOutput: true } });
		nextTool = true;
		await s.prompt("fix code with subagent");
		expect(requests[1]).toContain("delegate_task");
		expect(requests).toHaveLength(4);
		expect(payloads[3]).toContain("Same successful result as tool call read2");
		expect(JSON.stringify(s.messages)).not.toContain("Same successful result");
		expect(cs["buildLightState"](2).stats.task).toMatchObject({ calls: 3, paused: false, toolChars: { read: 3600 } });
	} finally {
		await cs?.dispose();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);
