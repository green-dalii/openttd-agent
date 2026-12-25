/**
 * Decision context — what the framework hands the LLM at each decision point.
 *
 * 职责: 组装**事实 + 因果**：现状、自上次决策以来的变化、上次动作的结果、
 *   压缩后的阶段总结（长程记忆）。让模型能判断"我上次改的东西有没有用"。
 * 为什么存在: 没有 `sinceLastDecision`，模型每次只看到孤立快照，无法复盘自己的
 *   动作效果 → 表现为"无脑"（v0.5.0 前真机 Session 已证实）。见
 *   docs/AGENT-LOOP-AND-CONTROL.md §2.2。
 * 事实来源: docs/AGENT-LOOP-AND-CONTROL.md §1/§2。
 * 禁止:
 *   - **给出任何策略、建议、优先级或"应该做什么"**（§2.4）。框架只是框架；
 *     智能必须来自 LLM。文案里出现 "you should"/"recommend" 即违规。
 *   - 依赖 IO、时间或全局状态（纯函数，便于单测）。
 */

import { decodePhaseWindow } from "../game/executor-status.js";
import type { CargoFact, CargoCatalogFact, CompanyCargoFact, EngineFact, FinancingFact, FreightLinkFact, IndustryFact, IndustrySiteFact } from "./world-facts.js";
import type { WorldEventFact } from "../game/world-state.js";

/**
 * One route as the model sees it. `townA/townB` are present only when the
 * ledger knows which towns the job was ordered for (the GS reports economics by
 * job, the ledger knows the pair) - absent fields are absent, never zeroed.
 */
export interface RouteContextFact {
	job: number;
	townA?: number;
	townB?: number;
	fromIndustry?: number;
	toIndustry?: number;
	cargoCarried?: string;
	delivered?: number | null;
	deliveredReason?: string | null;
	vehicles: number;
	waiting: number;
	profit: number;
	gameDate: number;
}

import type { ScoreFact } from "./score.js";
import type { CompanyFact, TownFact } from "./world-facts.js";

/** One company's comparable numbers in the payload. */
/**
 * Model-visible town / company facts.
 *
 * D2/S2: these are the CANONICAL shapes (src/agent/world-facts.ts) - the decision
 * context and `observe()` read the same projection, so the model never sees the
 * same fact in two shapes or two orders.
 */
export type TownSummary = TownFact;
export type CompanyNumbers = CompanyFact;
export type { CargoFact, CargoCatalogFact, EngineFact, FinancingFact, FreightLinkFact, IndustryFact, IndustrySiteFact };

/**
 * Snapshot used as the baseline for the next delta.
 *
 * `null` means "not observed yet" and must stay `null` all the way to the
 * delta: folding it to 0 turns "we have not read this" into "nothing changed"
 * (D60 / contract iron law O2).
 */
export interface NumbersBaseline {
	money: number | null;
	income: number | null;
	vehicles: number | null;
	stations: number | null;
	gameDay: number;
}

/** What the LLM did since the previous decision. */
export interface ActionRecord {
	tool: string;
	ok: boolean;
	summary: string;
	/**
	 * The blueprint job the action ordered (D3a/S4): the join key between what
	 * the model asked for and the executor phases that follow. Absent when the
	 * action did not order anything (a refusal, a read).
	 */
	job?: number;
}

/** Accumulates the window between two decisions. */
export interface DecisionTracker {
	baseline: NumbersBaseline | null;
	phases: string[];
	actions: ActionRecord[];
	notableEvents: string[];
}

