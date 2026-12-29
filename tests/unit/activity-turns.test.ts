import { describe, expect, it } from "vitest";
import type { UiMessage } from "../../web/src/types.js";
import { collectTurnActivities, isStageAssistantMessage } from "../../web/src/activity-turns.js";

function message(id: string, role: string, content: UiMessage["content"], timestamp = 1000): UiMessage {
	return { id, role, content, timestamp };
}

describe("按用户回合聚合工作记录", () => {
	it("同一轮多条助手消息共享一个分组并保持步骤顺序", () => {
		const messages = [
			message("u1", "user", [{ type: "text", text: "任务" }]),
			message(
				"a1",
				"assistant",
				[
					{ type: "thinking", thinking: "先检查" },
					{ type: "toolCall", id: "t1", name: "read", arguments: {} },
				],
				2000,
			),
			message("r1", "toolResult", [{ type: "text", text: "结果" }], 3000),
			message(
				"a2",
				"assistant",
				[
					{ type: "text", text: "继续处理" },
					{ type: "toolCall", id: "t2", name: "edit", arguments: {} },
				],
				4000,
			),
			message("a3", "assistant", [{ type: "text", text: "完成" }], 5000),
		];
		const groups = collectTurnActivities(messages, false);
		const first = groups.get("a1");
		expect(first?.ownerId).toBe("a1");
		expect(first?.startedAt).toBe(2000);
		expect(first?.blocks.map((block) => block.type)).toEqual(["thinking", "toolCall", "toolCall"]);
		expect(groups.get("a2")).toBe(first);
		expect(groups.get("a3")).toBe(first);
		expect(first?.headerId).toBe("a1");
		expect(first?.finalTextId).toBe("a3");
		expect(first?.blocks).toEqual([...messages[1].content, messages[3].content[1]]);
	});

	it("下一条用户消息开启独立分组，运行状态只属于最后一轮", () => {
		const messages = [
			message("u1", "user", [{ type: "text", text: "第一项" }]),
			message("a1", "assistant", [{ type: "thinking", thinking: "旧思考" }], 2000),
			message("u2", "user", [{ type: "text", text: "第二项" }], 3000),
			message("a2", "assistant", [{ type: "thinking", thinking: "新思考" }], 4000),
		];
		const groups = collectTurnActivities(messages, true);
		expect(groups.get("a1")).not.toBe(groups.get("a2"));
		expect(groups.get("a1")?.streaming).toBe(false);
		expect(groups.get("a2")?.streaming).toBe(true);
		expect(groups.get("a2")?.ownerId).toBe("a2");
		expect(groups.get("a1")?.finalTextId).toBeNull();
		expect(groups.get("a2")?.finalTextId).toBeNull();
	});

	it("流式输出时仅较早正文使用阶段样式，当前最后正文立即使用正常回复样式", () => {
		const early = message("a1", "assistant", [{ type: "text", text: "先检查日志" }], 2000);
		const current = message("a2", "assistant", [{ type: "text", text: "正在输出最终回答" }], 3000);
		const messages = [message("u1", "user", [{ type: "text", text: "修复问题" }]), early, current];
		const streamingTurn = collectTurnActivities(messages, true).get("a1");
		expect(streamingTurn?.finalTextId).toBe("a2");
		expect(isStageAssistantMessage(early, streamingTurn)).toBe(true);
		expect(isStageAssistantMessage(current, streamingTurn)).toBe(false);

		const settledTurn = collectTurnActivities(messages, false).get("a1");
		expect(isStageAssistantMessage(early, settledTurn)).toBe(true);
		expect(isStageAssistantMessage(current, settledTurn)).toBe(false);

		const continuedMessages = [...messages, message("u2", "user", [{ type: "text", text: "继续" }], 4000)];
		const previousTurn = collectTurnActivities(continuedMessages, true).get("a1");
		expect(isStageAssistantMessage(current, previousTurn)).toBe(false);
	});

	it("阶段正文各自独立，运行结束后最后一条正文成为最终回答", () => {
		const groups = collectTurnActivities(
			[
				message("u1", "user", [{ type: "text", text: "修复问题" }]),
				message("a1", "assistant", [{ type: "text", text: "先检查日志" }], 2000),
				message("a2", "assistant", [{ type: "text", text: "已经定位原因" }], 3000),
				message("a3", "assistant", [{ type: "text", text: "修复完成" }], 4000),
			],
			false,
		);
		const turn = groups.get("a1");
		expect(groups.get("a2")).toBe(turn);
		expect(groups.get("a3")).toBe(turn);
		expect(turn?.headerId).toBe("a1");
		expect(turn?.finalTextId).toBe("a3");
	});

	it("空白助手消息不占用标题，纯工具步骤保留前一段正文", () => {
		const messages = [
			message("empty", "assistant", [{ type: "text", text: "  " }]),
			message("text", "assistant", [{ type: "text", text: "正在检查" }]),
			message("step", "assistant", [{ type: "toolCall", id: "t", name: "read", arguments: {} }], 3000),
		];
		const turn = collectTurnActivities(messages, true).get("empty");
		expect(turn).toMatchObject({
			headerId: "text",
			ownerId: "step",
			startedAt: 3000,
			finalTextId: "text",
			streaming: true,
		});
	});

	it("仅错误消息也可以显示标题，全空时回退到第一条", () => {
		const blank = message("blank", "assistant", []);
		const failed = { ...message("error", "assistant", []), errorMessage: "failed" };
		expect(collectTurnActivities([blank], false).get("blank")?.headerId).toBe("blank");
		expect(collectTurnActivities([blank, failed], false).get("blank")?.headerId).toBe("error");
	});

	it("回合终止信息取最后一条助手消息，不被中途工具失败覆盖", () => {
		const base = [
			message("u1", "user", [{ type: "text", text: "任务" }]),
			{
				...message("a1", "assistant", [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], 2000),
				stopReason: "toolUse",
			},
			message("r1", "toolResult", [{ type: "text", text: "err" }], 3000),
		];
		const ok = collectTurnActivities(
			[...base, { ...message("a2", "assistant", [{ type: "text", text: "完成" }], 4000), stopReason: "stop" }],
			false,
		).get("a1");
		expect(ok?.stopReason).toBe("stop");
		expect(ok?.errorMessage).toBeUndefined();
		const failed = collectTurnActivities(
			[
				...base,
				{
					...message("a2", "assistant", [], 4000),
					stopReason: "error",
					errorMessage: "provider 500",
				},
			],
			false,
		).get("a1");
		expect(failed?.stopReason).toBe("error");
		expect(failed?.errorMessage).toBe("provider 500");
	});

	it("没有过程块的消息不创建工作记录", () => {
		const groups = collectTurnActivities(
			[
				message("u1", "user", [{ type: "text", text: "你好" }]),
				message("a1", "assistant", [{ type: "text", text: "你好" }]),
			],
			false,
		);
		expect(groups.get("a1")?.ownerId).toBeNull();
		expect(groups.get("a1")?.blocks).toEqual([]);
	});
});

it("a trailing formal user message closes all historical activity", () => {
	const a = message("a1", "assistant", [{ type: "thinking", thinking: "done" }], 2000);
	const history = [message("u1", "user", []), a, message("u2", "user", [], 3000)];
	expect(collectTurnActivities(history, true).get(a.id)?.streaming).toBe(false);
});
