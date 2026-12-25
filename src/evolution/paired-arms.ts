/**
 * 配对对照分析（按 seed 配对的两臂）。
 *
 * 职责: 把「同一 seed 的 control 局与 treatment 局」配成**一对**，算出逐对差、
 *   配对差均值、95% CI、**配对 CV** 与「检出预登记效应所需的对数」。
 * 纯函数，无 IO。
 *
 * 为什么必须单独做（而不是复用 `compareArms` 的两臂均值差）：
 *   - `compareArms` 比的是**两臂的均值**（不配对）⇒ 地图难度的方差没有被消掉 ⇒
 *     CI 比配对设计宽得多（同一张地图的两次运行本来是强相关的）。
 *   - N1 的历史结论（逐对差 +8.11 / +8.59、CV≈1.12、+20% 需 ~500 对）当时是
 *     **一次性脚本**算出来的，不在产品里 ⇒ 换个脚手架就没人能复核 ⇒
 *     这份分析必须是**产品代码**（服务端裁决，页面不重算）。
 *
 * 三条硬规则（每条都对应一次真机教训）：
 *   ① **干预没到达 = 那一对作废**，不是「差值为 0」（D136）：treatment 臂没注入
 *      任何记忆时，这一对**什么都没测**。
 *   ② **没测到 ≠ 0**（D60）：读数缺失时该对不参与统计，理由具名。
 *   ③ **CI 含 0 = 不可判定**（不是「没有效应」），并且必须同时报出**所需的对数**
 *      （预登记效应量下的功效算术）。
 */

import { metricExclusion, type MetricExclusionId } from "./metrics.js";
import { requiredPairedSampleSize } from "./metrics.js";
import { nextStepForPaired, type NextStep } from "./next-step.js";
import { pairedVerdictCard, type VerdictCard } from "./verdict.js";
import type { GameMetric } from "../types.js";

/** The readings a paired comparison can be run on. */
export type PairedArmMetric =
	| "operatingProfitPerDay"
	| "operatingProfitPerDecision"
	| "deliveredRun"
	| "deliveredPerDecision";

export interface PairedArmReading {
	id: PairedArmMetric;
	/** What the number counts (the wording lives here, once). */
	label: string;
	unit: string;
	/** Which way is better on this reading (null = the reading carries no quality). */
	betterWhen: "higher" | "lower" | null;
}

/**
 * The registry — the single place that knows what a paired reading is called.
 *
 * Why a registry and not a switch: the wording must exist exactly once, or the
 * report and the page drift apart (the rule this repository keeps hitting).
 */
export const PAIRED_ARM_READINGS: Record<PairedArmMetric, PairedArmReading> = {
	operatingProfitPerDay: {
		id: "operatingProfitPerDay",
		label: "operating profit",
		unit: "per game day",
		betterWhen: "higher",
	},
	operatingProfitPerDecision: {
		id: "operatingProfitPerDecision",
		label: "operating profit",
		unit: "per decision",
		betterWhen: "higher",
	},
	deliveredRun: {
		id: "deliveredRun",
		label: "delivered",
		unit: "whole run",
		betterWhen: "higher",
	},
	deliveredPerDecision: {
		id: "deliveredPerDecision",
		label: "delivered",
		unit: "per decision",
		betterWhen: "higher",
	},
};

/**
 * The **pre-registered main** reading of the memory question.
 *
 * Why one axis is marked: the question ("did the history help?") was
 * pre-registered on `operatingProfitPerDay` (SPEC §10.126). The other
 * registered readings are **companions** - they answer the same question with
 * another denominator, and a companion that turns out to be *cheaper* (a
 * lower paired CV ⇒ fewer pairs needed) does not become the main axis by
 * being more useful. Marking it keeps the page honest: the reader sees which
 * axis the question was asked on and which ones came along.
 */
export const PAIRED_ARM_PRIMARY_METRIC: PairedArmMetric = "operatingProfitPerDay";