export interface DecisionContextInput {
	trigger: DecisionTrigger;
	now: { date: string | null; companies: CompanyNumbers[] };
	/**
	 * The agent's own score facts (S1): what this run has delivered so far and
	 * the conditions it is measured under. Absent = not measured (never zero).
	 */
	score?: ScoreFact;
	/**
	 * Run-level map `job -> tool name` (D3a/S4): which of the agent's own
	 * actions ordered each job. It must outlive a single decision window,
	 * because construction spans many decisions - the order happened in one
	 * window, the phases arrive in later ones.
	 */
	jobActions?: Record<number, string>;
	/**
	 * Candidate towns, largest first. Present in EVERY decision context, not
	 * only inside observe(): the siting choice is the game's central decision
	 * (SPEC §10.34) and a candidate list the model must fetch with a tool call
	 * is a candidate list it often works without. Facts only - ids, population,
	 * position - never a ranking beyond population order.
	 */
	towns?: TownSummary[];
	/**
	 * The cargo world: per-cargo totals and the industries the engine sampled.
	 *
	 * Present in EVERY decision context, for the same measured reason `towns` is
	 * (SPEC §10.34): the score is **cargo tonnes**, so a model that cannot see
	 * the cargo has nothing to aim at. Measured 2026-10-30 (a real model read the
	 * score line, found no cargo in its world, built a passenger line, and the
	 * delivery reading stayed 0). Facts only - labels, ids and counts.
	 */
	cargo?: {
		/** Per-cargo totals across the map. */
		totals: CargoFact[];
		/** The industries the engine sampled (top by production). */
		industries: IndustryFact[];
		/**
		 * 货种目录（货运 F1）：这个货是不是货运、谁产、谁收。
		 *
		 * 引擎算出的事实（`GSIndustryList_CargoProducing` / `_CargoAccepting`）。
		 * 没有它，模型看得见"哪里有煤"却看不见"谁要煤" —— 而车站收什么货是
		 * **引擎按集货区算**的，猜不得。
		 */
		catalog?: CargoCatalogFact[];
		/**
		 * 全部产业的位置与名字（货运 F1）。
		 *
		 * 线路要选"哪座矿 → 哪座厂" ⇒ 坐标是必需事实。
		 */
		industrySites?: IndustrySiteFact[];
		/**
		 * 货运**可运链路**（货运 F3）：哪些产方真的装得上货。
		 *
		 * 车站收什么货是**引擎按集货区**算的（真机探针：矿场旁的车站**不收煤**）
		 * ⇒ 没有这条事实，模型看得见"哪里有煤"却看不见"哪里能装煤"，
		 * 只会反复提出根本装不上货的线路。
		 */
		links?: FreightLinkFact[];
	};
	/**
	 * The road engines the game offers (id/name/speed) - the options a fleet can
	 * be built from. Present for the same reason as `cargo` (SPEC §10.124).
	 */
	engines?: EngineFact[];
	/**
	 * 本公司口径的货运交付（货运 F2）：**货运交付到产业**的单轴会话累计。
	 *
	 * 为什么模型要看见它：分数是"货物 + 客运"的合计，这个读数是**货运那一半**
	 * —— 没有它，模型看不出自己运的是货还是人。
	 */
	companyCargo?: CompanyCargoFact;
	/**
	 * The financing facts: how much more the company could borrow and the game's
	 * loan interval. The **interest rate is not exposed by the engine**, so it is
	 * absent rather than guessed (Issue #13 / D60).
	 *
	 * 2026-11-03：**这两个输入以前被静默丢掉**（见下方输出类型的注释）。
	 */
	financing?: FinancingFact;
	/**
	 * The game's pushed events (Issue #13, S7d): a vehicle was lost, the first
	 * vehicle reached a station… **Facts about what happened**, not advice.
	 */
	events?: WorldEventFact[];
	/**
	 * How much wall-clock session remains, in seconds. A FACT about the episode
	 * boundary (like a human knowing how long the session lasts), not advice:
	 * the model uses it to budget its own decisions. Measured failure without it
	 * (2026-09-12, /tmp/cal1): the model spent its first decision exploring,
	 * then asked to sleep until 1950-04-01 - the run ended before it woke, and
	 * its plan ("start with a cheap pair") was never executed.
	 */
	session?: {
		/** Wall-clock seconds left; absent when no wall cap is set. */
		secondsRemaining?: number;
		/**
		 * The clock in SIMULATED units (G1, SPEC §10.68). Construction is bounded
		 * by simulated time, so "will this finish in time?" cannot be answered
		 * with wall seconds - the model needs the unit the work is measured in.
		 */
		simulatedDays?: number;
		gameDaysRemaining?: number;
	};
	since: DecisionTracker;
	/**
	 * Economics of the lines already ordered (NEXT-2 N2-2b): vehicles on the
	 * route, passengers waiting, year-to-date profit, game-day for rate math.
	 * Present in EVERY decision context for the same measured reason `towns` is
	 * (SPEC §10.34): a fact that requires a tool call is a fact the model works
	 * without. Facts only - no target, no advice.
	 */
	routes?: RouteContextFact[];
	/**
	 * Construction facts from the executor (G2, SPEC §10.67 layer 3): tiles still
	 * to go, measured tiles/game day, ETA in game days, and how long the road has
	 * NOT advanced. The episode is decided by this process, so leaving it out left
	 * the agent to fill the blind spot with polling (193 tool calls in one run).
	 */
	executor?: ExecutorFact;
	/** Total game days elapsed since run start (for the interval baseline). */
	gameDay?: number;
	/** Compressed stage summaries ("阶段性总结"), oldest first. */
	history?: string[];
	/** Most recent executor phase, for continuity. */
	phase?: string;
}

