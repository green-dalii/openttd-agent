/**
 * Scaffold knobs (D4 / S6) — the run-shape settings a benchmark must vary.
 *
 * 职责: 把"思考档位 / 每决策工具预算"从**代码里写死的常量**变成可配置的旋钮，
 *   并保证**非法值直接报错**（不静默回退——静默回退会让"我们扫了 high 档"变成谎话）。
 * 为什么是契约不是偏好: 基准评测要在同一套脚手架下比较模型，就必须能独立扫这两个
 *   变量；它们的值也必须进 manifest（`src/agent/scaffold-fingerprint.ts` 的指纹
 *   只覆盖提示词与工具，旋钮另行记录）。
 * 事实来源: docs/SCAFFOLD-CONTRACT.md §4 的 S6；SPEC.md §10.120。
 * 禁止: 在此读取文件或环境以外的状态；禁止把"请求值"当成"生效值"。
 */
import { DEFAULT_MAX_TOOL_CALLS_PER_DECISION } from "./tool-budget.js";

/** Thinking levels the agent runtime accepts. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

/**
 * Default per-decision tool-call budget.
 *
 * **Single source**: the number lives in `tool-budget.ts` (where the counter
 * is implemented); this is only the knob's default. Two copies of a default
 * drift apart silently — and the drift shows up as "the CLI says one number,
 * the runtime uses another".
 */
export const DEFAULT_TOOL_BUDGET = DEFAULT_MAX_TOOL_CALLS_PER_DECISION;

/**
 * Default **action budget**: how many times the framework may ask the model in
 * one run.
 *
 * 为什么是这个旋钮（2026-11-30，D137 的直接推论）：N1 实测同一 seed 的两臂
 * 决策数 17 vs 5 ⇒ 运营利润/**日** 的差被「动作了多少」抬起来 ⇒ ⇒ 「每游戏日」
 * 把「动作了多少」和「动作得多好」混在一起。**动作预算固定**之后，一局能问
 * 几次模型是**预算**（两臂一样），不再是"环境碰巧走了多少天"的副产品。
 *
 * 默认 12（ROADMAP 定的动作预算）：与工具预算（24）一起构成「每局的动作量」。
 */
export const DEFAULT_DECISION_BUDGET = 12;

/**
 * Default base backoff (ms) before retrying a failed model call (D148).
 *
 * 15s 为底、指数退避、上限 300s ⇒ 连续 6 次失败覆盖约 13 分钟。
 */
export const DEFAULT_FAILURE_BACKOFF_MS = 15_000;

/**
 * Default **decision cadence**: game days between two decisions (0 = off).
 *
 * 为什么默认是 0（关）（D152）：节拍会改变模型的处境（世界不再在它思考时前进）
 * ⇒ 它是**脚手架变更** ⇒ 旧数据只能当"改前基线"。所以先作为旋钮，
 * 用真实对局验证它真的让窗口可控，再决定要不要变成默认。
 */
export const DEFAULT_DECISION_CADENCE_DAYS = 0;

export interface ScaffoldKnobs {
	thinkingLevel: ThinkingLevelName;
	toolBudget: number;
	/**
	 * Token budget for the conversation handed to the model (0 = no budget).
	 *
	 * 为什么是旋钮（2026-11-29，N1 的账单）：剪枝原本按**条数**算 ⇒ 一条 observe
	 * 的 JSON 就是几千 token ⇒ 每次请求 87–108k ⇒ 一局 65–83 万 token ⇒
	 * **成本随决策数增长**。按 token 剪才有上界。
	 * 默认 0（关）：改了它模型看到的东西就变了 ⇒ ⇒ **先用旋钮测，再决定默认值**
	 * （默认值一翻，旧数据就是"改前基线"）。
	 */
	contextBudgetTokens: number;
	/**
	 * How many times the framework may ask the model in one run (the **action
	 * budget**). 0/unset = the default (12).
	 *
	 * 为什么进 manifest：它决定了「这一局模型有多少次机会」⇒ 两臂预算不同 ⇒
	 * 读数不可比 ⇒ 必须像工具预算一样**记下来**（D137）。
	 */
	decisionBudget: number;
	/**
	 * Base backoff (ms) before retrying after a provider failure (D148).
	 *
	 * 为什么要是旋钮：限流是**外部条件**（provider 的配额），而退避的合适长度
	 * 取决于它 ⇒ 写死一个值就是替 provider 做了决定。默认 15s（指数退避，上限
	 * 300s）⇒ 连续 6 次失败覆盖约 13 分钟 ⇒ 真机上 8 分钟的限流能等到恢复。
	 * 测试与短实验用 100ms 级别（真机测试不能睡 15 秒）。
	 */
	failureBackoffMs: number;
	/**
	 * The decision cadence in game days (0 = off).
	 *
	 * 为什么进 manifest（D152）：节拍决定「模型每次被问时，世界走过多少天」
	 * ⇒ 两臂节拍不同 ⇒ 窗口不同 ⇒ 读数不可比 ⇒ 必须像动作预算一样记下来。
	 */
	cadenceDays: number;
}

/**
 * Resolve the knobs from an environment-like record.
 *
 * Throws on an unknown thinking level or a non-positive / non-numeric budget:
 * a benchmark that silently falls back cannot claim what it ran.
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