/** One axis of the paired comparison: the same statistic on another reading. */
export interface PairedArmAxisReport {
	/** The reading (the server's wording; the page localizes it by id). */
	metric: PairedArmReading;
	/** Is this the **pre-registered main** reading of the question? */
	primary: boolean;
	/** The pairs that were measured on this axis. */
	pairs: PairedArmPair[];
	/** Mean of the per-pair differences (null when there is no usable pair). */
	meanDiff: number | null;
	/** Percentile bootstrap 95% CI of the mean difference (null below three pairs). */
	diffCi95: [number, number] | null;
	/** The paired CV of this axis (null when the baseline is not positive). */
	pairedCv: number | null;
	/** Pairs needed to detect the declared effect at this axis's CV. */
	requiredN: number | null;
	/** The pre-registered relative effect the power arithmetic is based on. */
	declaredEffect: number;
	/** "detected" only when the CI excludes 0; otherwise "not determinable". */
	verdict: "detected" | "not determinable";
	/** What to do next on this axis (the server's own rule). */
	nextStep: NextStep | null;
	/**
	 * The same verdict as a **card** (the server's own shape).
	 *
	 * Why: the page renders every verdict in one shape (D165–D167) ⇒ the axis
	 * cards must come from the same card builder, not from a second wording
	 * the page assembles.
	 */
	verdictCard: VerdictCard;
}

/**
 * The paired comparison on **every registered reading** - one report per axis.
 *
 * Why (2026-12-15): the question the memory experiment asks ("does the
 * history help?") is priced by its **axis**, not by its wording. Measured on
 * the ledger: on `operatingProfitPerDay` the paired CV is 85% ⇒ a
 * pre-registered +20% needs 290 pairs (580 runs, about 212 machine hours);
 * on `deliveredRun` the paired CV is 28% ⇒ 31 pairs. Same six pairs, same
 * data, ten times the price - and a reader who only ever saw the first axis
 * would conclude that the question cannot be bought at all.
 *
 * So the server computes **every** axis and the page writes them out. The page
 * still decides nothing: which axis is *cheaper* is a fact here, and the
 * reader draws their own conclusion from it.
 *
 * Why the main axis is marked: see `PAIRED_ARM_PRIMARY_METRIC` - a companion
 * axis is not the question, and must not be presented as if it were.
 */
export function pairedArmAxes(
	metrics: GameMetric[],
	opts?: { metric?: PairedArmMetric; declaredEffect?: number },
): PairedArmAxisReport[] {
	const metric = opts?.metric ?? PAIRED_ARM_PRIMARY_METRIC;
	const declaredEffect = opts?.declaredEffect ?? DEFAULT_DECLARED_EFFECT;
	const ids = Object.keys(PAIRED_ARM_READINGS) as PairedArmMetric[];
	return ids.map((id) => {
		const report = pairedArmComparison(metrics, { metric: id, declaredEffect });
		return {
			metric: report.metric,
			primary: id === metric,
			pairs: report.pairs,
			meanDiff: report.meanDiff,
			diffCi95: report.diffCi95,
			pairedCv: report.pairedCv,
			requiredN: report.requiredN,
			declaredEffect: report.declaredEffect,
			verdict: report.verdict,
			nextStep: report.nextStep,
			verdictCard: report.verdictCard,
		};
	});
}

/** One usable pair: the two runs of one seed, one per arm. */
export interface PairedArmPair {
	seed: number;
	controlId: string;
	treatmentId: string;
	control: number;
	treatment: number;
	/** treatment − control (positive = the treatment arm did better). */
	diff: number;
	/**
	 * How much memory the treatment arm actually received (lessons + strategies
	 * + route facts). The dose is a **fact about the run**, not an assumption:
	 * a pair whose dose is zero is void (rule ① above).
	 */
	treatmentDose: number;
}

/**
 * Why a run or a pair did NOT make it into the statistics — as an **id**.
 *
 * Why an id and not the wording: the server owns the wording (one canonical
 * sentence, B5) ⇒ the front end localizes it **by id** and falls back to the
 * server's text. A wording copied into the front-end table would be a second
 * canonical wording that drifts the moment the server says it differently.
 */