/**
 * Why the model is being asked. `wait_until` is the model's OWN requested wake-up
 * (SPEC §4.2 step 5: "到达下一决策点或等待条件满足"), so the model controls its
 * own cadence while `interval` remains the framework's fallback beat.
 */
export type DecisionTrigger = "start" | "phase_change" | "wait_until" | "interval" | "event" | "manual";

/** Independent caps so no single list can blow up the context. */
const MAX_PHASES = 12;
const MAX_ACTIONS = 12;
const MAX_EVENTS = 12;
const MAX_HISTORY = 12;

function cap<T>(list: T[], max: number): T[] {
	return list.length > max ? list.slice(list.length - max) : list;
}

/** A fresh window. Pass a baseline to start comparing from that point. */
export function emptyTracker(baseline: NumbersBaseline | null = null): DecisionTracker {
	return { baseline, phases: [], actions: [], notableEvents: [] };
}

/** Record a construction phase transition (world changed on its own). */
export function recordPhase(t: DecisionTracker, phase: string): void {
	if (!phase) return;
	t.phases = cap([...t.phases, phase], MAX_PHASES);
}

/** Record what the LLM did, including failures (never silent, docs §2.4). */
export function recordAction(t: DecisionTracker, action: ActionRecord): void {
	t.actions = cap([...t.actions, action], MAX_ACTIONS);
}

/** Record a notable game event worth the model's attention. */
export function recordEvent(t: DecisionTracker, summary: string): void {
	if (!summary) return;
	t.notableEvents = cap([...t.notableEvents, summary], MAX_EVENTS);
}

/** Signed changes between two sets of numbers. */
/**
 * Difference between two readings of the same quantities.
 *
 * A delta is `null` when either side of it is unknown - a number here would be
 * invented (D60). The caller tells the model separately whether a baseline
 * exists at all (`baselineEstablished`).
 */
export function summarizeDelta(
	from: NumbersBaseline,
	to: NumbersBaseline,
): {
	moneyDelta: number | null;
	incomeDelta: number | null;
	vehiclesDelta: number | null;
	stationsDelta: number | null;
	elapsedGameDays: number | null;
} {
	const diff = (a: number | null, b: number | null): number | null =>
		typeof a === "number" && typeof b === "number" ? b - a : null;
	return {
		moneyDelta: diff(from.money, to.money),
		incomeDelta: diff(from.income, to.income),
		vehiclesDelta: diff(from.vehicles, to.vehicles),
		stationsDelta: diff(from.stations, to.stations),
		elapsedGameDays: diff(from.gameDay, to.gameDay),
	};
}

/** First company's numbers, or zeros (a fresh run may have none yet). */
function leadCompany(companies: CompanyNumbers[]): CompanyNumbers | undefined {
	return companies.find((c) => c.id === 0) ?? companies[0];
}

