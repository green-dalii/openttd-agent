/**
 * Agent decision loop — orchestrate one decision point (SPEC §4.2).
 *
 * 职责: 在「决策点」采集状态 → 组装**现状 + 因果**（自上次决策以来的变化、
 *   上次动作的结果、压缩后的阶段总结）→ 交给 pi-agent-core Agent 决策 →
 *   执行其工具调用（经注入的 CommandSink，异步非阻塞）→ 记录审计。
 * 为什么这样设计: 框架只呈现事实与能力边界，**不做任何策略引导**；智能全部来自
 *   LLM。真机证据：早先 prompt 里写"施工中就报告并结束回合"，等于替模型做了决定。
 *   见 docs/AGENT-LOOP-AND-CONTROL.md §1/§2。
 * 事实来源: SPEC §4.2（决策循环细粒度）、§4.1（hooks）；
 *   docs/AGENT-LOOP-AND-CONTROL.md §2。
 * 禁止:
 *   - **在 prompt 里给建议、优先级或"应该…"**（§2.4）。文案必须是纯事实。
 *   - 阻塞等待施工完成；在此模块直接触网（provider 由 runtime 注入）。
 *   - 因为有触发器就跳过决策（旧实现"施工中就结束回合"即此类错误）。
 */

/* eslint-disable no-console -- intentional runtime logging */
import type { Agent } from "@earendil-works/pi-agent-core";
import type { DecisionAgent } from "./decision-agent.js";
import type { AgentDeps } from "./types.js";
import type { ExecutorFact, RouteContextFact } from "./decision-context.js";
import type { ScoreFact } from "./score.js";
import { formatRouteStats } from "./route-stats.js";
import { formatScoreFact } from "./score.js";
import { worldFacts } from "./world-facts.js";
import { buildDecisionPrompt } from "./decision-prompt.js";
import {
	buildDecisionContext,
	type ActionRecord,
	type DecisionTracker,
	type DecisionTrigger,
} from "./decision-context.js";

export interface DecisionLoopOptions {
	agent: DecisionAgent;
	deps: AgentDeps;
	/** Max decisions to run before returning (safety bound). */
	maxTurns?: number;
	/** Called after each decision turn for logging/audit. */
	onTurn?: (info: { turn: number; state: Record<string, unknown> }) => void;
}

export interface DecisionLoopResult {
	turns: number;
	/** Final observation the loop saw. */
	lastState: Record<string, unknown>;
}

/**
 * A model call that did not produce an answer (D148).
 *
 * 两类 provider 失败长得一样（`stopReason: "error"`）：限流（429）、鉴权（401）、
 * 网络断。**失败不是动作**：这一轮没有决策、没有工具调用 ⇒ 动作预算不消耗它
 * （D137 的可比性前提），但**它必须留下 provider 的原话**。
 */
export interface DecisionFailure {
	/** The provider's own words (never invented). */
	message: string;
}

/** Everything the loop needs to phrase one decision without steering. */
export interface DecisionRequest {
	trigger: DecisionTrigger;
	tracker: DecisionTracker;
	/** Total game days since run start (for interval scheduling). */
	gameDay?: number;
	/** Compressed stage summaries, oldest first. */
	history?: string[];
	/** Latest executor phase name, if known. */
	phase?: string;
	/** Wall-clock seconds left in the session (episode-boundary fact). */
	secondsRemaining?: number;
	/** Simulated days elapsed in this episode (G1, SPEC §10.68). */
	simulatedDays?: number;
	/** Simulated days left before the episode horizon. */
	gameDaysRemaining?: number;
	/** Economics of lines already ordered (N2-2b); joined hub stats + ledger pairs. */
	routes?: RouteContextFact[];
	/** Construction facts (G2): the process that decides the episode. */
	executor?: ExecutorFact;
	/**
	 * The agent's own score facts (S1): what this run has delivered so far.
	 * Built by the decision loop from the world state at decision time.
	 */
	score?: ScoreFact;
	/**
	 * Run-level `job -> tool` map (D3a/S4): which action ordered each job, so
	 * an executor phase can be joined back to the decision that caused it.
	 */
	jobActions?: Record<number, string>;
}

/**
 * Run one decision: build the context and prompt the agent.
 * The agent calls tools (observe/build_bus_route/...) as it sees fit.
 */
