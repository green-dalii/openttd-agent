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
		// PR-1: the world must not be read twice. The stale copies of the world
		// in the transcript (the old prompts' facts blocks and the old observe
		// dumps) are the world a second time (measured: 8.9k chars each, kept
		// forever) ⇒ they are reduced BEFORE the window and the budget see them.
		const deduped = pruneStaleWorldDumps(messages);
		// Keep the tail. D2/S2: there is no pinned observation any more - the
		// world snapshot used to be appended as a `game_observation` message that
		// never reached the model, while the audit trail recorded the same
		// snapshot. The prompt carries the facts, and it is in the tail.
		const recent =
			deduped.length > keepRecent ? deduped.slice(deduped.length - keepRecent) : deduped;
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

/**
 * Replace the **stale world copies** in the transcript with one line each.
 *
 * 背景（2026-11-30，PR-1）：每次决策的请求里有**两份同样的世界** —— 决策上下文的
 * 规范投影（实测 9.3k 字符）与 transcript 里 observe() 的结果（实测 8.9k 字符）
 * ⇒ 而它们**永久留在 transcript** ⇒ 11–17 次决策 ⇒ 每次请求 87–108k token
 * （N1 的账单）。实测（12 次决策的合成 transcript）：改前峰值请求 53.2k token、
 * 整局 346k；只做紧凑化后 21.6k / 149.6k（**−59%**）。
 *
 * 规则（四条）：
 * 1. **只动当前决策之前的**：当前决策的工具结果留原文 —— agent 必须看得见自己
 *    这一轮刚做了什么（丢了它等于瞎了）。
 * 2. **只动"世界的那一份拷贝"**：旧决策提示里的世界字段（城镇/货种/车型/累计）
 *    与旧 observe 结果都是**过时的事实**，当前提示里已经有新的 ⇒ 删掉的是
 *    **重复**，不是**信息**。旧决策的**行动**（`sinceLastDecision`、模型的话、
 *    工具调用）**一个字都不动**。
 * 3. **结论必须诚实**：说清楚"这是更早那次的观察、当前事实在提示里"，不假装
 *    观测过。
 * 4. **形状不变**：toolResult 仍然是 toolResult（provider 要求每个 tool_use 都有
 *    对应的 tool_result ⇒ 不能只删结果不删调用）。
 */
export function pruneStaleWorldDumps(messages: AgentMessage[]): AgentMessage[] {
	const boundary = lastDecisionBoundary(messages);
	if (boundary < 0) return messages;
	let changed = false;
	const out = messages.map((message, index) => {
		if (index >= boundary) return message;
		if (roleOf(message) === "toolResult") {
			const name = String((message as { toolName?: unknown }).toolName ?? "");
			if (name !== "observe") return message;
			const text = messageText(message);
			if (text.length <= OBSERVE_SUMMARY_THRESHOLD_CHARS) return message;
			changed = true;
			const date = /\bdate=(\S+)/.exec(text)?.[1];
			return {
				...(message as object),
				content: [
					{
						type: "text",
						text:
							`observe (earlier in this game, summarised): the world state of that moment` +
							`${date ? ` (date=${date})` : ""}. The current facts are in this decision's prompt.`,
					},
				],
			} as unknown as AgentMessage;
		}
		if (roleOf(message) === "user") {
			const text = messageText(message);
			if (!text.startsWith(DECISION_PROMPT_MARKER)) return message;
			const slimmed = slimOldDecisionPrompt(text);
			if (slimmed === null) return message;
			changed = true;
			return { ...(message as object), content: slimmed } as unknown as AgentMessage;
		}
		return message;
	});
	return changed ? out : messages;
}

/** Above this size an observe result is a world dump, not a receipt. */
const OBSERVE_SUMMARY_THRESHOLD_CHARS = 1200;

/**
 * The world-carrying keys of a decision context.
 *
 * They are the **current** view of the world; an older decision's copy of them
 * is superseded by the newest prompt, so keeping it only costs tokens.
 */
const WORLD_KEYS = ["towns", "cargo", "engines", "companyCargo", "financing"] as const;

/**
 * Drop the world copy from an OLD decision prompt, keep everything else.
 *
 * Returns null when the prompt does not have the expected shape (then it is
 * left alone — a parser must never mangle a message it does not understand).
 */
function slimOldDecisionPrompt(text: string): string | null {
	const head = "Facts, nothing else is implied by their order:\n";
	const tail = "\n\nAfter using any tools";
	const start = text.indexOf(head);
	const end = text.indexOf(tail);
	if (start < 0 || end < 0 || end <= start) return null;
	const factsText = text.slice(start + head.length, end);
	let facts: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(factsText);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		facts = parsed as Record<string, unknown>;
	} catch {
		return null;
	}
	const kept: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(facts)) {
		if (!(WORLD_KEYS as readonly string[]).includes(key)) kept[key] = value;
	}
	return (
		text.slice(0, start + head.length) +
		`${JSON.stringify(kept)}` +
		text.slice(end)
	);
}

/**
 * The index of the last message that starts a decision, or -1.
 *
 * The decision prompt is the only message that opens a decision ("Decision point
 * (trigger: …)") ⇒ it is the boundary between "this decision" and "history".
 */
function lastDecisionBoundary(messages: AgentMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (roleOf(messages[i]!) === "user" && messageText(messages[i]!).startsWith(DECISION_PROMPT_MARKER)) {
			return i;
		}
	}
	return -1;
}

/** The marker that opens a decision prompt (see `decision-prompt.ts`). */
const DECISION_PROMPT_MARKER = "Decision point (trigger:";

/** The plain text of a message (user/assistant/toolResult all carry it). */
function messageText(message: AgentMessage): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				typeof part === "string"
					? part
					: typeof (part as { text?: unknown })?.text === "string"
						? String((part as { text: string }).text)
						: "",
			)
			.join("");
	}
	return "";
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