export type PairedArmExclusionId =
	/** The seed has a control run but no treatment run to pair it with. */
	| "no_treatment_run"
	/** The seed has a treatment run but no control run to pair it with. */
	| "no_control_run"
	/** The control run itself cannot be compared (see `detail`). */
	| "control_run_excluded"
	/** The treatment run itself cannot be compared (see `detail`). */
	| "treatment_run_excluded"
	/** The pair is void because the control run was excluded. */
	| "pair_void_control"
	/** The pair is void because the treatment run was excluded. */
	| "pair_void_treatment"
	/** The treatment arm received no memory ⇒ the pair measured nothing. */
	| "intervention_not_arrived"
	/** The reading itself was not measured for one of the two runs. */
	| "reading_not_measured"
	/**
	 * The two arms ran under **different settings** (the scaffold, the
	 * observation shape, the cadence, the budget).
	 *
	 * Why: the pairing's premise is "the same question, twice" ⇒ if the
	 * settings differ, the difference in the readings mixes the intervention
	 * with the change of the setting ⇒ the pair measures two questions.
	 */
	| "regime_mismatch"
	/**
	 * The seed already has a pair: this map was measured twice, and counting it
	 * twice would understate the spread (the same map is not two samples).
	 */
	| "seed_already_paired";

/** Every id the server can produce (the front end's vocabulary is closed). */
export const PAIRED_ARM_EXCLUSION_IDS: readonly PairedArmExclusionId[] = [
	"no_treatment_run",
	"no_control_run",
	"control_run_excluded",
	"treatment_run_excluded",
	"pair_void_control",
	"pair_void_treatment",
	"intervention_not_arrived",
	"reading_not_measured",
	"regime_mismatch",
	"seed_already_paired",
];

/** A run or a pair that did NOT make it into the statistics, and why. */
export interface PairedArmExclusion {
	/** The seed the excluded run belongs to (null when the seed is unknown). */
	seed: number | null;
	/** The run's id when a single run was excluded (null for a whole pair). */
	runId: string | null;
	/** A stable id for the reason (the front end localizes by id). */
	reasonId: PairedArmExclusionId;
	/** The server's own wording (the canonical sentence; the CLI prints it). */
	reason: string;
	/**
	 * The underlying run-level exclusion, when there is one (e.g. "provider
	 * failed"). Null when the reason stands on its own.
	 */
	detail: string | null;
	/**
	 * The **id** of the run-level exclusion that voided this side (null when the
	 * reason is not a run-level exclusion).
	 *
	 * 为什么要有 id（2026-12-09 真机）：`detail` 是服务端的**英文散文** ⇒ 页面要
	 * 翻它只能整串匹配 ⇒ 漏一条就漏一句英文（真机："measurement window never
	 * opened" 出现在中文界面上）⇒ **页面按 id 查表**（D 组的规则：服务端拥有的
	 * 词只有一处规范文案，页面不复制第二份）。
	 */
	detailId: MetricExclusionId | null;
}

export interface PairedArmReport {
	metric: PairedArmReading;
	/** The pairs that were measured. */
	pairs: PairedArmPair[];
	/** Everything that was excluded, each with a reason. */
	exclusions: PairedArmExclusion[];
	/**
	 * The runs that were cut off by the provider's **quota** — the cells that
	 * are worth **retrying** (a missing sample, not a broken one, D162).
	 *
	 * Why this is a separate list and not a filter over `exclusions`: the
	 * next step has to tell the reader *which cells to re-run*, and "retry the
	 * quota ones" is an action, not a description.
	 */
	excludedRetryable: PairedArmExclusion[];
	/**
	 * What to do next (null = nothing to do: the verdict is decided, or the
	 * gap is unknown).
	 *
	 * Why it lives here and not in the page: "how many more pairs" is a
	 * **power arithmetic** and "which arm is short" is an **assignment** ⇒
	 * both are the server's rules (D104/D166) ⇒ the page only localizes the
	 * id and copies the numbers.
	 */
	nextStep: NextStep | null;
	/** Mean of the per-pair differences (null when there is no usable pair). */
	meanDiff: number | null;
	/**
	 * Percentile bootstrap 95% CI of the mean difference (null when fewer than
	 * three pairs: an interval from two points is an artefact of the sample).
	 */
	diffCi95: [number, number] | null;
	/**
	 * The **paired** CV: the standard deviation of the per-pair differences over
	 * the **baseline** (the control arm's mean reading).
	 *
	 * Why this definition: the pre-registered effect is *relative* ("+20% of the
	 * control's level") ⇒ the sample size follows n ≈ 16·(CV/effect)² with
	 * CV = σ_differences / μ_baseline. A baseline that is not positive makes
	 * "+20%" undefined ⇒ the CV (and the required n) are then **null**, not a
	 * number computed against a meaningless denominator.
	 */
	pairedCv: number | null;
	/** Pairs needed to detect the declared effect at the observed paired CV. */
	requiredN: number | null;
	/** The pre-registered relative effect the power arithmetic is based on. */
	declaredEffect: number;
	/** "detected" only when the CI excludes 0; otherwise "not determinable". */
	verdict: "detected" | "not determinable";
	/**
	 * The same verdict as a **card**: the id the page localizes, the state
	 * (measured / not measured / failed / excluded) and the numbers.
	 *
	 * Why both: `verdict` + `message` are the **rule** and its English sentence;
	 * the card is what the dashboard renders (one shape for every verdict,
	 * D165–D167) ⇒ the page never has to rebuild the wording from prose.
	 */
	verdictCard: VerdictCard;
	/** Human-readable summary; always set. */
	message: string;
}

