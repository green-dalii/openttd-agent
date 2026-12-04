/**
 * One cell of an experiment, with the retry a rate limit deserves.
 *
 * 职责: 决定「这一格要不要再跑一次」以及「再跑之前要把这一格还原成什么样」。
 *
 * 为什么需要它（2026-12-03 真机，seed 11 的一对）：Token Plan 的配额是**速率限制**
 * （实测约 20 分钟恢复）⇒ 一格被配额打断时，它**不是坏样本**，是**缺样本**
 * ⇒ 该等配额恢复后**重跑同一格**。旧实现只把这条规则接在 **preflight** 上
 * （「根本没开跑」的情形）；跑到一半被同一份配额打断的局走不到那条路上
 * ⇒ 25 分钟、365 个游戏日的槽位被当成完成丢掉 ⇒ 到今天为止一对可用配对都没有。
 *
 * 三条规则（每条都对应一个真机后果）：
 *   ① **只有限流才重跑**：401 鉴权 / 400 请求形状等重跑没有意义（等再久也一样）；
 *   ② **重跑之前把这一格还原**（记忆台账）⇒ 重跑的剂量 = 计划承诺的剂量；
 *   ③ **重试用完 ⇒ 这一格保持空白**（缺样本，不是坏样本）。
 *
 * 纯函数：等待与日志都是注入的 ⇒ 单测不用真的睡 15 分钟。
 */

import { planRateLimitRetry, rateLimitMessage } from "./rate-limit-retry.js";

/**
 * A real synchronous sleep (the runner's own `spawnSync("sleep", …)` is fine
 * too, but the library must not depend on a child process to wait).
 */
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function defaultWait(seconds: number): void {
	if (seconds <= 0) return;
	Atomics.wait(sleepBuffer, 0, 0, seconds * 1000);
}

export interface CellRetryOptions {
	/** Run one attempt; its exit code decides what happens next. */
	runAttempt: () => number;
	/** How many attempts in total (1 = no retry). */
	maxAttempts: number;
	/** How long to wait before a retry (seconds). */
	waitSeconds: number;
	/**
	 * Called before every **retry**: put the cell back to its pre-attempt state
	 * (the memory ledger, so the dose stays the planned one).
	 */
	beforeRetry?: () => void;
	/** How to wait (injected so the unit test does not sleep). */
	wait?: (seconds: number) => void;
	/** Where the runner's own words go. */
	log?: (message: string) => void;
}

export interface CellRetryResult {
	/** The exit code of the last attempt. */
	code: number;
	/** How many attempts were made. */
	attempts: number;
	/** True when at least one retry happened. */
	retried: boolean;
	/** What this cell ended up being. */
	outcome: "completed" | "empty-sample" | "not-rate-limited";
}

/**
 * Run one cell, retrying it when the provider's quota was the reason it stopped.
 */
export function runCellWithRetry(opts: CellRetryOptions): CellRetryResult {
	const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts));
	const wait = opts.wait ?? defaultWait;
	const log = opts.log ?? (() => undefined);

	let attempts = 0;
	let retried = false;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		attempts = attempt;
		const code = opts.runAttempt();
		const plan = planRateLimitRetry({ code, attempt, maxAttempts, waitSeconds: opts.waitSeconds });
		if (!plan.retry) {
			if (plan.outcome === "empty-sample") log(rateLimitMessage(plan));
			return { code, attempts, retried, outcome: cellOutcome(code, plan.outcome) };
		}
		retried = true;
		log(rateLimitMessage(plan));
		// The cell goes back to how it was before the failed attempt: a failed
		// attempt must not leave its memory behind (the dose would change).
		opts.beforeRetry?.();
		wait(plan.waitSeconds);
	}
	// Unreachable in practice (the loop returns on the last attempt), but the
	// result must still be a well-formed "empty sample".
	return { code: -1, attempts, retried, outcome: "empty-sample" };
}

/**
 * What the cell ended up being — **the cell's** fate, not the retry decision's.
 *
 * - `completed`: the cell ran and finished (exit 0).
 * - `empty-sample`: the quota never let it run (a **missing** sample, not a broken one).
 * - `not-rate-limited`: it failed for another reason (a broken cell).
 */
function cellOutcome(code: number, planOutcome: string): CellRetryResult["outcome"] {
	if (code === 0) return "completed";
	if (planOutcome === "empty-sample") return "empty-sample";
	return "not-rate-limited";
}
