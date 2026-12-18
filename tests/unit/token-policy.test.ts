import { describe, it, expect } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { addExtra, trackExtra, projectHistory, TaskMeter, codingTools } from "../../server/token-policy.js";
import type { AgentMessage } from "../../server/context-budget.js";

const user = { role: "user", content: "test" } as AgentMessage;
const log = "normal line of log output\n".repeat(300) + "warning: keep this line\n" + "normal\n".repeat(100);
const call = (id: string, path = "a") =>
	({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
	}) as unknown as AgentMessage;
const output = (id: string, toolName = "read", text = log, isError = false) =>
	({ role: "toolResult", toolName, toolCallId: id, content: [{ type: "text", text }], isError }) as AgentMessage;

describe("request projections", () => {
	it("keeps the original, errors, pictures, code and user text intact", () => {
		const m = [
			user,
			output("1", "bash"),
			output("2"),
			output("3", "bash", log, true),
			{ role: "toolResult", toolName: "read", content: [{ type: "image", data: "A" }] } as AgentMessage,
		];
		const copy = structuredClone(m);
		const result = projectHistory(m, { compactOutput: true }, 100000);
		expect(result.savedChars).toBeGreaterThan(4000);
		expect(JSON.stringify(result.messages[1])).toContain("warning: keep this line");
		expect(result.messages.slice(2)).toEqual(m.slice(2));
		expect(m).toEqual(copy);
		expect(projectHistory(m, {}, 1).messages).toBe(m);
	});
	it("references only identical, still-visible results of matching calls in the same user turn", () => {
		const m = [
			user,
			call("1"),
			output("1"),
			call("2", "b"),
			output("2"),
			call("3"),
			output("3"),
			call("4"),
			output("4", "read", log + "\nchanged"),
			user,
			call("5"),
			output("5"),
		];
		const result = projectHistory(m, { compactOutput: true }, 0);
		expect(JSON.stringify(result.messages[6])).toContain("call 1 above");
		expect(result.messages.filter((msg, i) => msg !== m[i])).toHaveLength(1);
	});
	it("uses one visible anchor for small file changes and falls back for moved lines", () => {
		const m = [
			user,
			call("full"),
			output("full"),
			call("delta"),
			output("delta", "read", log.replace("warning", "updated")),
			call("more"),
			output("more", "read", log + "\nnew line"),
		];
		const p = projectHistory(m, { compactOutput: true }, 0);
		expect(JSON.stringify(p.messages[4])).toContain("301: updated");
		expect(p.messages[6]).toBe(m[6]);
	});
	it("prunes at pressure only, protecting two recent turns, failures and reasoning", () => {
		const m = [
			user,
			output("1"),
			output("2", "bash", log, true),
			{ role: "assistant", content: [{ type: "thinking", thinking: log }] } as AgentMessage,
			user,
			output("3"),
			user,
			output("4"),
		];
		const policy = { pruneHistory: true };
		expect(projectHistory(m, policy, 1000000).messages).toBe(m);
		const r = projectHistory(m, policy, 1000);
		expect(r.savedChars).toBeGreaterThan(0);
		expect(r.messages.slice(2)).toEqual(m.slice(2));
		expect(projectHistory(r.messages, policy, 1000).messages).toBe(r.messages);
	});
	it("never widens the tool set or filters explicit advanced tasks", () => {
		const all = ["read", "plugin", "delegate_task", "schedule_task", "browser_page"];
		expect(codingTools("fix code", all)).toEqual(["read", "plugin"]);
		for (const p of ["修复浏览器页面", "并行测试", "full tools test", "hello"])
			expect(codingTools(p, all)).toEqual(all);
	});
	it("keeps auxiliary usage separate from the parent budget and subsequent tasks", () => {
		const meter = new TaskMeter();
		let listener: (e: unknown) => void = () => {};
		const session = {
			subscribe: (fn: typeof listener) => {
				listener = fn;
				return () => {
					listener = () => {};
				};
			},
		} as unknown as AgentSession;
		meter.observe(user, session);
		const task = meter.usage;
		const stop = trackExtra(task, session, "review");
		const usage = { totalTokens: 44, cost: { total: 0.1 } };
		const event = { type: "message_end", message: { role: "assistant", usage } };
		addExtra(task, "compaction", usage);
		expect(meter.overBudget(10)).toBe(false);
		meter.observe(user, session);
		listener(event);
		stop();
		listener(event);
		expect(task.extra).toEqual({ compaction: { tokens: 44, cost: 0.1 }, review: { tokens: 44, cost: 0.1 } });
		expect(meter.usage.extra).toBeUndefined();
	});
	it("meters reset per user, ignore cached reads for budgets and warn once per streak", () => {
		const t = new TaskMeter(),
			session = { agent: { state: { tools: [] } } } as unknown as AgentSession;
		t.observe(user, session);
		t.observe(
			{ ...call("a"), usage: { input: 10, output: 4, cacheRead: 2000, cacheWrite: 5 } } as AgentMessage,
			session,
		);
		expect(t.overBudget(20)).toBe(false);
		expect(t.overBudget(19)).toBe(true);
		for (let i = 0; i < 4; i++) expect(!!t.observe(output(String(i)), session)).toBe(i === 2);
		t.observe(user, session);
		expect(t.usage.calls).toBe(0);
		expect(t.overBudget(1)).toBe(false);
	});
});