/** The relative effect the power arithmetic uses when the caller declares none. */
export const DEFAULT_DECLARED_EFFECT = 0.2;

function readingOf(m: GameMetric, metric: PairedArmMetric): number | null {
	const v =
		metric === "operatingProfitPerDay"
			? m.operatingProfitPerDay
			: metric === "operatingProfitPerDecision"
				? m.operatingProfitPerDecision
				: metric === "deliveredRun"
					? m.deliveredRun
					: m.deliveredPerDecision;
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Why this run cannot be compared at all — or null when it can.
 *
 * `metricExclusion` is the project's named-exclusion authority, but its last
 * check ("outcome not measured") is about the **delivered flow** reading: a run
 * that never reported `deliveredRun` is not thereby unfit to answer a question
 * about operating profit. So that one reason is **deferred** to the reading
 * itself (a null reading ⇒ "reading not measured"), and every other reason
 * (paused, frozen, demo, interrupted, provider failed, horizon not reached,
 * cadence not honoured) voids the pair — those are facts about the run, not
 * about one reading.
 */
function runExclusion(m: GameMetric): string | null {
	const reason = metricExclusion(m);
	if (reason === null || reason.id === "not_measured") return null;
	return reason.text;
}

/**
 * Why this run cannot be compared at all — as an **id** (null when it can).
 *
 * Why the id and not the text: the next step has to know whether the run is
 * **worth retrying**. The quota is a rate limit ⇒ the cell is a *missing
 * sample* that will come back (D162) ⇒ retry it. A provider *fault* is not ⇒
 * retrying it changes nothing. The id says which; the text says why.
 */
function runExclusionId(m: GameMetric): MetricExclusionId | null {
	const reason = metricExclusion(m);
	if (reason === null || reason.id === "not_measured") return null;
	return reason.id;
}

/**
 * Which setting differs between the two arms of a pair (null = the same).
 *
 * Why (2026-12-15): the pairing's premise is "the same question, twice". The
 * manifest records the scaffold (prompt + tools), the shape of the first
 * payload, the shape of the observation, the decision cadence and the action
 * budget - the knobs that decide **what the model was asked** and **how much
 * room it had**. If those differ between the arms, the difference in the
 * readings mixes the intervention with the change of the setting ⇒ the pair
 * answers two questions at once (D181's family: both arms must have the same
 * window).
 *
 * A **missing** field stays missing: an old row without a manifest is not a
 * mismatch (there is nothing to compare) - it is simply not comparable
 * evidence, and the row's other exclusions still apply.
 */
function regimeDifference(a: GameMetric, b: GameMetric): string | null {
	const ma = (a.manifest ?? {}) as Record<string, unknown>;
	const mb = (b.manifest ?? {}) as Record<string, unknown>;
	// Note (#125): `payloadShapeHash` is intentionally excluded from cross-arm
	// memory A/B regime checks because the treatment arm injects a memory prefix
	// into the first request while control does not; comparing `payloadShapeHash`
	// across arms falsely voided every memory A/B pair under AgentHarness.
	// `scaffoldHash` (prompt + tool schemas) and `observationShapeHash` remain
	// strictly enforced across arms.
	const fields: Array<[string, string]> = [
		["scaffoldHash", "scaffold"],
		["observationShapeHash", "observation shape"],
		["cadenceDays", "decision cadence"],
		["decisionBudget", "action budget"],
		["failureBackoffMs", "provider backoff"],
	];
	for (const [key, label] of fields) {
		const va = ma[key];
		const vb = mb[key];
		if (va === undefined || va === null || vb === undefined || vb === null) continue;
		if (va !== vb) return `${label} (${String(va)} vs ${String(vb)})`;
	}
	return null;
}

/** The memory the run actually received (the dose). */
function doseOf(m: GameMetric): number {
	const mem = m.memory ?? { lessonsInjected: 0, strategiesInjected: 0, routeFactsInjected: 0 };
	return (
		(mem.lessonsInjected ?? 0) + (mem.strategiesInjected ?? 0) + (mem.routeFactsInjected ?? 0)
	);
}

/** Which arm the run belongs to; the recorded arm wins over any guess. */
function armOf(m: GameMetric): "treatment" | "control" | null {
	if (m.arm === "treatment" || m.arm === "control") return m.arm;
	// Legacy rows have no arm: fall back to what was injected (the same rule
	// `compareArms` uses) so old ledgers can still be read.
	return doseOf(m) > 0 ? "treatment" : "control";
}

/** Sample standard deviation (n − 1). Null for fewer than two values. */
function sd(values: number[]): number | null {
	if (values.length < 2) return null;
	const mean = values.reduce((a, b) => a + b, 0) / values.length;
	const sq = values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0);
	return Math.sqrt(sq / (values.length - 1));
}

