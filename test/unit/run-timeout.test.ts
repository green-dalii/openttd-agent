/**
 * The batch's hard wall-clock backstop.
 *
 * 为什么：局自己的墙钟上限在**一次决策进行中**是软的（被限流的 provider 可以把请求
 * 挂住）⇒ 批次会卡死 ⇒ 槽位白丢 ⇒ 所以实验 runner 用外部硬超时兜底。
 */
import { describe, expect, it } from "vitest";
import { runTimeoutSeconds, RUN_TIMEOUT_MARGIN_SECONDS } from "../../scripts/lib/run-timeout.js";

describe("批次的硬超时", () => {
	it("默认 = 一局自己的上限 + 10 分钟余量", () => {
		expect(runTimeoutSeconds(2400)).toBe(2400 + RUN_TIMEOUT_MARGIN_SECONDS);
		expect(runTimeoutSeconds(900)).toBe(1500);
	});

	it("显式覆盖优先（批次可以按机器的实际情况调）", () => {
		expect(runTimeoutSeconds(2400, 120)).toBe(120);
	});

	it("没有上限（或非法值）⇒ 只有余量，不出现 0 或 NaN", () => {
		expect(runTimeoutSeconds(0)).toBe(RUN_TIMEOUT_MARGIN_SECONDS);
		expect(runTimeoutSeconds(Number.NaN)).toBe(RUN_TIMEOUT_MARGIN_SECONDS);
		expect(runTimeoutSeconds(900, 0)).toBe(1500);
		expect(runTimeoutSeconds(900, Number.NaN)).toBe(1500);
	});
});
