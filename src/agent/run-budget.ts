/**
 * Re-export of `src/util/run-budget.ts` + structured cost-cap guard.
 *
 * Keeps existing `src/agent/run-budget.js` imports working while ensuring
 * `src/config.ts` never depends on `src/agent/`.
 */
import { ProblemError, type Problem } from "./problems.js";
import type { RunLimits } from "../types.js";

export { NO_LIMITS, resolveRunLimits } from "../util/run-budget.js";

/**
 * The structured reason a cost cap cannot be enforced.
 */
export function costCapProblem(limits: RunLimits, costKnown: boolean): Problem | null {
	if (limits.cost === null) return null;
	if (costKnown) return null;
	return {
		code: "unpriced_with_cost_cap",
		message:
			"LLM_COST_LIMIT: this model has no price table (costKnown=false), so a cost cap cannot be enforced",
		hint: "set a token cap instead (LLM_TOKEN_LIMIT), or configure a priced model",
	};
}

/**
 * Refuse a cost cap the run cannot measure.
 */
export function assertCostCapEnforceable(limits: RunLimits, costKnown: boolean): void {
	const problem = costCapProblem(limits, costKnown);
	if (problem) throw new ProblemError([problem]);
}
