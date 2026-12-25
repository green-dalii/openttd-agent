/**
 * Agent runtime — assemble a pi-agent-core Agent for OpenTTD (SPEC §4.1).
 *
 * 职责: 装配 Agent(streamFn + tools + convertToLlm + transformContext) 并把
 *   决策循环需要的 hooks（beforeToolCall 预检 / afterToolCall 审计）接好。
 *   streamFn 由调用方注入 —— 生产用真实 provider，测试用 pi-ai 的 faux provider
 *   （见 test/unit/agent-runtime.test.ts），因此本模块单测不触网。
 * 事实来源: SPEC §4.1-§4.2；pi-agent-core AgentOptions/AgentState；ADR §10.74。
 * 禁止: 在此直接创建网络 provider；禁止等待施工完成（异步由 loop 编排）。
 *
 * R1（2026-09-18，ADR §10.74 "库的默认值不是契约"）在这里补了三件库已提供、
 * 而框架原先没用的事：
 *   1. **每决策工具预算**：`beforeToolCall` 是唯一能让模型"看到拒绝理由"的位置，
 *      实测出现过 193 次工具调用/局（17.5 次/决策，正常 2–3）；
 *   2. **`sessionId`**：provider 提示缓存（每决策 15–56k tokens）；
 *   3. **deliberation 档位**（`thinkingLevel`/`thinkingBudgets`）：默认保持 "off"，
 *      以便"有无 deliberation"能被当作可测变量。
 * 变更型工具的**执行顺序**由工具自己声明 `executionMode:"sequential"`（见 tools/index.ts）——
 * 游戏按 FIFO 应用命令，并发会打乱台账顺序。
 */

import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage, AgentTool, BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import type { Model, ThinkingBudgets } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentDeps, ActionResult } from "./types.js";
import { createTools } from "./tools/index.js";
import { DEFAULT_MAX_TOOL_CALLS_PER_DECISION, ToolBudget } from "./tool-budget.js";

/**
 * System prompt: role, world mechanics, and the interaction protocol — nothing else.
 *
 * 边界（用户明确要求, 2026-09-12）:框架只给**事实与因果**与**协议**,
 * **不给策略**。曾经这里写着 "Do NOT issue the same command repeatedly"、
 * "Prefer one solid route over many half-built ones"、"add vehicles when queues grow"
 * —— 那些读起来很合理,但它们把 agent 的探索空间直接删掉了。
 * 被剧透的 agent 不会去试错,也就没有可学的教训。
 * 何时该重发命令、该铺几条线、什么时候加车 —— 都留给它自己从观察里得出来。
 */
export const SYSTEM_PROMPT = `You are an autonomous agent playing OpenTTD (a transport tycoon game) through a fixed tool API.

Objective: operate and grow a transport company.

How this project scores a run (a fact about the environment, not advice):
- Primary metric: operating profit per game day (vehicle transport revenue minus vehicle running
  costs, excluding upfront construction spend and loan interest) measured over the fixed horizon
  stated in the decision context.
- Companion metric: deliveries per game day (cargo AND passengers delivered over the horizon).
- Accounting note: building spends cash up front and loans accrue interest, so a company's
  year-to-date income is normally negative while routes are being built - a negative income does
  not by itself mean the routes are not working.

How the world works (mechanics, not instructions):
- Actions are ASYNCHRONOUS. A construction command returns immediately; the in-game executor
  then builds stations, roads, depots and vehicles over several game months and reports typed
  stage events in the decision context.
- Money is real: construction spends cash, and loans accrue interest. Loan changes are explicit
  via set_loan (up to financing.loanCeiling in financing.loanInterval steps).
- Cargo or passengers waiting at a station are demand that has not been served yet.
- A tool result reports the outcome of the REQUEST it was given, which is not the same as the
  resulting change in the world. observe() and inspect_route() report the world.

Protocol:
- Each decision prompt states the JSON shape to answer with.
- A turn ends when you stop calling tools. The framework decides when to wake you again from
  the wait_until you return.
- Commands are applied in the order they are sent, and each construction job runs to completion
  (stations, road, depot, vehicles) before the next one starts unless cancelled with cancel_job.`;

