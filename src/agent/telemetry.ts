/**
 * Agent telemetry — accumulate pi-agent-core AgentEvents into a dashboard model.
 *
 * 职责: 把 Agent 的事件流（message/thinking/tool）累积成**只读快照**：
 *   token 用量（总量/按 turn/按 tool）、思考文本、每步记录、阶段统计。
 *   供 Web dashboard 与 session 归档消费（契约见 docs/DASHBOARD-API.md §2.3）。
 * 事实来源: pi-agent-core AgentEvent（types.d.ts）；pi-ai AssistantMessage.usage /
 *   AssistantMessageEvent（thinking_delta 等）。
 * 禁止: IO/网络/定时器；不持有 Agent 引用（只吃事件）；不抛异常（坏事件忽略）。
 */

import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { isBudgetRefusal } from "./tool-budget.js";

/* ----------------------------- wire types ----------------------------- */

/** Token/cost accounting for one scope (mirrors docs §2.1). */
export interface UsageView {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	totalTokens: number;
	costTotal: number;
}

/** One observable step: an assistant message or a tool execution (§2.2). */
export interface StepRecord {
	id: string;
	ts: number;
	turn: number;
	kind: "message" | "tool";
	text?: string;
	thinking?: string;
	model?: string;
	provider?: string;
	stopReason?: string;
	/**
	 * The provider's own words when the call failed (D148).
	 *
	 * 为什么必须有：限流（429）、鉴权（401）、网络断——在 step 里**长得一模一样**
	 * （`stopReason: "error"`）⇒ 没有这句话，事后分析分不出"被限流"和"程序坏了"，
	 * 页面上也只能说"agent 不动了"而说不出**为什么**。
	 */
	errorMessage?: string;
	/**
	 * The call was **refused by the framework** (the per-decision tool budget
	 * was spent) instead of running and failing (D151).
	 *
	 * 为什么要有这个标记：一次工具调用有三种结局——执行成功 / 执行了但报错 /
	 * **根本没执行**（预算拒绝）。后两种在事件里都是 `isError: true`，
	 * 不分开的话"工具失败率"会把框架的拒绝算成模型的错。
	 */
	budgetBlocked?: boolean;
	usage?: UsageView;
	tool?: string;
	args?: unknown;
	ok?: boolean;
	summary?: string;
	data?: Record<string, unknown>;
	durationMs?: number;
}

