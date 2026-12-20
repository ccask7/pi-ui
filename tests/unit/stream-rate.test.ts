import { afterEach, describe, expect, it } from "vitest";
import { getStreamRate, resetStreamRate, updateStreamRate } from "../../web/src/stream-rate.js";

afterEach(() => {
	resetStreamRate();
});

describe("stream-rate 生成速度 store", () => {
	it("样本不足 2 个时为 0；采样后给出取整速度", () => {
		updateStreamRate(true, 0, 1000);
		expect(getStreamRate()).toBe(0);
		updateStreamRate(true, 100, 2000);
		expect(getStreamRate()).toBe(100);
	});

	it("250ms 节流；停止生成立即归零并清空样本", () => {
		updateStreamRate(true, 0, 1000);
		updateStreamRate(true, 10, 1100); // 距上一个样本 < 250ms，忽略
		expect(getStreamRate()).toBe(0);
		updateStreamRate(true, 50, 2000);
		expect(getStreamRate()).toBe(50);
		updateStreamRate(false, 0, 2100);
		expect(getStreamRate()).toBe(0);
	});
});
