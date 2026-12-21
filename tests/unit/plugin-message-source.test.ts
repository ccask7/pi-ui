import { describe, expect, it } from "vitest";
import { AgentService, ClientSession } from "../../server/agent-service.js";

describe("插件消息来源精确定位", () => {
	const message = {
		id: "m1",
		role: "user",
		content: [
			{ type: "text", text: "第一段" },
			{ type: "text", text: "第二段" },
		],
	};

	function makeClient() {
		return Object.assign(Object.create(ClientSession.prototype), {
			convs: new Map([
				["c1", { id: "c1", isEphemeral: false }],
				["tmp", { id: "tmp", isEphemeral: true }],
			]),
			messagesOf: () => [message],
		}) as ClientSession;
	}

	it("按 conversationId + messageId 读取本客户端消息，拒绝临时会话与未知对话", () => {
		const client = makeClient();
		expect(client.getConversationMessageForPlugins("c1", "m1")).toEqual({
			conversationId: "c1",
			messageId: "m1",
			role: "user",
			text: "第一段\n第二段",
		});
		expect(client.getConversationMessageForPlugins("c1", "missing")).toBeNull();
		expect(client.getConversationMessageForPlugins("c2", "m1")).toBeNull();
		expect(client.getConversationMessageForPlugins("tmp", "m1")).toBeNull();
	});

	it("缺少或未知 clientId 不回退到其他客户端或最近活跃会话", () => {
		const client = makeClient();
		const service = Object.assign(Object.create(AgentService.prototype), {
			clients: new Map([["client-a", client]]),
		}) as AgentService;
		expect(service.getConversationMessageForPlugins("c1", "m1", "client-a")).toEqual({
			conversationId: "c1",
			messageId: "m1",
			role: "user",
			text: "第一段\n第二段",
		});
		expect(service.getConversationMessageForPlugins("c1", "m1")).toBeNull();
		expect(service.getConversationMessageForPlugins("c1", "m1", "client-b")).toBeNull();
	});
});