/**
 * Percentile bootstrap CI of the mean of the paired differences.
 *
 * Deterministic (a fixed LCG) so the same ledger always yields the same
 * interval — a verdict that changes between runs is not a verdict.
 */
export function bootstrapPairedDiffCi(diffs: number[], iters = 2000): [number, number] | null {
	if (diffs.length < 3) return null;
	let seed = 20261202;
	const rnd = () => {
		seed = (1103515245 * seed + 12345) % 2147483648;
		return seed / 2147483648;
	};
	const means: number[] = [];
	for (let i = 0; i < iters; i++) {
		let sum = 0;
		for (let k = 0; k < diffs.length; k++) sum += diffs[Math.floor(rnd() * diffs.length)]!;
		means.push(sum / diffs.length);
	}
	means.sort((a, b) => a - b);
	return [
		means[Math.floor(means.length * 0.025)]!,
		means[Math.floor(means.length * 0.975)]!,
	];
}

/**
 * The report as one line of text.
 *
 * Why here and not in the caller: the wording must exist exactly once, or the
 * runner's log and the page drift apart (the rule this repository keeps
 * hitting).
 */
/**
 * One axis of the paired comparison as a single log line.
 *
 * Why: the batch log must price the memory question on **every** registered
 * axis, not only on the pre-registered main one - on the current ledger the
 * main axis needs 290 pairs while `deliveredRun` needs 31, and a log that
 * only prints the first makes the question look unaffordable when it is not.
 * The main axis is marked so a companion is never mistaken for the question.
 */
export function formatPairedArmAxisReport(axis: PairedArmAxisReport): string {
	const what = `${axis.metric.label} (${axis.metric.unit})`;
	const ci = axis.diffCi95
		? `95% CI [${axis.diffCi95[0].toFixed(2)}, ${axis.diffCi95[1].toFixed(2)}]`
		: "95% CI — (fewer than 3 pairs)";
	const cv = axis.pairedCv === null ? "unknown" : `${(axis.pairedCv * 100).toFixed(0)}%`;
	const need =
		axis.requiredN === null
			? "unknown"
			: `${axis.requiredN} pair(s) for +${(axis.declaredEffect * 100).toFixed(0)}%`;
	const tag = axis.primary ? " [pre-registered main axis]" : "";
	return (
		`axis ${what}${tag}: mean difference ${axis.meanDiff === null ? "—" : axis.meanDiff.toFixed(2)}, ` +
		`${ci}, n=${axis.pairs.length} pair(s), paired CV ${cv}, required n ${need} => ${axis.verdict}`
	);
}

