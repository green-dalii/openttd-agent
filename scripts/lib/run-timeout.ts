/**
 * The batch's hard wall-clock backstop.
 *
 * 职责: 算出「一局实验最多允许占多少墙钟」。**为什么需要它**：一局自己的墙钟上限
 *   （`--demo-seconds`）在**一次决策进行中**是软的 —— 被限流的 provider 可以把一个
 *   请求挂住很久 ⇒ 局就停不下来 ⇒ 批次卡死 ⇒ 槽位白丢。
 *   ⇒ 实验 runner 用**外部硬超时**兜底（这是批量实验的安全网，不是策略的一部分）。
 * 禁止: 不用这个超时去判断「一局的数据好不好」—— 那是视界（游戏日）的事。
 */

/** The grace period on top of the run's own wall-clock cap (seconds). */
export const RUN_TIMEOUT_MARGIN_SECONDS = 600;

/**
 * The hard timeout for one run (seconds).
 *
 * `override` wins when it is set (the batch may know better, e.g. a slower
 * machine); otherwise the run's own cap plus the grace period: the cap ends the
 * run normally, and the hard timeout only fires when the cap could not (a
 * decision stuck in a throttled provider).
 */
export function runTimeoutSeconds(demoSeconds: number, override?: number): number {
	if (override !== undefined && Number.isFinite(override) && override > 0) return override;
	const cap = Number.isFinite(demoSeconds) && demoSeconds > 0 ? demoSeconds : 0;
	return cap + RUN_TIMEOUT_MARGIN_SECONDS;
}