export async function runDecision(
	agent: DecisionAgent,
	deps: AgentDeps,
	req: DecisionRequest,
): Promise<{ state: Record<string, unknown>; plan: DecisionPlan | null; failure?: DecisionFailure }> {
	// D2/S2: the world is projected ONCE, canonically (same fields, same order as
	// observe()) - the model used to see the towns twice in two shapes.
	const facts = worldFacts(deps.state.snapshot());
	const context = buildDecisionContext({
		trigger: req.trigger,
		now: { date: facts.date, companies: facts.companies },
		// The agent's own score (S1). Without it the model is told how runs are
		// scored and never sees what it scored - no self-assessment, no credit
		// assignment. Facts only; the block carries nulls for unknowns.
		...(req.score ? { score: req.score } : {}),
		...(req.jobActions ? { jobActions: req.jobActions } : {}),
		// Candidate towns ride along in EVERY decision context. §10.34 measured the
		// alternative: towns reachable only via observe() meant the model sat through
		// whole games without ever seeing its siting options.
		towns: facts.towns,
		// The cargo world rides along in EVERY decision context (SPEC §10.124):
		// the score is cargo tonnes, and a model that cannot see the cargo has
		// nothing to aim at. Same projection as observe() - one fact, one shape.
		//
		// 货运 F1：货种目录（谁产谁收）与产业坐标也一起走 —— 一条货运线路就是
		// "哪座矿 → 哪座厂"，**没有坐标就选不了线路**，而"谁要煤"是引擎按
		// 集货区算出来的事实，模型看不见就只能猜。
		...(facts.cargoTotals.length > 0 ||
		facts.industries.length > 0 ||
		facts.cargoCatalog.length > 0 ||
		facts.industrySites.length > 0 ||
		facts.freightLinks.length > 0
			? {
					cargo: {
						totals: facts.cargoTotals,
						industries: facts.industries,
						...(facts.cargoCatalog.length > 0 ? { catalog: facts.cargoCatalog } : {}),
						...(facts.industrySites.length > 0 ? { industrySites: facts.industrySites } : {}),
						// 货运 F3：**能装货的产方**。车站收什么货是引擎按集货区算的，
						// 模型看不见"哪里能装煤"就只会提出装不上货的线路。
						...(facts.freightLinks.length > 0 ? { links: facts.freightLinks } : {}),
					},
				}
			: {}),
		...(facts.engines.length > 0 ? { engines: facts.engines } : {}),
		// 货运 F2：本公司口径的货运交付（单轴累计）也一起走 —— 分数是
		// "货物 + 客运"的合计，模型要看货运那一半才知道自己运的是货还是人。
		...(facts.companyCargo ? { companyCargo: facts.companyCargo } : {}),
		// The financing facts ride along too (Issue #13): how much more the
		// company could borrow. The interest rate is **not** here — the engine
		// does not expose it, and a made-up rate would be a lie (D60).
		...(facts.financing.loanCeiling !== null || facts.financing.loanInterval !== null
			? { financing: facts.financing }
			: {}),
		// The game's **pushed events** (Issue #13, S7d): what happened since the
		// world last moved (a vehicle arrived, a vehicle was lost). They ride
		// along so "is my route working?" is visible without a tool call. The
		// list is empty when nothing was pushed - not a fabricated "all fine".
		...(facts.events.length > 0 ? { events: facts.events } : {}),
		// Same lesson, new signal (N2-2b): the economics of the lines already
		// ordered ride along too, so "is my route actually working" is visible
		// without a tool call. A route with no reading yet is simply absent.
		...(req.routes && req.routes.length > 0 ? { routes: req.routes } : {}),
		...(req.executor ? { executor: req.executor } : {}),
		// The episode boundary in BOTH units: wall seconds (how long we will wait)
		// and simulated days (how much world is left). Construction is bounded by
		// simulated time, so the second one is the unit the model must plan in;
		// forwarding only the wall clock was a silent interface gap (G1/D18).
		...((req.secondsRemaining !== undefined ||
			req.simulatedDays !== undefined ||
			req.gameDaysRemaining !== undefined)
			? {
					session: {
						...(req.secondsRemaining !== undefined ? { secondsRemaining: req.secondsRemaining } : {}),
						...(req.simulatedDays !== undefined ? { simulatedDays: req.simulatedDays } : {}),
						...(req.gameDaysRemaining !== undefined ? { gameDaysRemaining: req.gameDaysRemaining } : {}),
					},
				}
			: {}),
		since: req.tracker,
		...(req.gameDay !== undefined ? { gameDay: req.gameDay } : {}),
		...(req.history ? { history: req.history } : {}),
		...(req.phase ? { phase: req.phase } : {}),
	});

	// Make the injected route facts visible in the run log: without this line the
	// only way to know whether the model was ever shown "6 vehicles, 146 waiting,
	// -308 profit" is to trust the code (MEMORY A7: facts left in `details` are
	// invisible; the same trap applies to facts that are built but never logged).
	if (context.routes && context.routes.length > 0) {
		console.log(`[agent] route facts: ${context.routes.map((r) => formatRouteStats(r)).join("; ")}`);
	}

	// Same reason for construction facts (G2): they must be checkable from the run
	// log, not merely believed. "ETC" here is a measured projection at the current
	// rate - the fact that lets the model judge whether a plan fits the episode.
	if (context.executor) {
		const e = context.executor;
		const parts = [
			`job ${e.job}`,
			e.remainingTiles !== null ? `${e.remainingTiles} tiles to go` : "distance unknown",
			e.tilesPerDay !== null ? `${e.tilesPerDay.toFixed(2)} tiles/game-day` : "no advance yet",
			e.etaDays !== null ? `ETA ~${Math.round(e.etaDays)} game days` : "no ETA",
			// Precisely what we measured: a reported stage without a distance does
			// not update this, so it can read stale rather than stalled.
			e.stalledDays !== null ? `tiles-to-go unchanged for ${e.stalledDays} game days` : "not started",
			`${e.jobsSeen} job(s) seen`,
		];
		console.log(`[agent] executor facts: ${parts.join(", ")}`);
	}

	// Same reason for the score facts (S1): the model must be able to check
	// from the run log what it was shown, not merely believe it (MEMORY A7).
	if (context.score) {
		console.log(`[agent] score: ${formatScoreFact(context.score)}`);
	}

	// Deltas too (D1b/S3): the whole point of the change is that "not measured"
	// is distinguishable from "no change" - and that is only checkable if the
	// run log shows it.
	{
		const s = context.sinceLastDecision;
		const show = (v: number | null): string => (v === null ? "unknown" : String(v));
		console.log(
			`[agent] deltas: baseline=${s.baselineEstablished ? "established" : "none"}` +
				` money=${show(s.moneyDelta)} income=${show(s.incomeDelta)}` +
				` vehicles=${show(s.vehiclesDelta)} stations=${show(s.stationsDelta)}` +
				` elapsedGameDays=${show(s.elapsedGameDays)}`,
		);
	}

	// D2/S2: the world snapshot is NOT appended as a second message any more.
	// It never reached the model (`convertToLlm` filters `game_observation` out),
	// and the audit trail already records the same snapshot per decision - so
	// every decision used to keep a third copy of the same facts.
	//
	// What the model reads is the prompt below: one canonical projection of the
	// world (same fields and order as observe()).

	// SPEC §4.2 step 2: the model returns a STRUCTURED decision.
	// The framework specifies the *interface* (it must know when to wake the model
	// again) but never the *content* - filling in goal/plan/wait_until is entirely
	// the model's job (docs/AGENT-LOOP-AND-CONTROL.md §2.4).
	const prompt = buildDecisionPrompt(context, req.trigger);

	// A provider that refuses (429 / 401 / network) must not take the run down
	// (D148): the harness lane throws, the bare Agent records an error message.
	// Either way the decision produced **no answer** ⇒ the caller refunds the
	// action budget and retries later, and the reason is kept verbatim.
	let failure: DecisionFailure | undefined;
	try {
		await agent.prompt(prompt);
	} catch (e) {
		failure = { message: describeFailure(e) };
	}
	// The plan is parsed from the transcript the agent actually produced, which
	// is the same data on both paths (bare Agent state vs harness entries).
	const messages = await agent.planMessages();
	if (!failure) {
		const failed = lastFailedAssistant(messages);
		if (failed) failure = failed;
	}
	return {
		state: facts as unknown as Record<string, unknown>,
		plan: failure ? null : extractPlanFromMessages(messages),
		...(failure ? { failure } : {}),
	};
}

