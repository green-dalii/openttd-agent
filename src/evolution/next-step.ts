/**
 * **The next step** — what to do when a verdict cannot decide.
 *
 * 职责（只有这一件）：把「还差什么」变成**结构化事实**（id + 数量 + 单位 + 哪一臂 +
 * 哪些 seed），让页面**按 id 翻 + 照抄数字**就能给出一行可执行的下一步。
 *
 * 为什么需要它（P3-3，2026-12-06）：
 *   判决卡回答「行不行」（Q1）与「凭什么」（Q2），但**没有回答「下一步做什么」**（Q3）。
 *   读者看到「不可判定」时，真正想知道的是三件**不同**的事：
 *     - 还差**几对**（样本量不够 ⇒ 再收）；
 *     - 差**哪个臂**（两臂不平衡 ⇒ 补那一臂）；
 *     - 是不是**配额**挡住了（那一格**值得重跑**，不是坏样本 ⇒ 重跑，不是再收）。
 *   这三件事是**三种不同的动作** ⇒ 不能塞进同一句话 ⇒ 必须是结构化的。
 *
 * 为什么归服务端（D104/D166 的同一条规则）：
 *   「还差几对」是**功效算术**（服务端算），「哪个臂」是**归属**（服务端判），
 *   「配额挡的可以重跑」是**规则**（D162）⇒ 页面只按 id 翻，**不重算**。
 *
 * 四条硬规则（每条都对应一次真机教训）：
 *   ① **判决已检出 ⇒ 没有下一步**（不是「再跑几局确认」——那会诱导无止境采样）；
 *   ② **「还差多少」是差值，不是总数**（要 8 对、已有 2 对 ⇒ 还差 **6** 对）；
 *   ③ **配额耗尽的格子是「值得重跑」，不是「坏样本」**（D162）⇒ 重跑排在「再收」前面；
 *   ④ **缺读数是 null，不是 0**（「没测到」≠「不用做」）。
 */

/** The closed set of next-step ids (the page localizes **by id**). */
export const NEXT_STEP_IDS = [
	/** More pairs are needed to reach the pre-registered power. */
	"collect_pairs",
	/** More runs are needed on one arm (the two-arm comparison). */
	"collect_arm_runs",
	/** More runs are needed for the growth trend. */
	"collect_runs",
	/** Some runs were cut off by the provider's quota — they are worth retrying. */
	"retry_excluded",
	/** The arms are not comparable (a confound) — collecting more runs will not fix it. */
	"resolve_confound",
	/** This axis's design cannot reach its own required n — collecting more will not help. */
	"design_cannot_decide",
] as const;

export type NextStepId = (typeof NEXT_STEP_IDS)[number];

/** What a next step's count counts. */
export type NextStepUnit = "pairs" | "runs";

/**
 * One actionable next step.
 *
 * The numbers are **facts**, not prose: a sentence with a number inside cannot be
 * translated (D166), so the count and the unit stay separate and the page
 * composes them from a template.
 */
export interface NextStep {
	/** The action's id — the page localizes **by id**. */
	id: NextStepId;
	/** How many units of work this step is about (null = the step is not a count). */
	count: number | null;
	/** What `count` counts (null = the step is not a count). */
	unit: NextStepUnit | null;
	/** Which arm is short (null = the step is not about one arm). */
	arm: "treatment" | "control" | null;
	/**
	 * After this step, how many **more pairs** are still needed (null = unknown).
	 *
	 * Why it is separate from `count`: the two steps count different things
	 * (「重跑这 2 对」 vs 「还差 6 对」) ⇒ one number cannot say both.
	 */
	thenPairs: number | null;
	/** Which seeds to act on (empty = not seed-specific). */
	seeds: number[];
}

/**
 * The minimum number of pairs a paired interval needs.
 *
 * Why: the bootstrap CI is null below three pairs (two points make an
 * artefact, not an interval — `bootstrapPairedDiffCi`). So "collect pairs"
 * has a floor that does not depend on the observed spread.
 */
export const MIN_PAIRS_FOR_INTERVAL = 3;

/**
 * The next step of the **paired** comparison.
 *
 * Rules ① and ② from the module header apply here; rule ③ is why a
 * quota-killed pair is retried *before* new pairs are collected.
 */