/** Full telemetry snapshot handed to the dashboard (§2.3). */
export interface TelemetrySnapshot {
	sessionId: string | null;
	startedAt: number;
	lastActivityAt: number;
	turns: number;
	activeTurn: number;
	steps: StepRecord[];
	usage: {
		total: UsageView;
		/**
		 * Largest single request prompt in this session (G6).
		 *
		 * 为什么需要：`total` 是**累计**，无法回答"离模型上下文窗口还有多远"——
		 * 而那是决定"要不要压缩上下文"的唯一事实。缺失时 `tokens` 为 0、`turn` 为 null
		 * （"没测到"≠"很小"）。
		 */
		peakRequest: { tokens: number; turn: number | null };
		byTurn: { turn: number; usage: UsageView; steps: number }[];
		byTool: { tool: string; calls: number; failures: number; avgDurationMs: number }[];
	};
	totals: {
		decisions: number;
		messages: number;
		toolCalls: number;
		toolFailures: number;
		/**
		 * Tool calls the framework **refused** because the per-decision budget
		 * was spent (D151). Not a model mistake, not a tool failure.
		 */
		budgetBlocks: number;
		/**
		 * Provider retries and runtime faults (D6b).
		 *
		 * 为什么必须是独立计数：一次"重试后成功"的调用在 token 与步骤上看起来
		 * 与一次顺利调用完全一样，但它是**不同的实验条件**。没有这两个数，
		 * "这局很慢/很贵"就只能归因于模型，而无法排除传输层。
		 */
		retries: number;
		faults: number;
	};
	/**
	 * The run's action budget and how it was spent (D137/D148).
	 *
	 * `answers` = the model's answers (the **actions**); `failures` = the calls
	 * that produced nothing (rate limit, network). A failure is **not** an
	 * action, but it must be visible - otherwise "the agent did nothing" has
	 * no reason attached.
	 */
	action: { budget: number | null; answers: number; failures: number };
	/** Most recent retries/faults, newest last (bounded; messages only, no payloads). */
	recentRuntimeIssues: { ts: number; kind: "retry" | "fault"; message: string }[];
	/**
	 * While the provider is failing and the loop is backing off, the current
	 * retry state (2026-12-22 真机事故：退避 15s→300s 期间页面没有任何"在重试"
	 * 的事实，owner 只能看到 agent 不动 ⇒ 以为卡死）。
	 * null = 没有正在重试（正常或已恢复）。
	 */
	providerRetry: {
		consecutiveFailures: number;
		maxFailures: number;
		nextRetryAtMs: number;
		lastError: string;
	} | null;
	recentThinking: { turn: number; ts: number; text: string }[];
	brain: {
		provider: string | null;
		model: string | null;
		kind: "real" | "faux" | null;
		/**
		 * Whether `usage.total.costTotal` is a measurement. False for custom
		 * endpoints registered with zero prices - showing those as $0.00
		 * would claim the run was free.
		 */
		costKnown?: boolean;
		/**
		 * **Which** gap the spend is in, when it is not measurable (P3-4).
		 *
		 * `no_price_table` (there is no price for this model) and
		 * `incomplete_price_table` (the operator's price does not cover both
		 * charged kinds) are two different things to fix ⇒ the page must be
		 * able to tell them apart.
		 */
		costUnknownReason?: "no_price_table" | "incomplete_price_table" | null;
		/**
		 * The model the provider actually served (D3b/S9): a gateway may answer
		 * with a different model than the one requested - the requested name is
		 * not evidence.
		 */
		servedModel?: string | null;
	};
}

export interface TelemetryOptions {
	/** Max retained steps (default 400, oldest dropped). */
	limit?: number;
	sessionId?: string;
}

const DEFAULT_LIMIT = 400;
const RECENT_THINKING = 5;

function zeroUsage(): UsageView {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		reasoning: 0,
		totalTokens: 0,
		costTotal: 0,
	};
}

/** Defensive numeric read: undefined/NaN → 0. */
function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * The text of a failed tool call (D151).
 *
 * 两种形状：我们的工具把原因放在 `details.summary`；抛异常与框架拒绝把原因
 * 放在 result 的 content 文本里。两者都取，取不到就返回 undefined
 * （"没测到"不等于"没有原因"，也不能凭空编一个）。
 */
function errorTextOf(
	result: unknown,
	details: Record<string, unknown> | undefined,
): string | undefined {
	if (typeof details?.summary === "string" && details.summary.length > 0) return details.summary;
	const content = (result as { content?: { type?: string; text?: string }[] } | undefined)?.content;
	const first = content?.find((c) => c?.type === "text" && typeof c.text === "string");
	return typeof first?.text === "string" && first.text.length > 0 ? first.text : undefined;
}

/** pi-ai Usage → wire view (missing reasoning/cost becomes 0, never undefined). */
export function toUsageView(u: Usage | undefined): UsageView {
	if (!u) return zeroUsage();
	return {
		input: num(u.input),
		output: num(u.output),
		cacheRead: num(u.cacheRead),
		cacheWrite: num(u.cacheWrite),
		reasoning: num(u.reasoning),
		totalTokens: num(u.totalTokens),
		costTotal: num(u.cost?.total),
	};
}

function addUsage(a: UsageView, b: UsageView): UsageView {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		reasoning: a.reasoning + b.reasoning,
		totalTokens: a.totalTokens + b.totalTokens,
		costTotal: a.costTotal + b.costTotal,
	};
}

