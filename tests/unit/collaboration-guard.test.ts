import { describe, expect, it } from "vitest";
import { collabMemberAccessDenied, legacySubagentAccessDenied } from "../../server/collaboration/runtime.js";
import { withSubagentOwner, type SubagentToolHost } from "../../server/subagents.js";

const links = [{ parentSessionId: "parent-B", childSessionId: "member-M" }];

describe("collaboration member access guard", () => {
	it("denies unrelated callers, allows the parent and its descendant subagents, ignores non-members", () => {
		// Unrelated caller A (or no caller identity) cannot touch member M.
		expect(collabMemberAccessDenied(["session-A"], "member-M", links)).toBe(true);
		expect(collabMemberAccessDenied([], "member-M", links)).toBe(true);
		// The parent itself (and a subagent descended from it) may operate on M.
		expect(collabMemberAccessDenied(["parent-B"], "member-M", links)).toBe(false);
		expect(collabMemberAccessDenied(["subagent-1", "parent-B"], "member-M", links)).toBe(false);
		// Other members / parents are unaffected (no member link on the target).
		expect(collabMemberAccessDenied(["session-A"], "session-C", links)).toBe(false);
		expect(collabMemberAccessDenied(["parent-B"], "other-member", links)).toBe(false);
	});

	it("withSubagentOwner forwards the caller ownerId to every read/control method", async () => {
		const calls: string[] = [];
		const host: SubagentToolHost = {
			spawnSubagent: async () => {
				calls.push("spawn");
				return "conv-1";
			},
			getSubagent: (convId, _ownerId) => {
				calls.push(`get:${convId}:${_ownerId}`);
				return undefined;
			},
			listSubagents: (_scope, _ownerId) => {
				calls.push(`list:${_ownerId}`);
				return [];
			},
			steerSubagent: async (convId, _message, _ownerId) => {
				calls.push(`steer:${convId}:${_ownerId}`);
			},
			stopSubagent: async (convId, _ownerId) => {
				calls.push(`stop:${convId}:${_ownerId}`);
			},
			handoffSubagent: async (fromRunId, toRunId, _payload, _ownerId) => {
				calls.push(`handoff:${fromRunId}:${toRunId}:${_ownerId}`);
			},
			listTemplates: () => [],
			isTemplateUsable: () => false,
		};
		const scoped = withSubagentOwner(host, "conv-A");
		await scoped.spawnSubagent("p", "t", "/proj");
		scoped.getSubagent("conv-M");
		scoped.listSubagents("all");
		await scoped.steerSubagent("conv-M", "hi");
		await scoped.stopSubagent("conv-M");
		await scoped.handoffSubagent("", "conv-M", "payload");
		expect(calls).toEqual([
			"spawn",
			"get:conv-M:conv-A",
			"list:conv-A",
			"steer:conv-M:conv-A",
			"stop:conv-M:conv-A",
			"handoff:conv-A:conv-M:conv-A",
		]);
	});
});

describe("legacy subagent tool access guard", () => {
	it("denies ordinary conversations even without a caller identity", () => {
		expect(
			legacySubagentAccessDenied({
				callerConvId: "parent",
				targetIsLegacyChild: false,
				targetChainConvIds: ["target"],
				targetIsCollabMember: false,
				targetIsFormerMember: false,
			}),
		).toBe(true);
		expect(
			legacySubagentAccessDenied({
				targetIsLegacyChild: false,
				targetChainConvIds: ["target"],
				targetIsCollabMember: false,
				targetIsFormerMember: false,
			}),
		).toBe(true);
	});

	it("denies collaboration members even for their parent, and after detach (former member)", () => {
		expect(
			legacySubagentAccessDenied({
				callerConvId: "parent",
				targetIsLegacyChild: false,
				targetChainConvIds: ["target", "parent"],
				targetIsCollabMember: true,
				targetIsFormerMember: false,
			}),
		).toBe(true);
		expect(
			legacySubagentAccessDenied({
				callerConvId: "parent",
				targetIsLegacyChild: true,
				targetChainConvIds: ["target", "parent"],
				targetIsCollabMember: false,
				targetIsFormerMember: true,
			}),
		).toBe(true);
	});

	it("keeps unrelated legacy subagent children working for their own ancestor chain only", () => {
		expect(
			legacySubagentAccessDenied({
				callerConvId: "parent",
				targetIsLegacyChild: true,
				targetChainConvIds: ["child", "parent", "root"],
				targetIsCollabMember: false,
				targetIsFormerMember: false,
			}),
		).toBe(false);
		expect(
			legacySubagentAccessDenied({
				callerConvId: "other-parent",
				targetIsLegacyChild: true,
				targetChainConvIds: ["child", "parent", "root"],
				targetIsCollabMember: false,
				targetIsFormerMember: false,
			}),
		).toBe(true);
	});
});
