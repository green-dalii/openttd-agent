/**
 * **One** verdict shape for every verdict the dashboard shows.
 *
 * 职责（只有这一件）：**判决的闭集 id** + **读数的四态** + **判决卡的结构**。
 *
 * 为什么要有它（2026-12-04 真机审计，D165–D167）：
 *   - 判决原来有**两种**写法：服务端的一段**英文散文**（页面照抄 ⇒ 中文界面漏英文，
 *     D166）与页面自己拼的**中文**（配对面板）⇒ 两种判决**长得不一样**，
 *     读者学不会看，也说不清哪一个是权威；
 *   - 「没测到 / 失败 / 被排除 / 真实 0」四种读数**长得一样**（都是一个数）
 *     ⇒ 读者分不出「测到 0」与「没测到」（D60 的视觉版）。
 *
 * ⇒ 规则：**服务端给 id + 结构，页面只按 id 翻 + 照抄数字**。
 *   页面**不许**重算判决、**不许**拼英文（D104/D166）。
 *
 * 为什么 id 在服务端而不是页面：服务端是**规则**的持有者（配对、四轴、成长），
 * 它能产出哪个 id，词表就得有哪个 id 的词条 ⇒ 覆盖度由单测守
 * （`test/unit/i18n.test.ts`）。
 */

/** The closed set of verdict ids (the page localizes **by id**). */
export const VERDICT_IDS = [
	// The paired (same seed) comparison.
	"paired.detected",
	"paired.not_determinable",
	"paired.no_pairs",
	// The two-arm comparison (memory vs no memory).
	"arms.conclusive",
	"arms.not_enough_runs",
	"arms.confounded",
	"arms.no_data",
	// The growth trend.
	"growth.rising",
	"growth.falling",
	"growth.not_determinable",
] as const;

export type VerdictId = (typeof VERDICT_IDS)[number];

/**
 * The **four** states a reading can be in.
 *
 * Why four and not two: 「没测到」「失败」「被排除」「真实零」是**四种不同的
 * 事实**（D60/D151/D155）⇒ 页面必须给它们**四种不同的形态**，否则读者会把
 * 「没测到」读成「测到 0」。
 */
export const MEASUREMENT_STATES = ["measured", "not_measured", "failed", "excluded"] as const;

export type MeasurementState = (typeof MEASUREMENT_STATES)[number];

/** What the verdict is about (the server's wording; the page shows it as-is). */
export interface VerdictMeasure {
	id: string;
	label: string;
	unit: string;
}

/** A named reason behind the verdict (the page localizes it **by id**). */
export interface VerdictReason {
	id: string;
	/** The server's own wording — the fallback when the locale has no entry. */
	text: string;
	/** How many times it applies (null when it is not a count). */
	count: number | null;
}

/** The card every verdict is rendered as. */
export interface VerdictCard {
	/** The verdict's id — the page localizes **by id**. */
	id: VerdictId;
	/** The server's own sentence (the fallback when the locale has no entry). */
	text: string;
	/** Which of the four states this reading is in. */
	state: MeasurementState;
	/** What it is about (null when the verdict is not about a reading). */
	measure: VerdictMeasure | null;
	/** The reading itself (null = not measured — never 0). */
	value: number | null;
	/** The interval (null = the rule produces none). */
	ci: [number, number] | null;
	/** How much more is needed (null = unknown). */
	requiredN: number | null;
	/**
	 * What the required n counts: **pairs** (the paired comparison) or **runs**
	 * (the arm comparison and the growth trend).
	 *
	 * Why the server owns it: the two are different units and the page used to
	 * say "pairs" for a number that counted runs (D166's cousin: the sentence
	 * looked right but counted the wrong thing).
	 */
	requiredUnit: "pairs" | "runs" | null;
	/** The declared effect the power arithmetic is based on (null = none). */
	declaredEffect: number | null;
	/** The named reasons behind the verdict. */
	reasons: VerdictReason[];
}

/**
 * Build a verdict card.
 *
 * The defaults are the **honest** ones: a missing reading is `not_measured`
 * with a `null` value (never 0), and no reasons.
 */
export function verdictCard(args: {
	id: VerdictId;
	text: string;
	state?: MeasurementState;
	measure?: VerdictMeasure | null;
	value?: number | null;
	ci?: [number, number] | null;
	requiredN?: number | null;
	requiredUnit?: "pairs" | "runs" | null;
	declaredEffect?: number | null;
	reasons?: VerdictReason[];
}): VerdictCard {
	const value = typeof args.value === "number" && Number.isFinite(args.value) ? args.value : null;
	const hasValue = value !== null;
	return {
		id: args.id,
		text: args.text,
		// A reading that was never taken is **not measured**; anything else that
		// carries a number was measured.
		state: args.state ?? (hasValue ? "measured" : "not_measured"),
		measure: args.measure ?? null,
		value,
		ci: args.ci ?? null,
		requiredN: typeof args.requiredN === "number" && Number.isFinite(args.requiredN) ? args.requiredN : null,
		requiredUnit: args.requiredUnit ?? null,
		declaredEffect:
			typeof args.declaredEffect === "number" && Number.isFinite(args.declaredEffect)
				? args.declaredEffect
				: null,
		reasons: args.reasons ?? [],
	};
}