/** Concatenate an assistant message's content blocks by kind. */
function joinContent(msg: AssistantMessage, kind: "text" | "thinking"): string {
	const parts: string[] = [];
	for (const block of msg.content ?? []) {
		if (kind === "text" && block.type === "text") parts.push(block.text ?? "");
		if (kind === "thinking" && block.type === "thinking") parts.push(block.thinking ?? "");
	}
	return parts.join("").trim();
}

/** In-flight message being streamed. */
interface PendingMessage {
	thinking: string;
	text: string;
	ts: number;
	turn: number;
}

/** In-flight tool execution. */
interface PendingTool {
	tool: string;
	args: unknown;
	startedAt: number;
	turn: number;
}

/**
 * Accumulates AgentEvents. Pure in-memory; safe to call from a signal handler
 * of `Agent.subscribe()` (never throws, never awaits).
 */
export class Telemetry {
	private readonly limit: number;
	private readonly sessionId: string | null;
	private readonly startedAt = Date.now();

	private steps: StepRecord[] = [];
	private pendingMsg: PendingMessage | null = null;
	private pendingTools = new Map<string, PendingTool>();
	private recentThinking: { turn: number; ts: number; text: string }[] = [];

	private activeTurn = 0;
	private turns = 0;
	private decisions = 0;
	private messages = 0;
	private toolCalls = 0;
	private toolFailures = 0;
	/** Calls refused by the framework (per-decision tool budget spent). */
	private budgetBlocks = 0;
	private totalsRetries = 0;
	private totalsFaults = 0;
	/** The action budget of this run (null = unknown). */
	private actionBudget: number | null = null;
	/** Model answers so far (the budget's unit). */
	private actionAnswers = 0;
	/** Attempts that produced no answer (rate limit, network, ...). */
	private actionFailures = 0;
	/** Bounded list of retries/faults: the dashboard shows the last few, not all. */
	private runtimeIssues: { ts: number; kind: "retry" | "fault"; message: string }[] = [];
	private lastActivityAt = Date.now();

	private totalUsage: UsageView = zeroUsage();
	private peakRequest: { tokens: number; turn: number | null } = { tokens: 0, turn: null };
	private turnUsage = new Map<number, { usage: UsageView; steps: number }>();
	private toolStats = new Map<string, { calls: number; failures: number; totalMs: number }>();
	private brain: {
		provider: string | null;
		model: string | null;
		kind: "real" | "faux" | null;
		/**
		 * Whether `usage.total.costTotal` is a measurement. False for custom
		 * endpoints registered with zero prices - showing those as $0.00
		 * would claim the run was free.
		 */
		costKnown?: boolean;
		/**
		 * **Which** gap the spend is in, when it is not measurable (P3-4).
		 *
		 * `no_price_table` (there is no price) and `incomplete_price_table`
		 * (the operator's price does not cover both charged kinds) are two
		 * different things to fix ⇒ the page must be able to tell them apart.
		 */
		costUnknownReason?: "no_price_table" | "incomplete_price_table" | null;
		servedModel?: string | null;
	} = {
		provider: null,
		model: null,
		kind: null,
	};

	private seq = 0;

	/** Fired with each completed step (runner: audit JSONL + WS push). */
	onStep?: (rec: StepRecord) => void;
	/** Fired on any observable change (runner: throttled broadcast). */
	onActivity?: () => void;

	constructor(opts: TelemetryOptions = {}) {
		this.limit = opts.limit ?? DEFAULT_LIMIT;
		this.sessionId = opts.sessionId ?? null;
	}

	/** Record which brain drives this session (shown in the dashboard header). */
	setBrain(b: {
		provider: string;
		model: string;
		kind: "real" | "faux";
		costKnown?: boolean;
		costUnknownReason?: "no_price_table" | "incomplete_price_table" | null;
	}): void {
		// `costKnown === false` means "this model has no price table": the cost
		// column must read as unknown, not as $0.00 (MEMORY D60).
		this.brain = {
			provider: b.provider,
			model: b.model,
			kind: b.kind,
			costKnown: b.costKnown ?? false,
			costUnknownReason: b.costUnknownReason ?? null,
		};
		this.touch();
	}