function numbersOf(c: CompanyNumbers | undefined, gameDay: number): NumbersBaseline {
	return {
		// nulls mean "not observed yet" and stay null: a delta computed from a
		// folded zero claims "no change" where the truth is "no reading" (D60).
		money: c?.money ?? null,
		income: c?.income ?? null,
		vehicles: c?.vehicles ?? null,
		stations: c?.stations ?? null,
		gameDay,
	};
}

/**
 * Build the payload for one decision. Pure: no IO, no clock.
 *
 * The result contains only observations; it never advises (docs §2.4).
 */
/** Construction facts (G2): measured, never advised. */
export interface ExecutorFact {
	/** Job the executor is working on. */
	job: number | null;
	/** Tiles still to go to the far station. */
	remainingTiles: number | null;
	/** Measured tiles per game day (null while the road has not advanced). */
	tilesPerDay: number | null;
	/** Game days to finish at the measured rate. */
	etaDays: number | null;
	/**
	 * Game days since the reported tiles-to-go last CHANGED. Searching does not
	 * count as progress, and phases that carry no distance (heartbeats, station
	 * work) do not refresh it - so this can read stale rather than stalled.
	 */
	stalledDays: number | null;
	/** Distinct jobs this executor has worked on (FIFO evidence). */
	jobsSeen: number;
}

