import type { RunLimits } from "../types.js";

/**
 * The shared rule: has this run reached a cap?
 *
 * 职责: 「token 上限先于花费上限」这条判定被**两边**用：在线的决策循环
 *   （`src/agent/decision-loop.ts` 要用它决定要不要停）与离线的结局分类
 *   （`src/evolution/outcome.ts` 要用它把一局归成 `token_cap` / `cost_cap`）
 *   ⇒ 它属于**中立层**，不属于任何一边（2026-12-11 全面审计：`evolution`
 *   反向依赖 `agent` ⇒ 分层在运行时也是反的）。
 *
 * 为什么 token 先：它对**每个**模型都可测 ⇒ 两条上限同时成立时，token 是
 *   **确定**的那一条（花费要价目表才知道 ⇒ 未知就不判）。
 *
 * 禁止: 在这里做 IO 或读全局状态 ⇒ 这一层只有纯判定。
 */

/** Why a run stopped on spend. */
export type BudgetStop = "token_cap" | "cost_cap";

/** The usage readings the comparison needs (both may be unknown). */
export interface BudgetUsage {
	totalTokens?: number | null;
	costTotal?: number | null;
}

/** The usage readings the comparison needs (both may be unknown). */
export interface BudgetUsage {
	totalTokens?: number | null;
	costTotal?: number | null;
}

/**
 * Has the run reached a cap?
 *
 * Returns the deterministic reason, or null. Token first: it is measurable for
 * every model, so it wins when both are true.
 */
export function budgetStop(
	limits: RunLimits | null | undefined,
	usage: BudgetUsage,
	costKnown: boolean,
): BudgetStop | null {
	if (!limits) return null;
	const tokens = finiteOrNull(usage.totalTokens);
	if (limits.tokens !== null && tokens !== null && tokens >= limits.tokens) return "token_cap";
	if (!costKnown) return null;
	const cost = finiteOrNull(usage.costTotal);
	if (limits.cost !== null && cost !== null && cost >= limits.cost) return "cost_cap";
	return null;
}

function finiteOrNull(v: number | null | undefined): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}