	/** Count one decision point (call right before prompting the agent). */
	decisionPoint(): void {
		this.decisions++;
		this.touch();
	}

	/**
	 * The run's **action budget** (D137): how many model answers it may take.
	 */
	setActionBudget(budget: number): void {
		this.actionBudget = Number.isFinite(budget) && budget > 0 ? budget : null;
		this.touch();
	}

	/**
	 * One decision's outcome: did the model **answer** (the budget's unit)?
	 *
	 * 失败（限流/网络）**不是动作** ⇒ 不消耗预算（D148）；但它要被数出来，
	 * 否则"这一局做了 12 个动作"会掩盖"其中 7 次是限流"。
	 */
	private providerRetryState: TelemetrySnapshot["providerRetry"] = null;

	/** Provider failed again: publish the retry state (page shows "retrying", not "hung"). */
	noteProviderFailure(consecutiveFailures: number, maxFailures: number, backoffMs: number, lastError: string): void {
		this.providerRetryState = {
			consecutiveFailures,
			maxFailures,
			nextRetryAtMs: Date.now() + Math.max(0, backoffMs),
			lastError,
		};
		this.touch();
	}

	/** The provider answered again: clear the retry state. */
	noteProviderRecovered(): void {
		if (this.providerRetryState === null) return;
		this.providerRetryState = null;
		this.touch();
	}

	noteActionOutcome(answered: boolean): void {
		if (answered) this.actionAnswers += 1;
		else this.actionFailures += 1;
		this.touch();
	}

	/** Consume one pi-agent-core AgentEvent. Best-effort: bad shapes ignored. */
	ingestAgentEvent(ev: AgentEvent): void {
		try {
			const type = (ev as { type?: string }).type;
			switch (type) {
				case "turn_start":
					this.turns++;
					this.activeTurn = this.turns;
					break;
				case "message_start": {
					const msg = (ev as { message?: AssistantMessage }).message;
					this.pendingMsg = {
						thinking: "",
						text: "",
						ts: Date.now(),
						turn: this.activeTurn || this.turns || 1,
					};
					void msg; // deltas accumulate; the end event carries usage
					break;
				}
				case "message_update": {
					const inner = (ev as { assistantMessageEvent?: { type?: string; delta?: string } })
						.assistantMessageEvent;
					if (!inner || !this.pendingMsg) break;
					if (inner.type === "thinking_delta" && typeof inner.delta === "string") {
						this.pendingMsg.thinking += inner.delta;
					} else if (inner.type === "text_delta" && typeof inner.delta === "string") {
						this.pendingMsg.text += inner.delta;
					}
					break;
				}
				case "message_end": {
					const msg = (ev as { message?: AssistantMessage }).message;
					// D3b/S9: the served model (what the provider answered with),
					// which may differ from the requested one.
					const served = msg?.responseModel ?? msg?.model;
					if (typeof served === "string" && served !== "") this.brain.servedModel = served;
					this.finishMessage(msg);
					break;
				}
					break;
				case "tool_execution_start": {
					const e = ev as { toolCallId?: string; toolName?: string; args?: unknown };
					if (!e.toolCallId) break;
					this.pendingTools.set(e.toolCallId, {
						tool: String(e.toolName ?? "unknown"),
						args: e.args,
						startedAt: Date.now(),
						turn: this.activeTurn || this.turns || 1,
					});
					break;
				}
				case "retry": {
					// Harness `retry_scheduled` (D6b): a provider call failed and will
					// be attempted again. Counted so "slow" stays attributable.
					this.totalsRetries += 1;
					const e = ev as { attempt?: number; maxAttempts?: number; message?: string };
					this.pushRuntimeIssue(
						"retry",
						`attempt ${e.attempt ?? "?"}/${e.maxAttempts ?? "?"}: ${e.message ?? "provider error"}`,
					);
					break;
				}
				case "retry_end": {
					const e = ev as { success?: boolean; attempt?: number; finalError?: string };
					if (e.success === true) {
						this.noteProviderRecovered();
					} else {
						this.totalsFaults += 1;
						this.pushRuntimeIssue(
							"fault",
							`retry exhausted after attempt ${e.attempt ?? "?"}: ${e.finalError ?? "provider error"}`,
						);
					}
					break;
				}
				case "fault": {
					// Harness `fault` / `handler_error`: the runtime itself broke.
					this.totalsFaults += 1;
					const e = ev as { message?: string; code?: string };
					this.pushRuntimeIssue("fault", e.message ?? e.code ?? "runtime fault");
					break;
				}
				case "tool_execution_end":
					this.finishTool(ev as {
						toolCallId?: string;
						toolName?: string;
						result?: unknown;
						isError?: boolean;
					});
					break;
				default:
					return; // agent_start/agent_end/turn_end/... not tracked
			}
			this.touch();
		} catch {
			/* telemetry must never break the agent loop */
		}
	}

