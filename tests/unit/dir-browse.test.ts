/**
 * 目录浏览共享纯函数（web/src/dir-browse.ts）：
 * FooterBar 与 ProjectPicker 的机器根、父目录、补全查询必须完全一致；
 * ProjectPicker 原有导出保持可用（外部调用者与旧测试依赖它）。
 */
import { describe, expect, it } from "vitest";
import {
	MACHINE_ROOT as PICKER_MACHINE_ROOT,
	parentOf as pickerParentOf,
} from "../../web/src/components/ProjectPicker.js";
import { MACHINE_ROOT, browseQuery, normalizePathForCompare, parentOf } from "../../web/src/dir-browse.js";

describe("dir-browse 共享路径逻辑", () => {
	it("机器根常量与 ProjectPicker 原导出一致", () => {
		expect(MACHINE_ROOT).toBe("@root");
		expect(PICKER_MACHINE_ROOT).toBe(MACHINE_ROOT);
		expect(pickerParentOf).toBe(parentOf);
	});

	it("parentOf：根、盘符、中文空格与末尾斜杠", () => {
		expect(parentOf(MACHINE_ROOT)).toBeNull();
		expect(parentOf("/")).toBeNull();
		expect(parentOf("C:")).toBe(MACHINE_ROOT);
		expect(parentOf("C:/")).toBe(MACHINE_ROOT);
		expect(parentOf("C:/a")).toBe("C:/");
		expect(parentOf("C:/a/b")).toBe("C:/a");
		expect(parentOf("C:/a/b/")).toBe("C:/a");
		expect(parentOf("C:/中文 目录")).toBe("C:/");
		expect(parentOf("C:/中文 目录/子 目录")).toBe("C:/中文 目录");
		expect(parentOf("/tmp")).toBe("/");
		expect(parentOf("/tmp/")).toBe("/");
		expect(parentOf("/tmp/中文 目录")).toBe("/tmp");
		expect(parentOf("/tmp/中文 目录/")).toBe("/tmp");
		for (const p of [MACHINE_ROOT, "C:", "C:/", "C:/a", "C:/中文 目录", "/", "/tmp", "/tmp/中文 目录/"]) {
			expect(pickerParentOf(p), p).toBe(parentOf(p));
		}
	});

	it("normalizePathForCompare：统一斜杠/末尾斜杠，Windows 盘符路径折大小写", () => {
		expect(normalizePathForCompare("D:\\AIagent\\PI-WEB")).toBe(normalizePathForCompare("D:/AIagent/PI-WEB"));
		expect(normalizePathForCompare("D:/AIagent/PI-WEB/")).toBe(normalizePathForCompare("d:\\aiagent\\pi-web"));
		expect(normalizePathForCompare("C:")).toBe(normalizePathForCompare("C:/"));
		expect(normalizePathForCompare("/tmp/中文 目录/")).toBe("/tmp/中文 目录");
		expect(normalizePathForCompare("/tmp/Work")).not.toBe(normalizePathForCompare("/tmp/work"));
	});

	it("browseQuery：统一补末尾斜杠，不重复追加", () => {
		expect(browseQuery("/tmp")).toBe("/tmp/");
		expect(browseQuery("/tmp/")).toBe("/tmp/");
		expect(browseQuery("/")).toBe("/");
		expect(browseQuery("C:/")).toBe("C:/");
		expect(browseQuery("C:/a")).toBe("C:/a/");
		expect(browseQuery("C:/中文 目录")).toBe("C:/中文 目录/");
		expect(browseQuery("/tmp/中文 目录")).toBe("/tmp/中文 目录/");
		expect(browseQuery(MACHINE_ROOT)).toBe(`${MACHINE_ROOT}/`);
	});
});