export function formatPairedArmReport(report: PairedArmReport): string {
	const what = `${report.metric.label} (${report.metric.unit})`;
	if (report.pairs.length === 0) {
		return `paired ${what}: no usable pair (${report.exclusions.length} exclusion(s))`;
	}
	const ci = report.diffCi95
		? `95% CI [${report.diffCi95[0].toFixed(2)}, ${report.diffCi95[1].toFixed(2)}]`
		: "95% CI — (fewer than 3 pairs)";
	const cv = report.pairedCv === null ? "unknown" : `${(report.pairedCv * 100).toFixed(0)}%`;
	const need =
		report.requiredN === null
			? "unknown"
			: `${report.requiredN} pair(s) for +${(report.declaredEffect * 100).toFixed(0)}%`;
	const perPair = report.pairs
		.map((p) => `seed ${p.seed}: ${p.diff >= 0 ? "+" : ""}${p.diff.toFixed(2)}`)
		.join(", ");
	return (
		`paired ${what}: mean difference ${report.meanDiff === null ? "—" : report.meanDiff.toFixed(2)}, ` +
		`${ci}, n=${report.pairs.length} pair(s), paired CV ${cv}, required n ${need} ` +
		`=> ${report.verdict} | per pair: ${perPair}`
	);
}

/**
 * Compare the two arms **paired by seed**.
 *
 * `metrics` are the rows of one experiment's ledger; the two arms are told
 * apart by the run's recorded arm (never by how much memory happened to be
 * injected — that mis-assigns the first treatment run of a fresh data dir).
 */
