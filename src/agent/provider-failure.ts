/**
 * The provider's failures, told apart by what the provider itself said.
 *
 * 职责: 把「provider 拒绝了这次调用」分成**两类**，因为它们的**应对**不同：
 *   - **限流**（429 / `rate_limit_error`）：provider 的**配额**用完了 ⇒ 它会恢复 ⇒
 *     **等一等再来**是对的 ⇒ 一局 20 分钟的游戏**不该**因为这个被丢掉。
 *   - **其它**（401 鉴权、400 请求形状、网络断）：等再久也一样 ⇒ 立刻报出来。
 *
 * 为什么存在（2026-12-02 真机）：Token Plan 配额耗尽时，preflight 直接判失败 ⇒
 * 那一局**根本没开跑** ⇒ 实验批次白白丢掉一个 20 分钟的槽位，而用户看到的提示是
 * 「检查 key」—— key 是好的，只是配额用完了。**错误码和原话都是数据**（D148）。
 *
 * 事实来源：MiniMax 的错误体 `{"type":"error","error":{"type":"rate_limit_error",
 * "message":"已达到 Token Plan 用量上限… (2056)"}}`（真机 audit 原文）；
 * Anthropic 形状的 `rate_limit_error` 同理。
 * 禁止: 在这里猜测「大概是限流」；只认 provider 的原话里的明确信号。
 */

/**
 * The CLI's exit code for "the provider is rate limited".
 *
 * 为什么需要一个专门的退出码（而不是笼统的 1）：批量实验必须能区分
 * 「这一格坏掉了」与「配额用完了，等一会儿再来」⇒ 后者**不是缺样本**，
 * 而是一个**可以重试**的槽位。
 */
export const EXIT_RATE_LIMITED = 3;

/**
 * The CLI's exit code for "the provider failed and retrying will not help".
 *
 * 为什么与限流分开：限流是**配额用完**（会自己恢复 ⇒ 等一等再跑），
 * 而 401 鉴权 / 400 请求形状 / 网络断是**配置或环境坏了**（等再久也是同一个错）
 * ⇒ 重试只是白等 ⇒ 这一格是**坏样本**，不是缺样本。
 */
export const EXIT_PROVIDER_FAILED = 1;

/**
 * The outcome facts that decide how a run's ending is treated.
 *
 * 只取两个字段：结局是不是「provider 故障」，以及故障的**类别**。
 * 类别由 provider 的**原话**判定（`isRateLimited`），不由代码猜。
 */
export interface ProviderFailureOutcome {
	/** The run was cut short by the provider (D148). */
	providerFailed?: boolean | null;
	/** Which kind of provider failure it was. */
	providerFailureKind?: "rate_limited" | "other" | null;
}

/**
 * The exit code a run's ending implies — **what the batch should do with it**.
 *
 * 三条（每条对应一个真机后果）：
 *   - **限流** ⇒ `EXIT_RATE_LIMITED`（3）⇒ 等配额恢复后**重跑这一格**
 *     （真机 2026-12-03：跑到一半被配额打断的局退出码是 0 ⇒ runner 以为跑完了
 *     ⇒ 25 分钟、365 个游戏日的槽位被当成完成丢掉 ⇒ 到今天为止一对可用配对都没有）。
 *   - **其它 provider 故障** ⇒ `EXIT_PROVIDER_FAILED`（1）⇒ 重试没有意义 ⇒ 坏样本。
 *   - **其它收场** ⇒ 0（**止损不是失败**：到视界、动作预算用完、墙钟、暂停都不算失败）。
 *
 * 注意：退出码只回答「批次该怎么办」；这一局的**结果**在 outcome 里
 * （`providerFailed` ⇒ 账本具名排除）。两者各管各的。
 */
export function exitCodeForOutcome(outcome: ProviderFailureOutcome | undefined | null): number {
	if (!outcome || outcome.providerFailed !== true) return 0;
	// 旧记录没有这个字段 ⇒ 不能当成限流（那会让一个坏 key 被反复重试）。
	return outcome.providerFailureKind === "rate_limited" ? EXIT_RATE_LIMITED : EXIT_PROVIDER_FAILED;
}

/**
 * Whether the provider said it is **rate limiting** us.
 *
 * 认得的信号（都是 provider 的原话）：
 * - 开头是 HTTP 状态码 `429`（pi-ai 把状态码放在错误体前面：`429 {"type":"error",…}`）；
 * - 错误类型是 `rate_limit_error`（Anthropic 形状）；
 * - 英文的 `rate limit` / `too many requests`。
 *
 * 故意**不**认的东西：`request_id` 里可能恰好出现 "429"（十六进制串）⇒
 * 所以状态码只在**开头**匹配，`\b` 让 `4294967295`（OpenTTD 的失败哨兵）不算。
 */
export function isRateLimited(detail: string): boolean {
	const d = (detail ?? "").trim();
	if (!d) return false;
	if (/^429\b/.test(d)) return true;
	if (/rate[_ -]?limit/i.test(d)) return true;
	if (/too many requests/i.test(d)) return true;
	return false;
}

/**
 * The exponential backoff schedule the agent loop uses (D148).
 *
 * 15s 为底、指数退避、上限 300s ⇒ 连续 6 次失败覆盖约 13 分钟。
 * 预检用**同一套**退避 ⇒ 「预检等过的」与「局里会等的」是同一件事。
 */
export function failureBackoffMs(baseMs: number, attempt: number): number {
	const n = Math.max(1, attempt);
	return Math.min(baseMs * 2 ** (n - 1), 300_000);
}