export function buildDecisionContext(input: DecisionContextInput): {
	trigger: DecisionTrigger;
	now: { date: string | null; companies: CompanyNumbers[] };
	towns?: TownSummary[];
	cargo?: {
		totals: CargoFact[];
		industries: IndustryFact[];
		catalog?: CargoCatalogFact[];
		industrySites?: IndustrySiteFact[];
		/** 货运可运链路（货运 F3）：能装货的产方。 */
		links?: FreightLinkFact[];
	};
	engines?: EngineFact[];
	/**
	 * 本公司口径的货运交付（货运 F2）：单轴会话累计 + 计量缺口。
	 *
	 * 缺席 = 这局没有这个通道（watch 模式没有 GS）；**不是** 0。
	 */
	companyCargo?: CompanyCargoFact;
	/**
	 * The financing facts (Issue #13): how much more could be borrowed.
	 *
	 * 2026-11-03：**这个字段以前不在输出里** —— `buildDecisionContext` 接收了
	 * `financing`，却既不在返回类型里声明、也不在返回对象里带上 ⇒ 调用方
	 * （`loop.ts`）把它传进来，然后它就**消失**了。模型只能在 `observe()` 里
	 * 看到融资事实，决策上下文里没有。同一类问题也命中了 `events`。
	 *
	 * 为什么这是"事实没送到"而不是"事实没测到"：读数**已经**在投影里
	 * （`worldFacts().financing`），观测面指纹也已经把它算进去了 ——
	 * 丢的是**投递**，不是测量。修它不改变指纹（指纹量的是投影的形状）。
	 */
	financing?: FinancingFact;
	/**
	 * The game's pushed events (Issue #13, S7d): a vehicle was lost, the first
	 * vehicle reached a station… **事实**，不是建议。
	 *
	 * 2026-11-03：同 `financing` —— 输入被接收，输出里没有。
	 */
	events?: WorldEventFact[];
	session?: {
		/** Wall-clock seconds left; absent when no wall cap is set. */
		secondsRemaining?: number;
		/**
		 * The clock in SIMULATED units (G1, SPEC §10.68). Construction is bounded
		 * by simulated time, so "will this finish in time?" cannot be answered
		 * with wall seconds - the model needs the unit the work is measured in.
		 */
		simulatedDays?: number;
		gameDaysRemaining?: number;
	};
	sinceLastDecision: {
		elapsedGameDays: number | null;
		moneyDelta: number | null;
		incomeDelta: number | null;
		vehiclesDelta: number | null;
		stationsDelta: number | null;
		/**
		 * False on the first decision of a window: there is no earlier reading to
		 * compare against, so the deltas above are `null` rather than 0.
		 */
		baselineEstablished: boolean;
		/**
		 * Executor phase changes since the last decision, DECODED.
		 *
		 * Raw phase strings (`EX rd s0 r0 j100`) are internal telemetry: their
		 * grammar lives only in the Squirrel source, so handing them to the model
		 * is handing it noise. Decoding is an interface-vocabulary fix, not
		 * advice - the model still decides what a phase means for its plan.
		 * src/game/executor-status.ts.
		 */
		phases: {
			phase: string;
			description: string;
			error: boolean;
			/** The blueprint job the phase belongs to (null = unknown). */
			job?: number;
			/** The tool that ordered that job - the cause of this effect. */
			action?: string;
		}[];
		actions: ActionRecord[];
		notableEvents: string[];
	};
	history: string[];
	phase?: string;
	routes?: RouteContextFact[];
	/**
	 * The agent's own score (S1). Present only when it was measured; the block
	 * carries nulls for the parts that are unknown, never zeros.
	 */
	score?: ScoreFact;
	/**
	 * Construction facts from the executor (G2, SPEC §10.67 layer 3): tiles still
	 * to go, measured tiles/game day, ETA in game days, and how long the road has
	 * NOT advanced. The episode is decided by this process, so leaving it out left
	 * the agent to fill the blind spot with polling (193 tool calls in one run).
	 */
	executor?: ExecutorFact;
} {
	const gameDay = input.gameDay ?? 0;
	const current = numbersOf(leadCompany(input.now.companies), gameDay);
	// No baseline yet (first decision of the window): the deltas are unknown, not
	// zero. Folding them to 0 would tell the model "nothing changed" about
	// quantities nobody has read yet.
	const from = input.since.baseline;
	const delta = from ? summarizeDelta(from, current) : {
		moneyDelta: null,
		incomeDelta: null,
		vehiclesDelta: null,
		stationsDelta: null,
		elapsedGameDays: null,
	};

	return {
		trigger: input.trigger,
		now: input.now,
		...(input.score ? { score: input.score } : {}),
		...(input.towns ? { towns: input.towns } : {}),
		...(input.cargo ? { cargo: input.cargo } : {}),
		...(input.engines ? { engines: input.engines } : {}),
		// 本公司口径的货运交付（货运 F2）：缺席 = 没有这个通道，不是 0。
		...(input.companyCargo ? { companyCargo: input.companyCargo } : {}),
		// 融资与推送事件**必须**进上下文（2026-11-03 修）：以前它们被接收后
		// 丢掉，模型在决策时看不到自己还能借多少、也看不到"车到了/车没了"。
		...(input.financing ? { financing: input.financing } : {}),
		...(input.events ? { events: input.events } : {}),
		...(input.routes && input.routes.length > 0 ? { routes: input.routes } : {}),
		...(input.executor ? { executor: input.executor } : {}),
		...(input.session ? { session: input.session } : {}),
		sinceLastDecision: {
			...delta,
			baselineEstablished: from !== null,
			// Heartbeats are collapsed by decodePhaseWindow: 40 identical
			// "still alive" lines would bury the one line that actually changed.
			//
			// D3a/S4: each phase keeps its job id and is joined back to the
			// action that ordered it - otherwise the model sees "construction
			// reached stA_ok" without knowing which of its own orders caused it
			// (credit assignment needs that link; SPEC 10.118).
			phases: decodePhaseWindow(input.since.phases).map((d) => {
				const causeTool =
					d.job !== null
						? (input.jobActions?.[d.job] ?? input.since.actions.find((a) => a.job === d.job)?.tool)
						: undefined;
				return {
					phase: d.phase,
					description: d.description,
					error: d.error,
					...(d.job !== null ? { job: d.job } : {}),
					...(causeTool ? { action: causeTool } : {}),
				};
			}),
			actions: [...input.since.actions],
			notableEvents: [...input.since.notableEvents],
		},
		history: cap([...(input.history ?? [])], MAX_HISTORY),
		...(input.phase ? { phase: input.phase } : {}),
	};
}
