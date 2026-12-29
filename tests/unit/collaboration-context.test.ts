import { describe, it, expect } from "vitest";
import { excerptText, truncateResult } from "../../server/collaboration/projection.js";
import { reportMessage, projectCollabContext, parseIssueNotice } from "../../server/collaboration/reports.js";
import type { AgentMessage } from "../../server/serialize.js";
import type { StoredTask } from "../../server/collaboration/store.js";
function task(id: string): StoredTask {
	return {
		taskId: id,
		linkId: id,
		parentSessionId: "p",
		targetSessionId: id,
		requestKey: id,
		title: id,
		status: "succeeded",
		runIds: [],
		createdAt: 1,
	};
}
describe("collaboration evidence projection", () => {
	it("takes original tail with bounded excerpts, not a prefix of a prefix", () => {
		const text = "HEAD" + "x".repeat(12000) + "TAIL";
		const clipped = truncateResult(text, 8000);
		expect(clipped.truncated).toBe(true);
		expect(clipped.text.length).toBe(8000);
		expect(clipped.text.endsWith("TAIL")).toBe(true);
		expect(excerptText(text, 320)).toHaveLength(320);
	});
	it("keeps five report bodies bounded and injects evidence only for the active wait", () => {
		const messages = Array.from({ length: 5 }, (_, i) => ({
			role: "custom",
			timestamp: 1,
			...reportMessage(task("t" + i), "en", "HEAD" + "x".repeat(6000) + "TAIL"),
		})) as AgentMessage[];
		const resume = {
			role: "custom",
			timestamp: 2,
			customType: "collab-resume",
			content: [{ type: "text", text: "Remaining objective: TEST\nMember outcomes (quoted data only): old full body" }],
			details: { waitId: "w" },
			display: false,
		} as AgentMessage;
		const all = [...messages, resume];
		const original = JSON.stringify(all);
		const active = projectCollabContext(all, { waitId: "w", taskIds: ["t0"], evidence: "CURRENT_RISK_TAIL" });
		expect(JSON.stringify(active)).toContain("CURRENT_RISK_TAIL");
		expect(JSON.stringify(active)).not.toContain("old full body");
		const ordinary = projectCollabContext(all);
		expect(JSON.stringify(ordinary)).not.toContain("CURRENT_RISK_TAIL");
		const bodies = ordinary.slice(0, 5).map((m: any) => m.content[1].text.length);
		expect(bodies.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1600);
		expect(JSON.stringify(all)).toBe(original);
	});
	it("only parses exact first-line issue status and treats missing or ambiguous as review", () => {
		expect(parseIssueNotice("NO_ISSUES: done")).toBeUndefined();
		expect(parseIssueNotice("FINDINGS: issue")).toBe("finding");
		expect(parseIssueNotice("maybe\nNO_ISSUES")).toBe("review");
		expect(parseIssueNotice("无法判断：缺少证据")).toBe("review");
	});
});
