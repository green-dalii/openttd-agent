/**
 * Pure statistical tests, bootstrap CIs, power calculations, and learning-curve
 * estimators extracted from `src/evolution/metrics.ts` (#126).
 *
 * 禁止: 任何 IO；禁止推断因果（只输出统计量与预登记判据）。
 */

/** log-factorial via lgamma-free loop (n is small here: a few dozen runs). */
function lnFact(n: number): number {
	let acc = 0;
	for (let i = 2; i <= n; i++) acc += Math.log(i);
	return acc;
}

function lnChoose(n: number, k: number): number {
	if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
	return lnFact(n) - lnFact(k) - lnFact(n - k);
}

/**
 * Two-sided Fisher exact test on the hurdle (delivered > 0) counts.
 * Exact, not chi-square: at n=5-40 per arm the counts are small and an
 * approximation would invent significance.
 */
export function fisherExactTwoSided(a: number[], b: number[]): number | null {
	const k1 = a.filter((v) => v > 0).length;
	const k2 = b.filter((v) => v > 0).length;
	const n1 = a.length;
	const n2 = b.length;
	const K = k1 + k2;
	const N = n1 + n2;
	if (n1 === 0 || n2 === 0 || N === 0) return null;
	const pOf = (x: number) => Math.exp(lnChoose(K, x) + lnChoose(N - K, n1 - x) - lnChoose(N, n1));
	const p0 = pOf(k1);
	const lo = Math.max(0, n1 - (N - K));
	const hi = Math.min(n1, K);
	let p = 0;
	for (let x = lo; x <= hi; x++) {
		const px = pOf(x);
		if (px <= p0 * (1 + 1e-9)) p += px;
	}
	return Math.min(1, p);
}

/** Ranks with ties averaged (standard Mann-Whitney preparation). */
function ranks(values: number[]): number[] {
	const idx = values.map((v, i) => ({ v, i })).sort((x, y) => x.v - y.v);
	const out = new Array<number>(values.length).fill(0);
	let i = 0;
	while (i < idx.length) {
		let j = i;
		while (j + 1 < idx.length && idx[j + 1]!.v === idx[i]!.v) j++;
		const avg = (i + j) / 2 + 1;
		for (let k = i; k <= j; k++) out[idx[k]!.i] = avg;
		i = j + 1;
	}
	return out;
}

/**
 * Two-sided Mann-Whitney U (normal approximation with continuity correction).
 * Chosen as the secondary statistic because it uses ORDER only: the outcome is
 * zero-inflated and heavy-tailed, and ranks do not care that one run delivered 77.
 */
export function mannWhitneyTwoSided(a: number[], b: number[]): number | null {
	const n1 = a.length;
	const n2 = b.length;
	if (n1 === 0 || n2 === 0) return null;
	const all = [...a, ...b];
	const r = ranks(all);
	const r1 = r.slice(0, n1).reduce((x, y) => x + y, 0);
	const u = r1 - (n1 * (n1 + 1)) / 2;
	const mu = (n1 * n2) / 2;
	const n = n1 + n2;
	// Tie correction: critical on zero-inflated delivery distributions (#122).
	const counts = new Map<number, number>();
	for (const v of all) counts.set(v, (counts.get(v) ?? 0) + 1);
	let tieSum = 0;
	for (const t of counts.values()) {
		if (t > 1) tieSum += t * t * t - t;
	}
	const tieFactor = n > 1 ? 1 - tieSum / (n * (n * n - 1)) : 1;
	const variance = ((n1 * n2 * (n + 1)) / 12) * Math.max(0, tieFactor);
	const sd = Math.sqrt(variance);
	if (sd === 0) return null;
	const z = (Math.abs(u - mu) - 0.5) / sd;
	return Math.min(1, 2 * (1 - normalCdf(Math.max(0, z))));
}

function normalCdf(z: number): number {
	return 0.5 * (1 + erf(z / Math.SQRT2));
}

/** Abramowitz-Stegun 7.1.26 — plenty for a p value at these sample sizes. */
function erf(x: number): number {
	const sign = x < 0 ? -1 : 1;
	const ax = Math.abs(x);
	const t = 1 / (1 + 0.3275911 * ax);
	const y =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
			t *
			Math.exp(-ax * ax);
	return sign * y;
}