export function pairedArmComparison(
	metrics: GameMetric[],
	opts: {
		metric?: PairedArmMetric;
		/** The pre-registered relative effect (e.g. 0.2 for +20%). */
		declaredEffect?: number;
	} = {},
): PairedArmReport {
	const metric = opts.metric ?? "operatingProfitPerDay";
	const declaredEffect = opts.declaredEffect ?? DEFAULT_DECLARED_EFFECT;
	const reading = PAIRED_ARM_READINGS[metric];
	const rows = (Array.isArray(metrics) ? metrics : []).filter((m) => m && typeof m === "object");

	const exclusions: PairedArmExclusion[] = [];
	/**
	 * The runs killed by the provider's **quota** ⇒ worth retrying (D162).
	 *
	 * Collected as the exclusion happens (not by filtering `exclusions` at the
	 * end): the filter would have to guess which of the paired reasons is the
	 * run-level one, and a mistake there silently loses a retryable cell.
	 */
	const excludedRetryable: PairedArmExclusion[] = [];
	const bySeed = new Map<number, { control: GameMetric[]; treatment: GameMetric[] }>();
	for (const m of rows) {
		const arm = armOf(m);
		if (!arm) continue;
		const bucket = bySeed.get(m.seed) ?? { control: [], treatment: [] };
		bucket[arm].push(m);
		bySeed.set(m.seed, bucket);
	}

	const pairs: PairedArmPair[] = [];
	for (const [seed, bucket] of [...bySeed.entries()].sort((a, b) => a[0] - b[0])) {
		// The runs of one seed are paired in the order they started (a repeat of
		// the same seed pairs with the same occurrence on the other arm).
		const controls = [...bucket.control].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
		const treatments = [...bucket.treatment].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
		// **被排除的那一次尝试不占用配对对象**（2026-12-03 真机）：一格被配额打断
		// ⇒ 按规则等配额恢复后**重跑这一格** ⇒ 同一个 seed 有了两次 treatment 的
		// 度量行（一次失败、一次成功）。旧逻辑按下标取 ⇒ 配对把 control 配给了
		// **失败的那次** ⇒ 那一对作废，而**跑成功的重试**被判成「没有配对对象」
		// ⇒ 重跑白跑。⇒ 改成**走位**：被排除的那次被具名排除并让位，配对继续往下走。
		let ci = 0;
		let ti = 0;
		while (ci < controls.length && ti < treatments.length) {
			const c = controls[ci]!;
			const t = treatments[ti]!;
			// A run that cannot be compared at all (the run ended by an outside
			// fault, the horizon was not reached, the cadence was not honoured)
			// is excluded **by name** — one excluded side voids that pairing.
			const cExcl = runExclusion(c);
			if (cExcl) {
				const cExclId = runExclusionId(c);
				const cEntry: PairedArmExclusion = {
					seed,
					runId: c.id,
					reasonId: "control_run_excluded",
					reason: cExcl,
					detail: cExcl,
					detailId: cExclId,
				};
				exclusions.push(cEntry);
				// The quota is a rate limit ⇒ this cell is a **missing sample**
				// ⇒ it is worth retrying (D162) ⇒ the reader must be told.
				if (cExclId === "provider_quota_exhausted") excludedRetryable.push(cEntry);
				exclusions.push({
					seed,
					runId: t.id,
					reasonId: "pair_void_control",
					reason: `pair void: the control run was excluded (${cExcl})`,
					detail: cExcl,
					detailId: cExclId,
				});
				// The control is out; the treatment stays available for the next
				// control (it may still pair with a **retried** control).
				ci += 1;
				continue;
			}
			const tExcl = runExclusion(t);
			if (tExcl) {
				const tExclId = runExclusionId(t);
				const tEntry: PairedArmExclusion = {
					seed,
					runId: t.id,
					reasonId: "treatment_run_excluded",
					reason: tExcl,
					detail: tExcl,
					detailId: tExclId,
				};
				exclusions.push(tEntry);
				if (tExclId === "provider_quota_exhausted") excludedRetryable.push(tEntry);
				exclusions.push({
					seed,
					runId: c.id,
					reasonId: "pair_void_treatment",
					reason: `pair void: the treatment run was excluded (${tExcl})`,
					detail: tExcl,
					detailId: tExclId,
				});
				// The treatment is out; the control stays available for the next
				// treatment (the **retry** of this cell).
				ti += 1;
				continue;
			}
			// **两臂的口径必须一样**（2026-12-15）：配对的前提是「同一个问题，
			// 问两次」⇒ 提示词/工具、观测面形状、决策节拍、动作预算在两臂之间
			// 不一样 ⇒ 差值里混着口径的变化 ⇒ 那一对**作废并具名**。
			const regimeDiff = regimeDifference(c, t);
			if (regimeDiff) {
				exclusions.push({
					seed,
					runId: t.id,
					reasonId: "regime_mismatch",
					reason: `the two arms ran under different settings (${regimeDiff})`,
					detail: regimeDiff,
					detailId: null,
				});
				ti += 1;
				continue;
			}
			// Rule ①: the intervention must arrive, or the pair measured nothing.
			const dose = doseOf(t);
			if (dose <= 0) {
				exclusions.push({
					seed,
					runId: t.id,
					reasonId: "intervention_not_arrived",
					reason: "the intervention did not arrive (the treatment arm received no memory)",
					detail: null,
					detailId: null,
				});
				ti += 1;
				continue;
			}
			const cv = readingOf(c, metric);
			const tv = readingOf(t, metric);
			if (cv === null || tv === null) {
				exclusions.push({
					seed,
					runId: cv === null ? c.id : t.id,
					reasonId: "reading_not_measured",
					reason: "reading not measured",
					detail: null,
					detailId: null,
				});
				if (cv === null) ci += 1;
				else ti += 1;
				continue;
			}
			// **同一个种子只算一对**（2026-12-08）：一次重跑会在同一个 data dir 里
			// 留下**第二个** control 与**第二个** treatment ⇒ 若两对都进统计，
			// **同一张地图**就被算了两次 ⇒ 方差被低估 ⇒ 区间假窄 ⇒ 结论可能假
			// 「检出」（D158 的同一条纪律：配对键必须是**一张不同的地图**）。
			// ⇒ 多出来的那一对我**具名排除**（不许静默消失）。
			if (pairs.some((p) => p.seed === seed)) {
				exclusions.push({
					seed,
					runId: t.id,
					reasonId: "seed_already_paired",
					reason: "this seed already has a pair (the same map is not two samples)",
					detail: null,
					detailId: null,
				});
				ci += 1;
				ti += 1;
				continue;
			}
			pairs.push({
				seed,
				controlId: c.id,
				treatmentId: t.id,
				control: cv,
				treatment: tv,
				diff: tv - cv,
				treatmentDose: dose,
			});
			ci += 1;
			ti += 1;
		}
		// Whatever is left had no partner: a run of one arm with no usable run of
		// the other arm. Named, never dropped silently.
		for (let i = ci; i < controls.length; i++) {
			exclusions.push({
				seed,
				runId: controls[i]!.id,
				reasonId: "no_treatment_run",
				reason: "no usable treatment run for this seed",
				detail: null,
				detailId: null,
			});
		}
		for (let i = ti; i < treatments.length; i++) {
			exclusions.push({
				seed,
				runId: treatments[i]!.id,
				reasonId: "no_control_run",
				reason: "no usable control run for this seed",
				detail: null,
				detailId: null,
			});
		}
	}

	const diffs = pairs.map((p) => p.diff);
	const meanDiff = diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : null;
	const ci = bootstrapPairedDiffCi(diffs);

	const baseline = pairs.length ? pairs.reduce((a, p) => a + p.control, 0) / pairs.length : null;
	const sdDiff = sd(diffs);
	const pairedCv =
		sdDiff !== null && baseline !== null && baseline > 0 ? sdDiff / baseline : null;
	const requiredN =
		pairedCv !== null && declaredEffect > 0 ? requiredPairedSampleSize(pairedCv, declaredEffect) : null;
	// Why the required n is unknown matters: "the baseline is not positive" and
	// "there are not enough pairs to estimate a spread" are different facts.
	const need =
		requiredN !== null
			? `+${(declaredEffect * 100).toFixed(0)}% needs ${requiredN} pair(s) at the observed paired CV`
			: sdDiff === null
				? "the required n is unknown (fewer than two pairs, so the spread cannot be estimated)"
				: "the required n is unknown (the baseline is not positive, so a relative effect is undefined)";

	const verdict: PairedArmReport["verdict"] =
		ci !== null && (ci[0] > 0 || ci[1] < 0) ? "detected" : "not determinable";

	// The next step: what the reader should do now. The rules (how many more
	// pairs, which cells are worth retrying) are the server's, not the page's.
	//
	// **已经重跑成功的那一格不再算「值得重跑」**（2026-12-08 真机，seed 55）：
	// 它的第一次尝试被配额打断 ⇒ 被记进 `excludedRetryable` ⇒ 但**重跑已经
	// 成功** ⇒ 那一对**已经有读数** ⇒ 再建议「重跑 seed 55」是**白花配额**。
	// ⇒ 只保留**还没有可用配对**的 seed。
	const pairedSeeds = new Set(pairs.map((p) => p.seed));
	const retryable = excludedRetryable.filter((e) => e.seed === null || !pairedSeeds.has(e.seed));
	const nextStep = nextStepForPaired({
		verdict,
		pairs: pairs.length,
		requiredN,
		excludedRetryable: retryable.length,
		excludedSeeds: retryable.map((e) => e.seed).filter((s): s is number => s !== null),
	});

	const what = `${reading.label} (${reading.unit})`;
	let message: string;
	if (pairs.length === 0) {
		message =
			`no usable pair for ${what}: every seed was excluded (${exclusions.length} exclusion(s)) ` +
			`- this comparison measured nothing`;
	} else if (ci === null) {
		message =
			`${pairs.length} usable pair(s) for ${what}, mean difference ` +
			`${meanDiff!.toFixed(3)} - a paired interval needs >= 3 pairs; ${need}`;
	} else {
		message =
			`paired mean difference ${meanDiff!.toFixed(3)} ${what}, 95% CI ` +
			`[${ci[0].toFixed(3)}, ${ci[1].toFixed(3)}] (n=${pairs.length} pair(s)) - ` +
			(verdict === "detected"
				? `the interval excludes 0`
				: `the interval includes 0 => NOT determinable under this design; ${need}`);
	}

	return {
		metric: reading,
		pairs,
		exclusions,
		excludedRetryable: retryable,
		nextStep,
		meanDiff,
		diffCi95: ci,
		pairedCv,
		requiredN,
		declaredEffect,
		verdict,
		verdictCard: pairedVerdictCard({
			pairs: pairs.length,
			verdict,
			measure: { id: reading.id, label: reading.label, unit: reading.unit },
			meanDiff,
			ci,
			pairedCv,
			requiredN,
			declaredEffect,
		}),
		message,
	};
}
