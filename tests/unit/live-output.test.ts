import { expect, it } from "vitest";
import { appendLiveOutput, pruneToolState } from "../../web/src/live-output.js";
import type { ToolStatus, UiMessage } from "../../web/src/types.js";

it("keeps the last 200k characters and counts every truncation without inserting notices", () => {
	let out = appendLiveOutput(undefined, "a".repeat(200_000));
	expect(out.omitted).toBe(0);
	for (let i = 1; i <= 3; i++) {
		out = appendLiveOutput(out, "b".repeat(1000));
		expect(out.omitted).toBe(1000 * i);
		expect(out.text).toBe("a".repeat(200_000 - out.omitted) + "b".repeat(out.omitted));
	}
	expect(appendLiveOutput(out, "c".repeat(200_005))).toEqual({ text: "c".repeat(200_000), omitted: 203_005 });
});

it("prunes completed calls once, leaving the previous snapshot and unrelated entries intact", () => {
	const ids = ["done", "bash-1", "running"];
	const state = {
		liveOutputs: new Map(ids.map((id) => [id, appendLiveOutput(undefined, id)])),
		toolStatuses: new Map(ids.map((id) => [id, { toolCallId: id } as ToolStatus])),
	};
	const messages = [
		{ role: "toolResult", toolCallId: "done" },
		{ role: "bashExecution", id: "1" },
	] as UiMessage[];
	const next = pruneToolState(state, messages);
	expect([...next.liveOutputs.keys()]).toEqual(["running"]);
	expect([...next.toolStatuses.keys()]).toEqual(["bash-1", "running"]);
	expect([...state.liveOutputs.keys()]).toEqual(ids);
	expect([...state.toolStatuses.keys()]).toEqual(ids);
	const again = pruneToolState(next, messages);
	expect(again.liveOutputs).toBe(next.liveOutputs);
	expect(again.toolStatuses).toBe(next.toolStatuses);
});
