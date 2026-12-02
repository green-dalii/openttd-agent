/**
 * What the experiment runner does when a cell loses the provider's quota.
 *
 * 职责: 决定「这一格要不要等配额恢复后重试」以及「等多久」。
 * **为什么需要它**: Token Plan 配额是**速率限制**（实测约 20 分钟恢复）⇒
 *   在 preflight 就被挡掉的格子**根本没开跑** ⇒ 它不是坏样本，是**缺样本**
 *   ⇒ 直接记成坏样本会白丢一个 20 分钟的槽位（2026-12-02 实测）。
 * 禁止: 不用这个策略去重试**别的**失败（坏 key、400、端口占用）——那些重试
 *   只会浪费同一份配额。
 */

/**
 * The provider's exit code for "the quota is spent" (not a broken setup).
 *
 * **唯一事实源**在 `src/agent/provider-failure.ts`（CLI 真的用这个码退出）
 * ⇒ 这里只转出去，不重新声明一个 3。
 */
import { EXIT_RATE_LIMITED } from "../../src/agent/provider-failure.js";

export { EXIT_RATE_LIMITED };

/** The default wait before a retry (seconds). The quota refills in ~20 minutes. */
export const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 900;

/** The default number of retries after the first attempt. */
export const DEFAULT_RATE_LIMIT_RETRIES = 3;

export interface RateLimitRetryPlan {
	/** True when the same cell should be attempted again after waiting. */
	retry: boolean;
	/** The attempt that is about to run (1-based). */
	attempt: number;
	/** How many attempts there will be in total. */
	maxAttempts: number;
	/** The wait before the next attempt (seconds); 0 when there is no next attempt. */
	waitSeconds: number;
	/** Why the cell stays empty (only when no retry is left). */
	outcome: "retry" | "empty-sample" | "not-rate-limited";
}

/**
 * Plan the next step for one cell.
 *
 * `code` is the exit code of the run that just finished; `attempt` is the
 * attempt that produced it (1-based); `maxAttempts` is 1 + the retry budget.
 */
export function planRateLimitRetry(args: {
	code: number;
	attempt: number;
	maxAttempts: number;
	waitSeconds: number;
}): RateLimitRetryPlan {
	const maxAttempts = Math.max(1, Math.floor(args.maxAttempts));
	const attempt = Math.max(1, Math.floor(args.attempt));
	if (args.code !== EXIT_RATE_LIMITED) {
		return { retry: false, attempt, maxAttempts, waitSeconds: 0, outcome: "not-rate-limited" };
	}
	if (attempt >= maxAttempts) {
		// Out of retries: the cell stays **empty** (a missing sample), not broken.
		return { retry: false, attempt, maxAttempts, waitSeconds: 0, outcome: "empty-sample" };
	}
	return {
		retry: true,
		attempt,
		maxAttempts,
		waitSeconds: Math.max(0, Math.floor(args.waitSeconds)),
		outcome: "retry",
	};
}

/** The message a rate-limited cell earns, in the runner's own words. */
export function rateLimitMessage(plan: RateLimitRetryPlan): string {
	if (plan.outcome === "retry") {
		return (
			`the provider's quota is spent (not a broken key) => waiting ${plan.waitSeconds}s ` +
			`before attempt ${plan.attempt + 1}/${plan.maxAttempts}`
		);
	}
	if (plan.outcome === "empty-sample") {
		return (
			`the provider's quota is still spent after ${plan.attempt} attempt(s) => this cell stays ` +
			`empty (a missing sample, not a broken one)`
		);
	}
	return "";
}