export function nextStepForPaired(args: {
	verdict: "detected" | "not determinable";
	/** The usable pairs measured so far. */
	pairs: number;
	/** The pairs needed for the pre-registered effect (null = unknown). */
	requiredN: number | null;
	/**
	 * How many **runs** were cut off by a **retryable** cause (the provider's
	 * quota exhausted ⇒ the cell is a missing sample, not a broken one, D162).
	 */
	excludedRetryable: number;
	/** Which seeds those retryable runs belong to. */
	excludedSeeds?: number[];
}): NextStep | null {
	// ① The verdict is decided ⇒ there is nothing to collect. Saying "collect
	//    more to confirm" would invent an endless sampling plan.
	if (args.verdict === "detected") return null;

	const need = args.requiredN === null ? null : Math.max(0, args.requiredN - args.pairs);
	const seeds = [...new Set(args.excludedSeeds ?? [])].sort((a, b) => a - b);

	// ③ A quota-killed run is a **missing sample**, not a broken one (D162):
	//    the seed is already designed and the run already happened once ⇒
	//    retrying it is cheaper than collecting a new pair, and it comes first.
	if (args.excludedRetryable > 0) {
		// Each retried **seed** recovers at most **one pair** (a pair is one
		// control run + one treatment run of the same seed). Two killed runs of
		// the *same* seed recover one pair, not two ⇒ the bound is the number of
		// seeds, not the number of runs.
		const recoverable = Math.min(seeds.length, need === null ? seeds.length : need);
		return {
			id: "retry_excluded",
			// What is retried is a **run** (one cell of one arm) ⇒ the unit is
			// runs, not pairs.
			count: args.excludedRetryable,
			unit: "runs",
			arm: null,
			// How many pairs are still missing **after** the retries land.
			thenPairs: need === null ? null : Math.max(0, need - recoverable),
			seeds,
		};
	}

	if (need === null) {
		// The required n is unknown (the spread cannot be estimated yet), but
		// the **floor** is known: three pairs make an interval possible.
		return {
			id: "collect_pairs",
			count: MIN_PAIRS_FOR_INTERVAL,
			unit: "pairs",
			arm: null,
			thenPairs: null,
			seeds,
		};
	}
	if (need <= 0) return null;
	return {
		id: "collect_pairs",
		count: need,
		unit: "pairs",
		arm: null,
		thenPairs: 0,
		seeds,
	};
}

/**
 * The next step of the **two-arm** comparison (memory vs no memory).
 *
 * A confound is deliberately **not** "collect more runs": two arms that
 * finished construction at different rates will still be incomparable after
 * more runs (D56: a run that never built spends nothing, so its money is
 * higher *because* it failed).
 */
export function nextStepForArms(args: {
	conclusive: boolean;
	confounded: boolean;
	/** Runs on the arm that received memory. */
	withCount: number;
	/** Runs on the arm that received nothing. */
	withoutCount: number;
	/** The runs each arm needs for the comparison to be decidable. */
	requiredPerArm: number;
}): NextStep | null {
	if (args.conclusive) return null;
	if (args.confounded) {
		return {
			id: "resolve_confound",
			count: null,
			unit: null,
			arm: null,
			thenPairs: null,
			seeds: [],
		};
	}
	const shortTreatment = Math.max(0, args.requiredPerArm - args.withCount);
	const shortControl = Math.max(0, args.requiredPerArm - args.withoutCount);
	if (shortTreatment === 0 && shortControl === 0) return null;
	// The arm that is **further** from the floor is the one to collect first:
	// it is the bottleneck of the comparison.
	const arm = shortTreatment >= shortControl ? "treatment" : "control";
	return {
		id: "collect_arm_runs",
		count: arm === "treatment" ? shortTreatment : shortControl,
		unit: "runs",
		arm,
		thenPairs: null,
		seeds: [],
	};
}

/**
 * The next step of the **growth** trend.
 *
 * Same rule ① as everywhere else: a rising or falling trend is decided ⇒
 * there is nothing to collect.
 *
 * Why the cap matters (`maxRuns`): the trend analysis only reads the **first
 * `maxRuns` runs** (a pre-registered cap). So a required n **above** the cap
 * is **not reachable by collecting more runs** ⇒ promising "run 44 more"
 * would be a promise the design cannot keep ⇒ the step says the cap instead.
 */
export function nextStepForGrowth(args: {
	verdict: "rising" | "falling" | "not determinable";
	/** The runs the trend is based on. */
	runs: number;
	/** The runs needed for the pre-registered effect (null = unknown). */
	requiredN: number | null;
	/**
	 * The most runs the analysis will ever read (the pre-registered cap).
	 *
	 * Why it is passed in and not read from the curve module: the cap is the
	 * **design's** limit ⇒ it is a fact about the rule, and the rule's owner
	 * states it (no second copy of the number here).
	 */
	maxRuns?: number | null;
}): NextStep | null {
	if (args.verdict !== "not determinable") return null;
	const need = args.requiredN === null ? null : Math.max(0, args.requiredN - args.runs);
	if (need === null) {
		return {
			id: "collect_runs",
			// Three runs make a slope and an interval possible (`learningCurve`).
			count: Math.max(0, 3 - args.runs),
			unit: "runs",
			arm: null,
			thenPairs: null,
			seeds: [],
		};
	}
	if (need <= 0) return null;
	// The cap makes some required n **unreachable**: the analysis reads at most
	// `maxRuns` runs, so collecting more cannot change the verdict.
	const maxRuns = args.maxRuns ?? null;
	if (maxRuns !== null && args.requiredN !== null && args.requiredN > maxRuns) {
		return {
			id: "design_cannot_decide",
			count: null,
			unit: null,
			arm: null,
			thenPairs: null,
			seeds: [],
		};
	}
	return {
		id: "collect_runs",
		count: need,
		unit: "runs",
		arm: null,
		thenPairs: null,
		seeds: [],
	};
}
