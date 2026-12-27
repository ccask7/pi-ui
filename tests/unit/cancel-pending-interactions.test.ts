import { expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";

it("停止会话只取消本轮已有的问卷和审批，保留其他会话及通知期间新增的同类请求", () => {
	const entry = (conversationId: string) => ({ conversationId, resolve: vi.fn() });
	const question = entry("A");
	const approval = entry("A");
	const pendingQuestions = new Map([
		["q", question],
		["other", entry("B")],
	]);
	const pendingApprovals = new Map([
		["a", approval],
		["other", entry("B")],
	]);
	const client = {
		pendingQuestions,
		pendingApprovals,
		emit({ id }: { id: string }) {
			if (id === "q") pendingQuestions.set("new", entry("A"));
			if (id === "a") pendingApprovals.set("new", entry("A"));
		},
		emitConversations: vi.fn(),
		notifyCollabPending: vi.fn(),
	};
	Reflect.apply(ClientSession.prototype.cancelPendingInteractionsFor, client, ["A"]);
	expect(question.resolve).toHaveBeenCalledWith(null);
	expect(approval.resolve).toHaveBeenCalledWith(expect.objectContaining({ decision: "deny" }));
	expect([...pendingQuestions.keys()]).toEqual(["other", "new"]);
	expect([...pendingApprovals.keys()]).toEqual(["other", "new"]);
	expect(client.emitConversations).toHaveBeenCalledOnce();
	expect(client.notifyCollabPending).toHaveBeenCalledWith("A");
});