/**
 * The last assistant message that failed, if the newest answer failed.
 *
 * 只看**最后一条** assistant 消息：更早的失败属于上一轮决策（消息都留在
 * transcript 里），把它们算到这一轮头上会把"这一轮成功了"说成"这一轮失败了"。
 */
function lastFailedAssistant(messages: readonly unknown[]): DecisionFailure | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; stopReason?: string; errorMessage?: string } | null;
		if (!m || m.role !== "assistant") continue;
		if (m.stopReason === "error") {
			return { message: m.errorMessage ?? "the model call failed" };
		}
		return null;
	}
	return null;
}

/** A failure's own words, never invented. */
function describeFailure(e: unknown): string {
	if (e && typeof e === "object") {
		const err = e as { message?: unknown; reason?: unknown; type?: unknown };
		if (typeof err.message === "string" && err.message !== "") return err.message;
		if (typeof err.reason === "string" && err.reason !== "") return err.reason;
		if (typeof err.type === "string" && err.type !== "") return err.type;
	}
	return String(e);
}

/** A structured decision as defined by SPEC §4.2 step 2. */
export interface DecisionPlan {
	goal?: string;
	plan?: string[];
	immediate_action?: string;
	wait_until?: { game_days?: number; condition?: string } | null;
	rationale?: string;
}

