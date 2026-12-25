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
	const maxTokens = opts.maxContextTokens ?? 0;
	// Freeze the opening memory + score-history block ONCE per episode so:
	// (1) the provider KV prefix cache is never invalidated by mid-run drift,
	// (2) synchronous disk reads (scoreHistoryProvider) never repeat per turn,
	// (3) score history + lessons merge into ONE prefix user message instead of
	//     stacking consecutive user reminders (#125).
	let reminderResolved = false;
	let frozenReminder: AgentMessage | null = null;

	return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
		if (!reminderResolved) {
			const lessons = opts.lessonsProvider ? await opts.lessonsProvider() : [];
			const scoreHistory = opts.scoreHistoryProvider ? await opts.scoreHistoryProvider() : null;
			const parts: string[] = [];
			if (scoreHistory) parts.push(scoreHistory);
			if (lessons.length > 0) {
				parts.push(`Recorded outcomes from your own previous games:\n- ${lessons.join("\n- ")}`);
			}
			frozenReminder =
				parts.length > 0 ? ({ role: "user", content: parts.join("\n\n") } as AgentMessage) : null;
			reminderResolved = true;
		}

		// Append-only KV-cache preservation (#125):
		// While the conversation fits within both `keepRecent` and `maxContextTokens`,
		// leave all prior messages byte-identical so the provider reuses its KV prefix
		// cache across turns. Run checkpoint compaction (`pruneStaleWorldDumps` +
		// boundary window + token trim) ONLY when an overflow actually occurs.
		const overCount = keepRecent > 0 && messages.length > keepRecent;
		const totalTokens =
			maxTokens > 0 ? messages.reduce((sum, m) => sum + estimateTokens(m), 0) : 0;
		const overTokens = maxTokens > 0 && totalTokens > maxTokens;

		let body: AgentMessage[];
		if (!overCount && !overTokens) {
			body = messages;
		} else {
			const deduped = pruneStaleWorldDumps(messages);
			const windowed = windowAtDecisionBoundary(deduped, keepRecent);
			const recent = windowed.length === deduped.length ? deduped : windowed;
			body = trimToTokenBudget(recent, maxTokens);
		}
		if (!frozenReminder) return body;
		return [frozenReminder, ...body];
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

/**
 * The last N messages, cut at a **decision boundary**.
 *
 * 为什么（2026-12-01 真机，D149）：窗口原来只是 `slice(length - N)` ⇒ 切点可能
 * 落在一次工具调用的中间 ⇒ 请求里留下一个**没有 tool_use 的 toolResult**
 * ⇒ provider 拒绝（400 "tool result's tool id … not found"）⇒ **整轮决策作废**
 * （真机：29 次工具调用的一轮直接死掉，那一局退化成 1 次决策、0 交付）。
 *
 * ⇒ 切点只能落在一条 **user 消息**（一次决策的开头）上：那样 tool_use 与
 * tool_result 要么都在，要么都不在。
 *
 * ⇒ 一条 user 都没有时（还没开始决策）就**不切**（保持原样）：宁可多发几条，
 * 也不发出一个 provider 会拒绝的形状。
 */
export function windowAtDecisionBoundary(messages: AgentMessage[], keepRecent: number): AgentMessage[] {
	if (keepRecent <= 0 || messages.length <= keepRecent) return messages;
	const start = messages.length - keepRecent;
	// The cut must land on a **user** message (a decision boundary): Anthropic
	// 的形状要求第一条消息是 user，而 tool_use / tool_result 必须成对（D149）。
	// ⇒ 切点 = **不晚于**窗口起点的最后一条 user 消息（窗口因此可能比 keepRecent
	// 长一点：那一次决策的提示与它的轨迹必须一起留下）。
	let boundary = -1;
	for (let i = Math.min(start, messages.length - 1); i >= 0; i--) {
		if (roleOf(messages[i]!) === "user") {
			boundary = i;
			break;
		}
	}
	if (boundary >= 0) return messages.slice(boundary);
	// No user message at all (a transcript without a decision prompt): cut at a
	// point the provider will accept (never on an orphan tool result).
	return messages.slice(safeHeadIndex(messages, start));
}

/**
 * The first index at/after `start` whose message can head a request.
 *
 * A request is acceptable when every tool_use has its tool_result and every
 * tool_result has its tool_use:
 *   - a tool result at the head lost its tool call ⇒ skip it;
 *   - an assistant message whose tool calls have no results in the window ⇒
 *     skip it too (its results would be orphans).
 *
 * 只有在**整段 transcript 里没有 user 消息**时才会用到（正常运行时总有决策
 * 提示）⇒ 那时宁可少剪，也不能发出 provider 会拒绝的形状。
 */
function safeHeadIndex(messages: AgentMessage[], start: number): number {
	let i = start;
	while (i < messages.length) {
		const m = messages[i]!;
		const role = roleOf(m);
		if (role === "toolResult") {
			i += 1;
			continue;
		}
		if (role === "assistant") {
			const uses = toolCallIdsOf(m);
			if (uses.length > 0) {
				const have = new Set<string>();
				for (let j = i + 1; j < messages.length; j++) {
					if (roleOf(messages[j]!) !== "toolResult") continue;
					const id = (messages[j] as { toolCallId?: string }).toolCallId;
					if (id) have.add(id);
				}
				if (uses.some((id) => !have.has(id))) {
					i += 1;
					continue;
				}
			}
		}
		break;
	}
	return i;
}

/** The tool-call ids an assistant message carries. */
function toolCallIdsOf(message: AgentMessage): string[] {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return [];
	const ids: string[] = [];
	for (const part of content as { type?: string; id?: string }[]) {
		if (part?.type === "toolCall" && part.id) ids.push(part.id);
	}
	return ids;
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
 * 三条硬规则（都是"模型还能不能干活"的问题，不是好看问题）：
 * 1. **窗口不能以孤立的 toolResult 开头**（它的 assistant/toolCall 已被丢掉 ⇒
 *    provider 会拒绝这个形状）。
 * 2. **当前这一次决策必须看得见**：哪怕它自己就超预算，也要把最后一个 user
 *    消息之后的内容全部留着 —— agent 看不见自己这一轮在做什么，等于瞎了。
 * 3. **切点落在一条 user 消息上**（D149）：Anthropic 的形状要求第一条消息是
 *    user；而且 tool_use 与 tool_result 必须成对（400 "tool result's tool id …
 *    not found"）。
 *
 * ⇒ 规则 2 与规则 3 合起来：**预算削的是"历史"，削不动"当前这一次决策"** ⇒
 * 当前决策的大小由**工具预算**（每次决策几次工具调用）决定，不由上下文预算决定。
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
	// Rule 2: the current decision must survive.
	let lastUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (roleOf(messages[i]!) === "user") {
			lastUser = i;
			break;
		}
	}
	if (lastUser >= 0 && cut > lastUser) cut = lastUser;
	// Rule 1 + 3: the head must be a user message (a decision boundary). A cut
	// that lands on a toolResult would leave it without its tool call.
	while (cut < messages.length && roleOf(messages[cut]!) !== "user") {
		// Only move forward while we are still inside the current decision;
		// the current decision's prompt is the last user message.
		if (lastUser >= 0 && cut >= lastUser) {
			cut = lastUser;
			break;
		}
		cut += 1;
	}
	return messages.slice(cut);
}
