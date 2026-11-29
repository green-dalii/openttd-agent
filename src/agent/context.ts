/**
 * Agent context — transformContext: history pruning + teachable injection.
 *
 * 职责: 在每次 LLM 调用前精简上下文（保留 system + 最近 N 条消息），并为
 *   v0.3 的 lessons/策略库注入预留 hook（SPEC §4.1 transformContext）。
 * 事实来源: SPEC §4.1（剪枝历史 + 注入检索结果）、§5.2（lessons/策略）。
 * 禁止: 在此执行检索 IO（由注入的 provider 负责）；禁止丢弃最近的工具结果
 *   （否则 LLM 看不到自己刚做的事）。
 */

import { estimateTokens, type AgentMessage } from "@earendil-works/pi-agent-core";

export interface PruningOptions {
	/** Max recent messages to keep (excluding injected lessons). Default 40. */
	keepRecent?: number;
	/**
	 * Token budget for the conversation handed to the model (0/absent = no budget).
	 *
	 * 为什么要有它（2026-11-29，N1 的账单）：剪枝原本按**条数**算（最近 40 条），
	 * 而一条 observe 的载荷是几千 token 的 JSON ⇒ 每次请求的上下文高达 87–108k
	 * token ⇒ 11–17 次决策 ⇒ 一局 65–83 万 token ⇒ **成本随决策数近似线性地涨**。
	 * 按 token 剪 ⇒ 每次请求的上下文有上界 ⇒ 成本变成「决策数 × 有界的上下文」。
	 */
	maxContextTokens?: number;
	/**
	 * Optional lesson provider (v0.3). Returns short strings to inject as a
	 * system-ish reminder before the recent window. Absent = no injection.
	 */
	lessonsProvider?: () => string[] | Promise<string[]>;
	/**
	 * The agent's own measured scores in earlier comparable games (S5).
	 *
	 * A fact block (numbers + measurement conditions), returned as one string.
	 * `null` = nothing comparable to report, and then nothing is injected - an
	 * empty block would read as "you scored nothing before", which is a
	 * different claim.
	 */
	scoreHistoryProvider?: () => string | null | Promise<string | null>;
}

/**
 * Build a transformContext function: prune to the recent window and inject
 * lessons (when a provider is configured). Pure given inputs — unit-testable.
 */
export function pruningTransformContext(
	opts: PruningOptions = {},
): (messages: AgentMessage[]) => Promise<AgentMessage[]> {
	const keepRecent = opts.keepRecent ?? 40;
	return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
		const lessons = opts.lessonsProvider ? await opts.lessonsProvider() : [];
		const scoreHistory = opts.scoreHistoryProvider ? await opts.scoreHistoryProvider() : null;
		// Keep the tail. D2/S2: there is no pinned observation any more - the
		// world snapshot used to be appended as a `game_observation` message that
		// never reached the model, while the audit trail recorded the same
		// snapshot. The prompt carries the facts, and it is in the tail.
		const recent = messages.length > keepRecent ? messages.slice(messages.length - keepRecent) : messages;
		// The token budget is applied **after** the message window: the window says
		// "how much history", the budget says "how many tokens" — the window alone
		// does not bound the cost (a single message can carry 5k tokens).
		const budgeted = trimToTokenBudget(recent, opts.maxContextTokens ?? 0);
		const reminders: AgentMessage[] = [];
		// The agent's own trajectory first (S5): the most concrete self-assessment
		// fact there is. Facts only - no verdict about them.
		if (scoreHistory) {
			reminders.push({ role: "user", content: scoreHistory } as AgentMessage);
		}
		if (lessons.length > 0) {
			reminders.push({
				role: "user",
				content: `Recorded outcomes from your own previous games:\n- ${lessons.join("\n- ")}`,
			} as AgentMessage);
		}
		if (reminders.length === 0) return budgeted;
		return [...reminders, ...budgeted];
	};
}

/** The role of an agent message ("user" | "assistant" | "toolResult" | other). */
function roleOf(message: AgentMessage): string {
	return String((message as { role?: unknown }).role ?? "");
}

/**
 * Keep the newest messages that fit the token budget.
 *
 * 两条硬规则（都是"模型还能不能干活"的问题，不是好看问题）：
 * 1. **窗口不能以孤立的 toolResult 开头**（它的 assistant/toolCall 已被丢掉 ⇒
 *    provider 会拒绝这个形状）。
 * 2. **当前这一次决策必须看得见**：哪怕它自己就超预算，也要把最后一个 user
 *    消息之后的内容全部留着 —— agent 看不见自己这一轮在做什么，等于瞎了。
 *
 * @param messages the tail to trim (already windowed)
 * @param maxTokens budget in tokens; 0 or less = no budget
 */
export function trimToTokenBudget(messages: AgentMessage[], maxTokens: number): AgentMessage[] {
	if (!Number.isFinite(maxTokens) || maxTokens <= 0) return messages;
	let used = 0;
	let cut = messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		const tokens = estimateTokens(messages[i]!);
		if (used + tokens > maxTokens) break;
		used += tokens;
		cut = i;
	}
	// Rule 1: no orphan tool result at the head of the window.
	while (cut < messages.length && roleOf(messages[cut]!) === "toolResult") cut++;
	// Rule 2: the current decision must survive.
	let lastUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (roleOf(messages[i]!) === "user") {
			lastUser = i;
			break;
		}
	}
	if (lastUser >= 0 && cut > lastUser) cut = lastUser;
	return messages.slice(cut);
}
