/**
 * Scaffold knobs (D4 / S6) — pure schema, defaults, and resolver.
 *
 * 职责: 定义与校验运行形态旋钮（思考档位、每决策工具预算、上下文预算、动作预算、
 *   失败退避基数、决策节拍）。放在 `src/util/` 以消除 `config -> agent` 分层倒置。
 * 禁止: 读取文件或环境以外的状态；把"请求值"当成"生效值"。
 */

/** Thinking levels the agent runtime accepts. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

/** Default per-decision tool-call budget (single source of truth). */
export const DEFAULT_TOOL_BUDGET = 24;

/** Default action budget: how many times the framework may ask the model in one run. */
export const DEFAULT_DECISION_BUDGET = 12;

/** Default base backoff (ms) before retrying a failed model call (D148). */
export const DEFAULT_FAILURE_BACKOFF_MS = 15_000;

/** Default decision cadence in game days (0 = off); D152. */
export const DEFAULT_DECISION_CADENCE_DAYS = 0;

export interface ScaffoldKnobs {
	thinkingLevel: ThinkingLevelName;
	toolBudget: number;
	/** Token budget for the conversation handed to the model (0 = no budget). */
	contextBudgetTokens: number;
	/** How many times the framework may ask the model in one run. */
	decisionBudget: number;
	/** Base backoff (ms) before retrying after a provider failure (D148). */
	failureBackoffMs: number;
	/** The decision cadence in game days (0 = off). */
	cadenceDays: number;
}

/**
 * Resolve the knobs from an environment-like record.
 *
 * Throws on an unknown thinking level or a non-positive / non-numeric budget.
 */
export function resolveScaffoldKnobs(env: Record<string, string | undefined>): ScaffoldKnobs {
	const rawThinking = (env.LLM_THINKING ?? "").trim();
	const thinkingLevel: ThinkingLevelName = rawThinking === "" ? "off" : (rawThinking as ThinkingLevelName);
	if (rawThinking !== "" && !THINKING_LEVELS.includes(thinkingLevel)) {
		throw new Error(`LLM_THINKING: unknown "${rawThinking}" (${THINKING_LEVELS.join("|")})`);
	}

	const rawBudget = (env.LLM_TOOL_BUDGET ?? "").trim();
	let toolBudget = DEFAULT_TOOL_BUDGET;
	if (rawBudget !== "") {
		const n = Number(rawBudget);
		if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
			throw new Error(`LLM_TOOL_BUDGET: expected a positive integer, got "${rawBudget}"`);
		}
		toolBudget = n;
	}
	const rawContext = (env.LLM_CONTEXT_BUDGET_TOKENS ?? "").trim();
	let contextBudgetTokens = 0;
	if (rawContext !== "") {
		const n = Number(rawContext);
		if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
			throw new Error(
				`LLM_CONTEXT_BUDGET_TOKENS: expected a non-negative integer, got "${rawContext}"`,
			);
		}
		contextBudgetTokens = n;
	}
	const rawDecisionBudget = (env.LLM_DECISION_BUDGET ?? "").trim();
	let decisionBudget = DEFAULT_DECISION_BUDGET;
	if (rawDecisionBudget !== "") {
		const n = Number(rawDecisionBudget);
		if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
			throw new Error(
				`LLM_DECISION_BUDGET: expected a positive integer, got "${rawDecisionBudget}"`,
			);
		}
		decisionBudget = n;
	}
	const rawBackoff = (env.LLM_FAILURE_BACKOFF_MS ?? "").trim();
	let failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS;
	if (rawBackoff !== "") {
		const n = Number(rawBackoff);
		if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
			throw new Error(
				`LLM_FAILURE_BACKOFF_MS: expected a positive integer, got "${rawBackoff}"`,
			);
		}
		failureBackoffMs = n;
	}
	const rawCadence = (env.LLM_DECISION_CADENCE_DAYS ?? "").trim();
	let cadenceDays = DEFAULT_DECISION_CADENCE_DAYS;
	if (rawCadence !== "") {
		const n = Number(rawCadence);
		if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
			throw new Error(
				`LLM_DECISION_CADENCE_DAYS: expected a non-negative integer, got "${rawCadence}"`,
			);
		}
		cadenceDays = n;
	}
	return { thinkingLevel, toolBudget, contextBudgetTokens, decisionBudget, failureBackoffMs, cadenceDays };
}