/** Injection points so tests can drive the agent without a network. */
export interface RuntimeOptions {
	deps: AgentDeps;
	/** Stream function (provider). Required by Agent. */
	streamFn: ConstructorParameters<typeof Agent>[0]["streamFn"];
	/** Model used for future turns. */
	model: Model<string>;
	systemPrompt?: string;
	/** Optional context transform (lessons/strategy injection later, §5.2). */
	transformContext?: (messages: AgentMessage[]) => Promise<AgentMessage[]>;
	/** Optional audit hook fired after each tool call. */
	onActionResult?: (tool: string, result: ActionResult) => void;
	/**
	 * Session id forwarded to providers for prompt caching (pi-agent-core `sessionId`).
	 * One id per game run: the system prompt + tool schemas are re-sent on every
	 * decision, so a cache-aware provider can reuse them.
	 */
	sessionId?: string;
	/**
	 * Max tool calls allowed inside ONE decision (a prompt and its answer).
	 * Measured: normal decisions use 2–3; one pathological run used 17.5 per
	 * decision across 193 calls and burned 82% of its arm's tokens. Default 12
	 * leaves room for genuine exploration but cuts a runaway short.
	 */
	maxToolCallsPerDecision?: number;
	/** Deliberation level; `"off"` (default) preserves pre-R1 behaviour. */
	thinkingLevel?: ThinkingLevel;
	thinkingBudgets?: ThinkingBudgets;
}

/**
 * Re-exported so existing importers keep working; the value and the refusal
 * text now live in `tool-budget.ts`, shared with the harness path (D6a) — two
 * copies of the refusal sentence would let the paths diverge silently.
 */
export { DEFAULT_MAX_TOOL_CALLS_PER_DECISION };

/** Convert agent messages → LLM messages: drop UI-only custom messages. */
export function defaultConvertToLlm(messages: AgentMessage[]) {
	return messages.filter((m) => {
		const role = (m as { role?: string }).role;
		// game_observation / action_result are audit/UI-only for now: the LLM
		// sees their effect through tool results, not raw history replay.
		return role !== "game_observation" && role !== "action_result";
	}) as never;
}

/** Handle returned by `createAgent`: the agent plus what telemetry needs from the runtime. */
export interface AgentRuntime {
	agent: Agent;
	tools: AgentTool[];
	/**
	 * Tool calls refused because the per-decision budget was exhausted.
	 * Reported so a run can never silently degrade into "the agent stopped
	 * exploring" without the experiment seeing it (SPEC §10.66 channel health).
	 */
	getBudgetBlocks(): number;
}

/** Build the tools + Agent for a run. */
export function createAgent(opts: RuntimeOptions): AgentRuntime {
	const tools = createTools(opts.deps);
	const budget = new ToolBudget(opts.maxToolCallsPerDecision ?? DEFAULT_MAX_TOOL_CALLS_PER_DECISION);

	const agent = new Agent({
		streamFn: opts.streamFn,
		convertToLlm: defaultConvertToLlm,
		transformContext: opts.transformContext,
		// Provider prompt cache key (ADR §10.74): stable per run.
		sessionId: opts.sessionId,
		thinkingBudgets: opts.thinkingBudgets,
		initialState: {
			systemPrompt: opts.systemPrompt ?? SYSTEM_PROMPT,
			model: opts.model,
			thinkingLevel: opts.thinkingLevel ?? "off",
			tools,
			messages: [],
		},
		// Pre-flight legality check: refuse commands while the game is paused by
		// us without explicit intent (cooldown/validation point, SPEC §4.1).
		beforeToolCall: async (ctx): Promise<BeforeToolCallResult | undefined> => {
			const name = ctx.toolCall.name;
			if (!tools.some((t) => t.name === name)) {
				return { block: true, reason: `unknown tool: ${name}` };
			}
			// Per-decision budget. Blocking (not throwing) is the point: the reason
			// is handed to the model as a tool error, so it can still decide with
			// the observations it already has. Blocked calls do not consume budget.
			//
			// `terminate`（2026-12-01 真机）：预算用完之后**结束这一轮**。
			// 为什么必须：只“拒绝”而不结束 ⇒ 模型继续调工具 ⇒ 每次都被拒 ⇒
			// 真机上一次决策里 **32 次连续被拒**（56 次调用里只有 24 次真的执行）
			// ⇒ 每次被拒都要再发一次请求 ⇒ **token 被拒绝本身吃掉**（该次决策
			// 545k token 的一半）⇒ ⇒ 拒绝之后这一轮就该收尾（让模型给出答案）。
			const refusal = budget.admit();
			return refusal === undefined ? undefined : { block: true, reason: refusal, terminate: true };
		},
		afterToolCall: async (ctx) => {
			const details = ctx.result?.details as ActionResult | undefined;
			if (details && opts.onActionResult) {
				opts.onActionResult(ctx.toolCall.name, details);
			}
			return undefined;
		},
	});

	// One decision = one prompt→answer. `agent_start` is emitted once per run
	// before any tool preflight, so the budget resets exactly at that boundary
	// without the caller having to remember to do it.
	agent.subscribe((event) => {
		if (event.type === "agent_start") budget.reset();
	});

	return { agent, tools, getBudgetBlocks: () => budget.blocked };
}
