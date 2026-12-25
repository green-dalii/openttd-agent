/**
 * Per-run spend caps — pure parsing and defaults.
 *
 * 职责: 解析 token/费用上限并校验正数约束。放在 `src/util/` 以消除 `config -> agent` 分层倒置。
 * 禁止: 任何 IO、任何对模型的建议。
 */

import type { RunLimits } from "../types.js";

/** No caps: the historical behaviour. */
export const NO_LIMITS: RunLimits = { tokens: null, cost: null };

/**
 * Resolve the caps from an environment-like record.
 *
 * Throws on non-numeric, zero, negative, or fractional token counts.
 */
export function resolveRunLimits(env: Record<string, string | undefined>): RunLimits {
	const tokens = positive(env.LLM_TOKEN_LIMIT, "LLM_TOKEN_LIMIT", { integer: true });
	const cost = positive(env.LLM_COST_LIMIT, "LLM_COST_LIMIT", { integer: false });
	return { tokens, cost };
}

function positive(
	raw: string | undefined,
	name: string,
	opts: { integer: boolean },
): number | null {
	const text = (raw ?? "").trim();
	if (text === "") return null;
	const n = Number(text);
	if (!Number.isFinite(n)) throw new Error(`${name}: expected a number, got "${text}"`);
	if (n <= 0) throw new Error(`${name}: expected a positive ${opts.integer ? "integer" : "number"}, got "${text}"`);
	if (opts.integer && !Number.isInteger(n)) {
		throw new Error(`${name}: expected a positive integer, got "${text}"`);
	}
	return n;
}