/**
 * Percentile bootstrap CI for the difference of means (2000 draws, seeded by a
 * simple LCG so a verdict is reproducible from the same data).
 */
export function bootstrapMeanDiffCi(
	a: number[],
	b: number[],
	iters = 2000,
): [number, number] | null {
	if (a.length === 0 || b.length === 0) return null;
	let seed = 123456789;
	const rnd = () => {
		seed = (1103515245 * seed + 12345) % 2147483648;
		return seed / 2147483648;
	};
	const pick = (list: number[]) => list[Math.floor(rnd() * list.length)]!;
	const diffs: number[] = [];
	for (let i = 0; i < iters; i++) {
		let sa = 0;
		for (let k = 0; k < a.length; k++) sa += pick(a);
		let sb = 0;
		for (let k = 0; k < b.length; k++) sb += pick(b);
		diffs.push(sa / a.length - sb / b.length);
	}
	diffs.sort((x, y) => x - y);
	const lo = diffs[Math.floor(0.025 * iters)]!;
	const hi = diffs[Math.floor(0.975 * iters)]!;
	return [lo, hi];
}

/**
 * Percentile bootstrap CI for the mean of ONE sample (same LCG discipline
 * as `bootstrapMeanDiffCi`: <3 values → null, never a fabricated interval).
 * Used by the route feature integrator (Issue #107 P2) where the sample is
 * unpaired by construction.
 */
export function bootstrapMeanCi(
	values: number[],
	iters = 2000,
): [number, number] | null {
	if (values.length < 3) return null;
	let seed = 20261218;
	const rnd = () => {
		seed = (1103515245 * seed + 12345) % 2147483648;
		return seed / 2147483648;
	};
	const means: number[] = [];
	for (let i = 0; i < iters; i++) {
		let sum = 0;
		for (let k = 0; k < values.length; k++) sum += values[Math.floor(rnd() * values.length)]!;
		means.push(sum / values.length);
	}
	means.sort((a, b) => a - b);
	return [
		means[Math.floor(means.length * 0.025)]!,
		means[Math.floor(means.length * 0.975)]!,
	];
}

