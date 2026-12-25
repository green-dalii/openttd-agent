/**
 * Shared types for the evolution / memory system.
 *
 * 职责: 记忆系统所有持久化实体的**单一事实源**（AGENTS §2.5）。
 * 事实来源: SPEC §5.2、docs/EVOLUTION.md §2。
 * 禁止: 在此放逻辑或 IO。
 */

/**
 * The measured quantity an observation is about.
 *
 * 为什么不是旧的 `kind: "do"|"dont"`（2026-09-18，R2）：`do`/`dont` 把经验塑造成
 * **指令**（"DO: build one route first"），而本项目是 RL harness——框架给事实与因果，
 * 不给策略（SPEC §10.22）。真机库里 12 条有 10 条、27 条有 15 条正是这种祈使句。
 * 取代它的是一条**实测读数**：观察是关于哪个量、动手前后各是多少。
 */
export type LessonMetric =
	| "delivered"
	| "deliveredPerDay"
	| "operatingProfit"
	| "operatingProfitPerDay"
	| "netCashFlow"
	| "income"
	| "money"
	| "vehicles"
	| "stations"
	| "construction";

/** Before/after readings of one measured quantity — what makes a lesson evidence-backed. */
export interface LessonOutcome {
	metric: LessonMetric;
	before: number;
	after: number;
}

/**
 * A distilled, reusable lesson from a finished game (SPEC §5.2 机制 1).
 *
 * `evidence` is deliberately not optional: SPEC §5.3 forbids speculating about
 * causes, so every lesson must cite game facts. `supersededBy` exists because a
 * later game may disprove an earlier one.
 */
export interface Lesson {
	/** Stable id derived from the normalized text — the dedupe/supersede key. */
	id: string;
	/**
	 * A statement about what happened in a recorded game — never an instruction.
	 * Enforced by `isImperative` at production and again at injection.
	 */
	text: string;
	/** The measured readings this statement is about (replaces the old `kind`). */
	outcome: LessonOutcome;
	/** 0..1, supplied by reflection (clamped) or a conservative default. */
	confidence: number;
	/** Game facts backing this lesson. Must never be empty for a stored lesson. */
	evidence: string[];
	/** Ids this observation contradicts; applied to their `supersededBy` on save. */
	supersedes?: string[];
	sourceSessionId: string;
	sourceSeed: number;
	createdAt: number;
	/** Set when a later game replaces this lesson; superseded lessons are not injected. */
	supersededBy?: string;
}

/**
 * A parameterised "this pattern worked" card (SPEC §5.2 机制 2).
 *
 * `valuePerRun` holds one sample per verified game rather than an average: the
 * promotion gate is "value above threshold AND verified in >= 2 games", and a
 * scalar average cannot answer how many games it was verified in.
 */
export interface StrategyCard {
	id: string;
	name: string;
	/** Tool/action this pattern applies to, e.g. "build_bus_route". */
	action: string;
	params: Record<string, number | string>;
	/**
	 * One **measured profit rate** per verified game (per game day) — **net cash
	 * flow** (company health: revenue minus building, vehicles and interest).
	 *
	 * Stamped by code from the run's record, never by the model.
	 * Cards written before 2026-11-01 carry `valuePerRun` (the model's own money
	 * claim) instead and are therefore **not** promotable: no profit reading is
	 * "not measured", not "measured 0".
	 */
	profitPerDayPerRun?: number[];
	/**
	 * One **measured operating-profit rate** per verified game (per game day).
	 *
	 * Operating profit = freight revenue minus running cost; it excludes building,
	 * vehicles and interest. This is the measure the **promotion gate uses**
	 * (2026-11-14): the gate asks "does this strategy pay", and net cash flow
	 * answers a different question — while a run is still building, net cash flow
	 * is negative by construction, so the gate could never open for any strategy
	 * that includes building (real run: net -1499.28/day vs operating +14.13/day).
	 *
	 * Absent = "not measured" (cards written before this measure existed), never 0.
	 */
	operatingProfitPerDayPerRun?: number[];
	/**
	 * 每**一次决策**的运营利润（质量口径，D137）。
	 *
	 * 为什么要有第三个口径：`/日` 的分母是"环境走了多少天" ⇒ 它把「动作了多少」
	 * 混进来 ⇒ 同一张卡在两局里的 `/日` 差可能只是「问得多」（N1：/日 +19.12、
	 * /决策 −3.22 ⇒ 符号翻转）⇒ ⇒ 问「这条策略好不好」要读**每决策**。
	 *
	 * 缺这个读数的卡（改口径之前测的）⇒ 按每决策**不可判定**，不是 0。
	 */
	operatingProfitPerDecisionPerRun?: number[];
	/**
	 * The games `operatingProfitPerDecisionPerRun` belongs to (same order).
	 *
	 * **它自己的局列表**：三个口径可能覆盖不同的局（"没测到" ≠ 0）⇒ 不能按下标
	 * 跨口径配对（MEMORY D126 的同型错误）。
	 */
	operatingProfitPerDecisionSessionIds?: string[];
	/**
	 * The games `operatingProfitPerDayPerRun` belongs to (same order).
	 *
	 * Why a second session list: the two measures are read from the same run but
	 * a run may have only one of them (operating profit not measured) ⇒ the two
	 * arrays can cover **different** games ⇒ pairing them by index against
	 * `sourceSessionIds` would silently attribute a reading to the wrong game.
	 * Absent = no operating reading at all.
	 */
	operatingProfitSessionIds?: string[];
	/** Legacy field (pre-2026-11-01 pools). Read for display only; never gates. */
	valuePerRun?: number[];
	evidence: string[];
	sourceSessionIds: string[];
	createdAt: number;
	/** Human/UI confirmation gate — see docs/EVOLUTION.md §3 (default off). */
	enabled?: boolean;
}
