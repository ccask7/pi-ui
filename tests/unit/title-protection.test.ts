/**
 * 会话标题来源与手动命名保护：纯逻辑 + MarkerService 服务端约束。
 */
import { describe, expect, it } from "vitest";
import {
	TITLE_SOURCE_CUSTOM_TYPE,
	canAiAutoRename,
	readTitleSourceMeta,
	writeTitleSourceMeta,
} from "../../server/title-protection.js";
import { MarkerService } from "../../server/marker-service.js";

describe("canAiAutoRename 服务端判定", () => {
	it("默认（titleSource=first）始终拒绝 AI 自动命名", () => {
		expect(canAiAutoRename({ titleSource: "first", assistantCount: 1 })).toBe(false);
		expect(canAiAutoRename({ assistantCount: 1 })).toBe(false);
	});

	it("AI 模式：仅首次回复、无既存 meta、无既存自定义名称时允许一次", () => {
		expect(canAiAutoRename({ titleSource: "ai", assistantCount: 1 })).toBe(true);
		expect(canAiAutoRename({ titleSource: "ai", assistantCount: 2 })).toBe(false);
		expect(
			canAiAutoRename({
				titleSource: "ai",
				assistantCount: 1,
				meta: { source: "ai", title: "旧标题", at: 1 },
			}),
		).toBe(false);
		expect(
			canAiAutoRename({
				titleSource: "ai",
				assistantCount: 1,
				meta: { source: "user", title: "手动标题", at: 1 },
			}),
		).toBe(false);
		expect(canAiAutoRename({ titleSource: "ai", assistantCount: 1, existingName: "历史自定义名" })).toBe(false);
		expect(canAiAutoRename({ titleSource: "ai", assistantCount: 1, existingName: "   " })).toBe(true);
	});
});

describe("标题来源标记持久化（custom entry）", () => {
	function fakeMgr(branch: unknown[] = []) {
		return {
			getBranch: () => branch,
			appendCustomEntry: (type: string, data: unknown) => {
				branch.push({ type: "custom", customType: type, data });
			},
		};
	}

	it("写入后可读回最新来源（user / ai）", () => {
		const mgr = fakeMgr();
		expect(readTitleSourceMeta(mgr)).toBeUndefined();
		writeTitleSourceMeta(mgr, "ai", "AI 标题");
		const meta = readTitleSourceMeta(mgr);
		expect(meta?.source).toBe("ai");
		expect(meta?.title).toBe("AI 标题");
		expect(mgr.getBranch()[0]).toMatchObject({ customType: TITLE_SOURCE_CUSTOM_TYPE });
	});

	it("忽略无关条目与坏数据", () => {
		const mgr = fakeMgr([
			{ type: "custom", customType: "other", data: { source: "user" } },
			{ type: "custom", customType: TITLE_SOURCE_CUSTOM_TYPE, data: { source: "nope" } },
			{ type: "custom", customType: TITLE_SOURCE_CUSTOM_TYPE, data: { source: "user", title: "手动", at: 5 } },
		]);
		expect(readTitleSourceMeta(mgr)).toMatchObject({ source: "user", title: "手动" });
	});
});

describe("MarkerService：AI 重命名标记随标题设置生效", () => {
	function makeService(titleSource: () => "first" | "ai", renamed: string[]) {
		const store = {
			getMarkerSettings: () => ({ markersEnabled: true, disabledMarkers: [] }),
			saveMarkerSettings: () => {},
		};
		return new MarkerService({
			clientId: "t",
			stateStore: store as never,
			emit: () => {},
			isDisposed: () => false,
			getActiveConversationId: () => "c1",
			getSessionManager: () => undefined,
			renameConversation: (_id, title) => renamed.push(title),
			refreshMarkers: () => {},
			lang: () => "zh",
			titleSource,
		});
	}

	it("默认关闭：引导里不含 conv:rename，且解析到的标记被服务端忽略", async () => {
		const renamed: string[] = [];
		const svc = makeService(() => "first", renamed);
		expect(svc.buildGuidance()).not.toContain("conv:rename");
		await svc.handleAssistantText("c1", "好的 [[conv:rename:新标题]]");
		expect(renamed).toEqual([]);
	});

	it("开启 AI 自动生成：引导包含 conv:rename，标记可触发重命名", async () => {
		const renamed: string[] = [];
		const svc = makeService(() => "ai", renamed);
		expect(svc.buildGuidance()).toContain("conv:rename");
		await svc.handleAssistantText("c1", "好的 [[conv:rename:新标题]]");
		expect(renamed).toEqual(["新标题"]);
	});
});