/** Median of a non-empty list (distribution-aware companion to `mean`). */
export function median(list: number[]): number | null {
	if (list.length === 0) return null;
	const s = [...list].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function requiredSampleSize(cv: number, effectSize: number): number {
	if (!(cv > 0) || !(effectSize > 0)) return Number.POSITIVE_INFINITY;
	return Math.ceil(16 * Math.pow(cv / effectSize, 2));
}

/**
 * 检出 `effectSize`（相对提升）所需**配对数**（单样本配对检验近似，#122）：
 *   n_pairs ≈ (z_0.975 + z_0.80)² · (CV_paired / effect)² + 2 ≈ 8 · (CV_paired / effect)² + 2
 * `pairedCv = sd(T - C) / controlMean` 本身已含两臂做差的方差因子，不能再乘 2。
 */
export function requiredPairedSampleSize(pairedCv: number, effectSize: number): number {
	if (!(pairedCv > 0) || !(effectSize > 0)) return Number.POSITIVE_INFINITY;
	return Math.ceil(8 * Math.pow(pairedCv / effectSize, 2)) + 2;
}

export interface PowerVerdict {
	/** null = 缺参数不可判（不是放行）。 */
	detectable: boolean | null;
	/** 需要的每臂局数；不可判时为 null。 */
	requiredN: number | null;
	/** 人类可读的裁决说明（含所需 n 与现实 n）。 */
	message: string;
}

/** 一次比较能不能裁决：n 够不够检出声明的效应量。 */
export function powerVerdict(args: {
	declaredEffect: number | null;
	observedCv: number | null;
	actualN: number;
}): PowerVerdict {
	if (args.declaredEffect === null || !(args.declaredEffect > 0)) {
		return { detectable: null, requiredN: null, message: "no declared effect size (pre-registration missing)" };
	}
	if (args.observedCv === null || !(args.observedCv > 0)) {
		return { detectable: null, requiredN: null, message: "observed CV unavailable - power not determinable" };
	}
	const required = requiredSampleSize(args.observedCv, args.declaredEffect);
	if (args.actualN >= required) {
		return {
			detectable: true,
			requiredN: required,
			message: `powered: ${args.actualN} run(s)/arm >= ${required} required (CV ${(args.observedCv * 100).toFixed(0)}%, effect +${(args.declaredEffect * 100).toFixed(0)}%)`,
		};
	}
	return {
		detectable: false,
		requiredN: required,
		message:
			`!! UNDERPOWERED: detecting +${(args.declaredEffect * 100).toFixed(0)}% at CV ${(args.observedCv * 100).toFixed(0)}% ` +
			`needs ${required} run(s)/arm; this comparison has ${args.actualN}. ` +
			"Pre-registered rule: refuse, do not report a p-value.",
	};
}

/* ============================================================
 * P2-2 预登记分析核：M5 学习曲线 + M4b 经验成绩分布
 * ============================================================
 *
 * M5 预登记（ROADMAP R5）：同一 agent 连续 N 局、记忆累积，检验 deliveredRun
 * 随局序号的趋势 —— Spearman ρ + 线性斜率 + bootstrap CI（种子固定，可复现）。
 * **CI 含 0 = 「该设计下不可判定」**，不是"没有趋势"；并给出实测 CV 与 +40%
 * 效应所需样本（预登记效应量）。N 上限 10（预登记）。
 *
 * M4b：**观测性**，不做因果主张（因果要 A/B）：哪条经验被用过、用过它的局的
 * 成绩分布。没被任何经验覆盖的局不冒充"某经验的效果"。
 */

/**
 * The most runs the M5 trend analysis reads (pre-registered cap).
 *
 * Why it is exported: the **next step** must know whether a required n is
 * reachable at all ⇒ "run 44 more" when only the first 10 are analysed would
 * be a promise the design cannot keep.
 */
export const M5_MAX_N = 10;
export const M5_DECLARED_EFFECT = 0.4; // 预登记：+40%

/** 固定种子的 LCG（bootstrap 可复现——CI 不许每次跑都变）。 */
function lcg(seed: number): () => number {
	let s = seed >>> 0 || 1;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

/** Spearman ρ（并列取平均秩）。 */
function spearman(xs: number[], ys: number[]): number | null {
	const n = xs.length;
	if (n < 3) return null;
	const ranks = (v: number[]): number[] => {
		const idx = v.map((val, i) => [val, i] as const).sort((a, b) => a[0] - b[0]);
		const r = new Array<number>(n);
		let i = 0;
		while (i < n) {
			let j = i;
			while (j + 1 < n && idx[j + 1]![0] === idx[i]![0]) j++;
			const avg = (i + j) / 2 + 1;
			for (let k = i; k <= j; k++) r[idx[k]![1]] = avg;
			i = j + 1;
		}
		return r;
	};
	const rx = ranks(xs);
	const ry = ranks(ys);
	const mx = rx.reduce((a, b) => a + b, 0) / n;
	const my = ry.reduce((a, b) => a + b, 0) / n;
	let num = 0;
	let dx = 0;
	let dy = 0;
	for (let i = 0; i < n; i++) {
		num += (rx[i]! - mx) * (ry[i]! - my);
		dx += (rx[i]! - mx) * (rx[i]! - mx);
		dy += (ry[i]! - my) * (ry[i]! - my);
	}
	if (dx === 0 || dy === 0) return null;
	return num / Math.sqrt(dx * dy);
}

export interface LearningCurvePoint {
	index: number;
	delivered: number;
	memorySize?: number;
}

export interface LearningCurve {
	n: number;
	spearman: number | null;
	slopePerRun: number | null;
	slopeCi95: [number, number] | null;
	/** "rising" | "falling" | "not determinable"（预登记：CI 含 0 不叫 flat）。 */
	verdict: "rising" | "falling" | "not determinable";
	/**
	 * The observed relative spread of the readings (null when it cannot be
	 * computed) and the runs needed for the pre-registered effect.
	 *
	 * Why they are exposed: the **card** (D165–D167) needs the *facts* to say
	 * "not determinable, 50 more runs are needed" in the reader's language -
	 * a sentence with numbers inside cannot be translated.
	 */
	slopeCv: number | null;
	requiredRuns: number | null;
	message: string;
}

export function learningCurve(points: LearningCurvePoint[]): LearningCurve {
	const capped = points.slice(0, M5_MAX_N);
	const over = points.length > M5_MAX_N;
	const ys = capped.map((p) => p.delivered);
	const xs = capped.map((p) => p.index);
	const n = ys.length;
	const base = { n, spearman: spearman(xs, ys) };
	if (n < 3) {
		return {
			...base,
			slopePerRun: null,
			slopeCi95: null,
			verdict: "not determinable",
			slopeCv: null,
			requiredRuns: null,
			message: `only ${n} run(s) - a trend needs >= 3${over ? ` (analysis uses the first ${M5_MAX_N}, pre-registered cap)` : ""}`,
		};
	}
	const meanY = ys.reduce((a, b) => a + b, 0) / n;
	const meanX = xs.reduce((a, b) => a + b, 0) / n;
	let num = 0;
	let den = 0;
	for (let i = 0; i < n; i++) {
		num += (xs[i]! - meanX) * (ys[i]! - meanY);
		den += (xs[i]! - meanX) * (xs[i]! - meanX);
	}
	const slope = den === 0 ? null : num / den;
	// bootstrap CI（种子固定；重采样点对，保留 x-y 配对）
	const rnd = lcg(20261008);
	const B = 1000;
	const slopes: number[] = [];
	for (let b = 0; b < B; b++) {
		const sx: number[] = [];
		const sy: number[] = [];
		for (let i = 0; i < n; i++) {
			const j = Math.floor(rnd() * n);
			sx.push(xs[j]!);
			sy.push(ys[j]!);
		}
		const mY = sy.reduce((a, c) => a + c, 0) / n;
		const mX = sx.reduce((a, c) => a + c, 0) / n;
		let nn = 0;
		let dd = 0;
		for (let i = 0; i < n; i++) {
			nn += (sx[i]! - mX) * (sy[i]! - mY);
			dd += (sx[i]! - mX) * (sx[i]! - mX);
		}
		if (dd !== 0) slopes.push(nn / dd);
	}
	slopes.sort((a, b) => a - b);
	const ci: [number, number] | null =
		slopes.length >= 100
			? [slopes[Math.floor(slopes.length * 0.025)]!, slopes[Math.floor(slopes.length * 0.975)]!]
			: null;
	const sd = Math.sqrt(ys.reduce((a, b) => a + (b - meanY) * (b - meanY), 0) / n);
	const cv = meanY !== 0 ? Math.abs(sd / meanY) : null;
	const need = cv !== null ? requiredSampleSize(cv, M5_DECLARED_EFFECT) : null;
	const overNote = over ? ` (first ${M5_MAX_N} of ${points.length} runs used, pre-registered cap)` : "";
	if (slope === null || ci === null) {
		return {
			...base,
			slopePerRun: slope,
			slopeCi95: ci,
			verdict: "not determinable",
			slopeCv: cv,
			requiredRuns: need,
			message: `slope not estimable from ${n} run(s)${overNote}`,
		};
	}
	if (ci[0] > 0 || ci[1] < 0) {
		const dir = ci[0] > 0 ? "rising" : "falling";
		return {
			...base,
			slopePerRun: slope,
			slopeCi95: ci,
			verdict: dir,
			slopeCv: cv,
			requiredRuns: need,
			message: `slope ${slope.toFixed(2)}/run, 95% CI [${ci[0].toFixed(2)}, ${ci[1].toFixed(2)}] excludes 0${overNote}`,
		};
	}
	return {
		...base,
		slopePerRun: slope,
		slopeCi95: ci,
		verdict: "not determinable",
		slopeCv: cv,
		requiredRuns: need,
		message:
			`slope ${slope.toFixed(2)}/run, 95% CI [${ci[0].toFixed(2)}, ${ci[1].toFixed(2)}] includes 0 - ` +
			`this design cannot decide${overNote}. Observed CV ${cv !== null ? (cv * 100).toFixed(0) + "%" : "unknown"}; ` +
			`detecting +${M5_DECLARED_EFFECT * 100}% needs ${need !== null ? need + " run(s)" : "an unknown n"} (pre-registered effect).`,
	};
}
