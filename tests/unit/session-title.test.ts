import { describe, expect, it } from "vitest";
import { cleanSessionTitle } from "../../web/src/session-title.js";

describe("cleanSessionTitle", () => {
	it("清理请求前缀、填充词与疑问尾巴", () => {
		expect(cleanSessionTitle("请帮我检查一下这个项目的代码是否存在内存泄漏问题")).toBe("检查项目代码");
		expect(cleanSessionTitle("bug：发送的本地文件的超链接，点击并跳转到错误页面")).toBe("修复本地文件超链接");
		expect(cleanSessionTitle("帮我优化一下左侧的会话名称")).toBe("优化左侧会话名称");
	});

	it("压缩换行与多余空白，去掉省略号尾巴", () => {
		expect(cleanSessionTitle("  请帮我检查一下\n这个项目的代码是否存在...  ")).toBe("检查项目代码");
		expect(cleanSessionTitle("Fix   the\nbug in LeftPanel")).toBe("Fix the bug in LeftPanel");
	});

	it("空消息返回空串，已简洁的标题保持原样", () => {
		expect(cleanSessionTitle("")).toBe("");
		expect(cleanSessionTitle("   \n ")).toBe("");
		expect(cleanSessionTitle("优化左侧会话名称")).toBe("优化左侧会话名称");
	});
});
