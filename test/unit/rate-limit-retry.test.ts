/**
 * 限流格的重试策略（实验 runner 的第 4 步）。
 *
 * 为什么：Token Plan 配额是**速率限制**（实测约 20 分钟恢复）⇒ 在 preflight
 * 就被挡掉的格子**根本没开跑** ⇒ 它是**缺样本**，不是坏样本 ⇒ 直接记成坏样本
 * 会白丢一个槽位。
 * 而**别的**失败（坏 key、400、端口占用）重试只会浪费同一份配额 ⇒ 不重试。
 */
import { describe, expect, it } from "vitest";
import {
	DEFAULT_RATE_LIMIT_RETRIES,
	DEFAULT_RATE_LIMIT_WAIT_SECONDS,
	EXIT_RATE_LIMITED,
	planRateLimitRetry,
	rateLimitMessage,
} from "../../scripts/lib/rate-limit-retry.js";

describe("限流格的重试策略", () => {
	it("限流（退出码 3）⇒ 等配额恢复后重试同一格", () => {
		const plan = planRateLimitRetry({ code: EXIT_RATE_LIMITED, attempt: 1, maxAttempts: 4, waitSeconds: 900 });
		expect(plan.retry).toBe(true);
		expect(plan.outcome).toBe("retry");
		expect(plan.waitSeconds).toBe(900);
		expect(plan.attempt + 1).toBe(2);
		expect(rateLimitMessage(plan)).toContain("not a broken key");
	});

	it("别的失败（坏 key / 400 / 端口占用）⇒ 不重试（重试只会浪费配额）", () => {
		for (const code of [1, 2, 124]) {
			const plan = planRateLimitRetry({ code, attempt: 1, maxAttempts: 4, waitSeconds: 900 });
			expect(plan.retry).toBe(false);
			expect(plan.outcome).toBe("not-rate-limited");
		}
	});

	it("重试用完 ⇒ 这一格**留空**（缺样本），不是坏样本", () => {
		const plan = planRateLimitRetry({ code: EXIT_RATE_LIMITED, attempt: 4, maxAttempts: 4, waitSeconds: 900 });
		expect(plan.retry).toBe(false);
		expect(plan.outcome).toBe("empty-sample");
		expect(rateLimitMessage(plan)).toContain("missing sample");
	});

	it("默认的等待与重试次数（配额约 20 分钟恢复）", () => {
		expect(DEFAULT_RATE_LIMIT_WAIT_SECONDS).toBe(900);
		expect(DEFAULT_RATE_LIMIT_RETRIES).toBe(3);
	});
});
