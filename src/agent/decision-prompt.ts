/**
 * The decision prompt — the text that carries the world's facts to the model.
 *
 * 职责: 把决策上下文（观测面事实）变成提示里的一段文本。**只有这一处**决定
 *   事实块长什么样（提示词与测试都指向这里）。
 * 禁止: 在事实块里加"建议""应该"（RL 铁律：脚手架只给事实，不给策略）。
 *
 * 为什么事实块是**紧凑 JSON**（2026-11-30，PR-1）：
 *   原来用的是 `JSON.stringify(context, null, 1)`（缩进两格）。实测同一份事实
 *   **缩进版比紧凑版大 59%**（7.2k → 11.5k 字符的样本）⇒ 每次决策白送 ~1.5k
 *   token ⇒ 11–17 次决策 ⇒ 一局白送十几万 token。**信息一个没少**（JSON 语义
 *   相同），只是不再用换行和空格。
 */

import type { DecisionTrigger } from "./decision-context.js";

/**
 * The facts block: one canonical projection, compactly encoded.
 *
 * Compact JSON, no indentation: the facts are machine-generated and the model
 * parses them, so whitespace buys nothing and costs a third of the payload.
 */
export function buildDecisionFactsBlock(context: unknown): string {
	return JSON.stringify(context);
}

/** The whole decision prompt (facts + the shape the answer must have). */
export function buildDecisionPrompt(context: unknown, trigger: DecisionTrigger): string {
	return (
		`Decision point (trigger: ${trigger}).\n` +
		`Facts, nothing else is implied by their order:\n` +
		`${buildDecisionFactsBlock(context)}\n\n` +
		`After using any tools you need, state your decision as JSON with these keys:\n` +
		`{"goal": string, "plan": string[], "immediate_action": string, ` +
		`"wait_until": {"game_days": number} | {"condition": string} | null, "rationale": string}\n` +
		`wait_until tells the framework when to ask you again; use null to accept the default beat.`
	);
}