/**
 * Pull the plan JSON out of the model's reply.
 *
 * Never throws and never fabricates: a model that only calls tools (or answers in
 * prose) yields `null`, and the scheduler falls back to its monthly beat. Parsing
 * failure must not stop the run (docs/AGENT-LOOP-AND-CONTROL.md §2.1.1).
 */
export function extractPlan(agent: Agent): DecisionPlan | null {
	return extractPlanFromMessages(agent.state.messages);
}

/** Same parser, transcript-agnostic (harness lanes pass their own entries). */
export function extractPlanFromMessages(raw: readonly unknown[]): DecisionPlan | null {
	const msgs = raw as { role?: string; content?: unknown }[];
	for (let i = msgs.length - 1; i >= 0; i--) {
		const m = msgs[i];
		if (!m) continue;
		// Never cross back past the current decision's user prompt into an older decision (#122).
		if (m.role === "user") break;
		if (m.role !== "assistant") continue;
		const text = textOf(m.content);
		if (!text) continue;
		const parsed = parsePlanFrom(text);
		if (parsed) return parsed;
	}
	return null;
}

/** Concatenate the text parts of an assistant message. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text"
			? String((c as { text?: unknown }).text ?? "")
			: ""))
		.join("");
}

/** Find the last JSON object in the text that looks like a plan. */
function parsePlanFrom(text: string): DecisionPlan | null {
	const starts: number[] = [];
	for (let i = 0; i < text.length; i++) if (text[i] === "{") starts.push(i);
	// Scan from the right: the plan is normally the final JSON block.
	for (let s = starts.length - 1; s >= 0; s--) {
		const from = starts[s]!;
		const end = matchingBrace(text, from);
		if (end < 0) continue;
		try {
			const obj = JSON.parse(text.slice(from, end + 1)) as DecisionPlan;
			// Only accept objects that actually carry decision fields, so an
			// unrelated JSON blob (e.g. an echoed observation) is ignored.
			if (obj && typeof obj === "object" &&
				("goal" in obj || "wait_until" in obj || "plan" in obj || "rationale" in obj)) {
				return obj;
			}
		} catch {
			/* try an earlier brace */
		}
	}
	return null;
}

/** Index of the brace matching the one at `from`, or -1. */
function matchingBrace(text: string, from: number): number {
	let depth = 0;
	let inStr = false;
	let esc = false;
	for (let i = from; i < text.length; i++) {
		const ch = text[i]!;
		if (inStr) {
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') inStr = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * Drive up to `maxTurns` decisions. Callers normally drive one decision per
 * scheduler tick (see scheduler.ts) rather than looping tightly, because
 * construction is asynchronous.
 */
export async function runDecisionLoop(opts: DecisionLoopOptions): Promise<DecisionLoopResult> {
	const maxTurns = opts.maxTurns ?? 1;
	let turns = 0;
	let lastState: Record<string, unknown> = {};
	for (let i = 0; i < maxTurns; i++) {
		const r = await runDecision(opts.agent, opts.deps, {
			trigger: "interval",
			tracker: { baseline: null, phases: [], actions: [], notableEvents: [] },
		});
		lastState = r.state;
		turns++;
		opts.onTurn?.({ turn: turns, state: lastState });
	}
	return { turns, lastState };
}

/** Re-export for callers that only need the action shape. */
export type { ActionRecord };