	/** Current immutable snapshot (fresh arrays; safe to JSON-serialize). */
	snapshot(): TelemetrySnapshot {
		return {
			sessionId: this.sessionId,
			startedAt: this.startedAt,
			lastActivityAt: this.lastActivityAt,
			turns: this.turns,
			activeTurn: this.activeTurn,
			steps: this.steps.map((s) => ({ ...s })),
			usage: {
				total: { ...this.totalUsage },
				peakRequest: { ...this.peakRequest },
				byTurn: [...this.turnUsage.entries()]
					.sort((a, b) => a[0] - b[0])
					.map(([turn, v]) => ({ turn, usage: { ...v.usage }, steps: v.steps })),
				byTool: [...this.toolStats.entries()]
					.map(([tool, v]) => ({
						tool,
						calls: v.calls,
						failures: v.failures,
						avgDurationMs: v.calls ? Math.round(v.totalMs / v.calls) : 0,
					}))
					.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)),
			},
			totals: {
				decisions: this.decisions,
				messages: this.messages,
				toolCalls: this.toolCalls,
				toolFailures: this.toolFailures,
				budgetBlocks: this.budgetBlocks,
				retries: this.totalsRetries,
				faults: this.totalsFaults,
			},
			/**
			 * The action budget and how it was spent (D137/D148).
			 *
			 * `answers` 是**模型给出答案的次数**（动作量）；
			 * `failures` 是**问���失败**的次数（限流/网络）——它们不是动作，
			 * 但必须看得见，否则"agent 不动了"没有原因。
			 */
			action: {
				budget: this.actionBudget,
				answers: this.actionAnswers,
				failures: this.actionFailures,
			},
			recentRuntimeIssues: this.runtimeIssues.map((i) => ({ ...i })),
			providerRetry: this.providerRetryState ? { ...this.providerRetryState } : null,
			recentThinking: this.recentThinking.map((r) => ({ ...r })),
			brain: { ...this.brain },
		};
	}

	/* ------------------------------ internals ------------------------------ */

	private finishMessage(msg: AssistantMessage | undefined): void {
		if (!msg || msg.role !== "assistant") return;
		const pending = this.pendingMsg;
		const turn = pending?.turn ?? (this.activeTurn || this.turns || 1);
		// Prefer streamed deltas; fall back to the final content blocks.
		const thinking = (pending?.thinking || "").trim() || joinContent(msg, "thinking");
		const text = (pending?.text || "").trim() || joinContent(msg, "text");
		const usage = msg.usage ? toUsageView(msg.usage) : undefined;

		const rec: StepRecord = {
			id: this.nextId(),
			ts: Date.now(),
			turn,
			kind: "message",
			text: text || undefined,
			thinking: thinking || undefined,
			model: msg.model,
			provider: msg.provider,
			stopReason: msg.stopReason,
			errorMessage: typeof msg.errorMessage === "string" && msg.errorMessage !== "" ? msg.errorMessage : undefined,
			usage,
		};
		this.messages++;
		this.push(rec);
		// A failed model call is a **fact about the provider**, not a step the
		// agent took: count it as a fault so "the agent did nothing" can be told
		// apart from "the provider refused to answer" (D148).
		if (msg.stopReason === "error") {
			this.totalsFaults += 1;
			this.pushRuntimeIssue("fault", rec.errorMessage ?? "the model call failed");
		}
		if (usage) {
			this.totalUsage = addUsage(this.totalUsage, usage);
			// 峰值 = 本次请求送进模型的 prompt 大小（输入侧三字段之和；reasoning 属于 output）。
			const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
			if (prompt > this.peakRequest.tokens) this.peakRequest = { tokens: prompt, turn };
			const t = this.turnUsage.get(turn) ?? { usage: zeroUsage(), steps: 0 };
			t.usage = addUsage(t.usage, usage);
			this.turnUsage.set(turn, t);
		}
		if (thinking) {
			this.recentThinking = [
				...this.recentThinking,
				{ turn, ts: rec.ts, text: thinking.slice(0, 2000) },
			].slice(-RECENT_THINKING);
		}
		this.pendingMsg = null;
		this.onStep?.(rec);
	}

	private finishTool(e: {
		toolCallId?: string;
		toolName?: string;
		result?: unknown;
		isError?: boolean;
	}): void {
		const id = e.toolCallId;
		const pending = id ? this.pendingTools.get(id) : undefined;
		if (id) this.pendingTools.delete(id);
		const tool = pending?.tool ?? String(e.toolName ?? "unknown");
		const startedAt = pending?.startedAt ?? Date.now();
		const durationMs = Math.max(0, Date.now() - startedAt);
		const details = (e.result as { details?: Record<string, unknown> } | undefined)?.details;
		const ok = e.isError ? false : details?.ok === undefined ? true : Boolean(details.ok);
		// The text of a failure: our tools put it in `details.summary`, a thrown
		// error and a framework refusal put it in the result content (D151).
		const errorText = !ok ? errorTextOf(e.result, details) : undefined;
		const budgetBlocked = !ok && isBudgetRefusal(errorText);

		const rec: StepRecord = {
			id: this.nextId(),
			ts: Date.now(),
			turn: pending?.turn ?? (this.activeTurn || this.turns || 1),
			kind: "tool",
			tool,
			args: pending?.args,
			ok,
			summary: budgetBlocked
				? errorText
				: typeof details?.summary === "string"
					? details.summary
					: undefined,
			data: details?.data as Record<string, unknown> | undefined,
			durationMs,
		};
		if (budgetBlocked) rec.budgetBlocked = true;
		else if (!ok && errorText) rec.errorMessage = errorText;
		this.toolCalls++;
		// A refused call is not a tool failure: it never ran (D151).
		if (!ok) {
			if (budgetBlocked) this.budgetBlocks++;
			else this.toolFailures++;
		}
		const st = this.toolStats.get(tool) ?? { calls: 0, failures: 0, totalMs: 0 };
		st.calls++;
		if (!ok && !budgetBlocked) st.failures++;
		st.totalMs += durationMs;
		this.toolStats.set(tool, st);
		this.push(rec);
		this.onStep?.(rec);
	}

	/** Keep the newest few only: this is a health signal, not an audit log. */
	private pushRuntimeIssue(kind: "retry" | "fault", message: string): void {
		this.runtimeIssues.push({ ts: Date.now(), kind, message });
		if (this.runtimeIssues.length > 10) this.runtimeIssues.shift();
	}

	private push(rec: StepRecord): void {
		this.steps.push(rec);
		if (this.steps.length > this.limit) this.steps = this.steps.slice(-this.limit);
		const t = this.turnUsage.get(rec.turn) ?? { usage: zeroUsage(), steps: 0 };
		if (rec.kind === "tool") {
			t.steps++;
			this.turnUsage.set(rec.turn, t);
		}
	}

	private nextId(): string {
		this.seq++;
		return `s${this.seq}`;
	}

	private touch(): void {
		this.lastActivityAt = Date.now();
		try {
			this.onActivity?.();
		} catch {
			/* listener errors must not break ingestion */
		}
	}
}