/**
 * The paired verdict (same seed, one pair per map).
 *
 * Why "no pairs" is its own id: zero pairs is **not** "not determinable" —
 * there is nothing to be uncertain about, there is simply nothing to compare
 * (the page must not show a required-n for a comparison that has no sample).
 */
export function pairedVerdictCard(args: {
	pairs: number;
	verdict: "detected" | "not determinable";
	measure: VerdictMeasure;
	meanDiff: number | null;
	ci: [number, number] | null;
	pairedCv: number | null;
	requiredN: number | null;
	declaredEffect: number;
}): VerdictCard {
	if (args.pairs <= 0) {
		return verdictCard({
			id: "paired.no_pairs",
			text: "no paired comparison yet (a pair is one seed, one control run, one treatment run)",
			measure: args.measure,
		});
	}
	return verdictCard({
		id: args.verdict === "detected" ? "paired.detected" : "paired.not_determinable",
		text:
			args.verdict === "detected"
				? "the interval excludes 0 => the difference is detected under this design"
				: "the interval includes 0 => not determinable under this design",
		measure: args.measure,
		value: args.meanDiff,
		ci: args.ci,
		requiredN: args.requiredN,
		requiredUnit: "pairs",
		declaredEffect: args.declaredEffect,
	});
}

/**
 * The two-arm verdict (memory vs no memory).
 *
 * The reasons are **named** so the page can say *how far off* the arms are
 * ("the with-lessons arm has 2 runs, 5 are needed") instead of repeating the
 * server's sentence.
 */
export function armsVerdictCard(args: {
	conclusive: boolean;
	confounded: boolean;
	withCount: number;
	withoutCount: number;
	requiredPerArm: number;
	delta: number | null;
	measure: VerdictMeasure;
}): VerdictCard {
	const reasons: VerdictReason[] = [];
	if (args.withCount < args.requiredPerArm) {
		reasons.push({
			id: "arms.short_arm",
			text: `the with-lessons arm has ${args.withCount} run(s), ${args.requiredPerArm} are needed`,
			count: args.requiredPerArm - args.withCount,
		});
	}
	if (args.withoutCount < args.requiredPerArm) {
		reasons.push({
			id: "arms.short_control_arm",
			text: `the control arm has ${args.withoutCount} run(s), ${args.requiredPerArm} are needed`,
			count: args.requiredPerArm - args.withoutCount,
		});
	}
	if (args.confounded) {
		return verdictCard({
			id: "arms.confounded",
			text: "the arms finished construction at different rates => their money is not comparable",
			state: "excluded",
			measure: args.measure,
			// The delta is **not** shown: a run that never built spends nothing,
			// so its money is higher BECAUSE it failed (SPEC §5.3 forbids
			// speculative conclusions - a number nobody should believe yet is
			// not shown as if it were a result).
			value: null,
			reasons,
		});
	}
	if (args.conclusive) {
		return verdictCard({
			id: "arms.conclusive",
			text: "both arms are at the sample floor and comparable",
			measure: args.measure,
			value: args.delta,
			reasons,
		});
	}
	if (args.withCount === 0 && args.withoutCount === 0) {
		return verdictCard({
			id: "arms.no_data",
			text: "no runs on either arm yet",
			state: "not_measured",
			measure: args.measure,
			reasons,
		});
	}
	return verdictCard({
		id: "arms.not_enough_runs",
		text: "not enough runs on one of the arms to decide",
		// The comparison is **not established** ⇒ the state says so, and no
		// number is presented as a result (the reasons say how far off it is).
		state: "not_measured",
		measure: args.measure,
		value: null,
		reasons,
	});
}

/** The growth verdict (the trend over a model's runs). */
export function growthVerdictCard(args: {
	verdict: "rising" | "falling" | "not determinable";
	slope: number | null;
	ci: [number, number] | null;
	cv: number | null;
	requiredN: number | null;
	declaredEffect: number | null;
}): VerdictCard {
	const id: VerdictId =
		args.verdict === "rising"
			? "growth.rising"
			: args.verdict === "falling"
				? "growth.falling"
				: "growth.not_determinable";
	return verdictCard({
		id,
		text:
			args.verdict === "not determinable"
				? args.ci === null
					? "not enough comparable runs to compute a trend"
					: "the interval includes 0 — this design cannot decide"
				: `the interval excludes 0 — the trend is ${args.verdict}`,
		value: args.slope,
		ci: args.ci,
		requiredN: args.requiredN,
		requiredUnit: "runs",
		declaredEffect: args.declaredEffect,
	});
}
