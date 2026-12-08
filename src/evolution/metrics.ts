/**
 * Evolution metrics — the cross-game ledger (SPEC §5.2 #3).
 *
 * 职责: 把每局结束时的 `SessionMeta` 投影成**可跨局比较**的一条指标记录，
 *   并提供按 seed 分组、按"是否注入记忆"分臂的对照统计。纯函数，无 IO。
 *
 * 为什么先做这一层（SPEC §5.2）: 三机制里 lessons/策略都建立在"能度量"之上。
 *   没有跨局指标，就无法回答"注入 lessons 到底有没有用"，反思与蒸馏会退化成
 *   自我感觉良好。所以 metrics 是进化闭环的前置条件。
 *
 * 为什么必须记录 `memory` 字段: SPEC §5.2 #3 的对照实验是「同 seed，有无 lessons」。
 *   **自变量不记录，实验就不成立** —— 那只是把两个数字并排放着。因此每局都记下
 *   本局实际注入了多少 lessons/策略。
 *
 * 事实来源: SPEC §5.2（三机制）、§5.3（收敛防抖：限量/阈值/禁止臆测因果）、
 *   §7 #4（跨局指标对比）。
 * 禁止:
 *   - 在此做 IO（落盘见 store.ts）。
 *   - **推断因果**（SPEC §5.3 明确禁止）：本文件只做统计量与差值，
 *     措辞上不得声称"因为注入了 lessons 所以更好"。
 */

import type { SessionMeta } from "../agent/session-store.js";
import { projectManifest, type RunManifest } from "../agent/manifest.js";
import { classifyOutcome } from "./outcome.js";
import { armsVerdictCard, type VerdictCard } from "./verdict.js";
import { nextStepForArms, type NextStep } from "./next-step.js";

/** Injectable subset for tests and callers that do not have the store handy. */
export interface SessionMetaLike {
	gameVersion?: string | null;
	id: string;
	mode: string;
	status: string;
	startedAt: number;
	endedAt?: number;
	seed: number;
	appVersion?: string;
	llm?: { providerId?: string; model?: string; kind?: string };
	/** Assigned arm (N2-5 fix): recorded by the runner, not inferred later. */
	arm?: "treatment" | "control";
	/** Verified-freeze stats (SPEC §10.60), recorded by the runner. */
	freeze?: { confirmed: number; unconfirmed: number; failures: number; watchdogTrips: number; maxHoldMs: number } | null;
	/** Run manifest (D3b/S9), recorded by the runner. */
	manifest?: RunManifest;
	outcome?: {
		constructionDone?: boolean;
		money?: string | number;
		/** 局是在暂停中结束的（SPEC §10.101）；true = 不可用于比较。 */
		blockedByPause?: boolean;
		pausedBy?: "agent" | "dashboard" | null;
		/** 局结束时世界是否冻住（且不是 harness 按住的）——SPEC §10.102。 */
		worldFrozen?: boolean;
		/** 距离世界最后一次推进过了多久（ms）；未记录则缺席。 */
		worldFrozenMs?: number;
		/** Company income (N2-4); absent when the packet never arrived. */
		income?: number;
		/**
		 * The provider failed too many times in a row and the run stopped
		 * (D148). The row must carry it: without it the run is classified by
		 * its score ("delivered") although its actions were cut short.
		 */
		providerFailed?: boolean;
		/**
		 * **Which** provider failure it was: `rate_limited`（配额用完 ⇒ 该重跑这一格）
		 * vs `other`（鉴权/请求形状坏了 ⇒ 重跑没有意义 ⇒ 坏样本）。
		 */
		providerFailureKind?: "rate_limited" | "other";
		/** The action budget was spent (D137): the model was asked as often as it was allowed. */
		actionBudgetSpent?: boolean;
		/**
		 * 本局的净现金流（Issue #104 P0b）：`money − loan`，即自公司创建以来的净现金流。
		 * absent = 没测到（不是 0）。
		 */
		netCashFlow?: number;
		/** 是否**真的**与引擎自报的整年值核对过（跨过年边界且对得上）。 */
		netCashFlowVerified?: boolean;
		/** 净现金流的每游戏日速率（净现金流 ÷ 这一局经过的游戏日）。 */
		profitPerDay?: number;
		/**
		 * 公司级**运营利润**（本局累计、跨年连续、卖车不丢）：只有“运货收入 − 运行成本”，
		 * **不含**基建/购车/利息 ⇒ 与 `netCashFlow` 是**两个量**。
		 * absent = 没测到（不是 0）。
		 */
		operatingProfit?: number;
		/** 运营利润的每游戏日速率；absent = 缺读数或分母不是正数。 */
		operatingProfitPerDay?: number;
		/**
		 * 运营利润的**每决策**速率（质量口径，D137）；absent = 没测到。
		 *
		 * 为什么两个分母都要：`/日` 的分母是"环境走了多少天" ⇒ 它把「动作了多少」
		 * 混进来 ⇒ 两臂的 `/日` 差可能只是「问得多」（N1：/日 +19.12、/决策 −3.22）。
		 */
		operatingProfitPerDecision?: number;
		/** 交付量的**每决策**速率（质量口径）；absent = 没测到。 */
		deliveredPerDecision?: number;
		/** 累计值是否完整（false = 下界）；absent = 没测到。 */
		operatingProfitComplete?: boolean;
		/**
		 * Cargo/passengers delivered (N2-4b); absent when never reported.
		 *
		 * RAW reading: `cur_economy.delivered_cargo`, which OpenTTD resets every
		 * quarter - so this is a partial-quarter count and NOT comparable across
		 * runs (SPEC §10.65). Kept because it is the wire truth; comparisons use
		 * `deliveredRun`.
		 */
		delivered?: number;
		/** Integrated across the quarterly reset - the comparable flow outcome. */
		deliveredRun?: number;
		/** False when whole quarters went unseen (`deliveredRun` is a lower bound). */
		deliveredRunComplete?: boolean;
		/** Delivery split by cargo type (GS cargo-monitor measure); absent = never reported. */
		deliveredByCargo?: { label: string; amount: number }[];
		/** GS error replies (channel health, SPEC §10.66). */
		gsErrors?: number;
		/** Per-decision tool-budget refusals (R1): >0 means the run hit its ceiling. */
		toolBudgetBlocks?: number;
		/**
		 * 线路数（GS 登记的线路：模型下单、GS 接受的那几条）。
		 *
		 * 归一化读数的**分母**（ROADMAP 待办 #4）。0 是真的读数（模型什么都没建）；
		 * 缺席 = 没测到（老局没记这个字段）⇒ 归一化时是"不可判定"，不是 0。
		 */
		lines?: number;
		/** Simulated days covered (G1, SPEC §10.68). */
		simulatedDays?: number;
		/** Episode horizon in simulated days (null = none). */
		horizonDays?: number | null;
		/** False when the wall-clock cap fired first. */
		reachedHorizon?: boolean;
		/** S1/G4 scenario (see GameMetric.scenario). */
		scenario?: "freeform" | "prebuilt";
		scenarioReason?: string | null;
		deliveredAtReady?: number | null;
		vehicles?: number;
		stations?: number;
	};
	totals?: {
		decisions?: number;
		toolCalls?: number;
		toolFailures?: number;
		/** Calls the framework refused (D151); absent on legacy rows. */
		budgetBlocks?: number;
		/** The model's answers (the actions) — the per-decision denominator (D155). */
		actionAnswers?: number;
		/** Model calls that failed (not actions). */
		actionFailures?: number;
		usage?: {
			totalTokens?: number;
			costTotal?: number;
			costKnown?: boolean;
			peakRequestTokens?: number;
			peakRequestTurn?: number | null;
		};
	};
}

/** One finished (or abandoned) game, flattened for comparison. */
export interface GameMetric {
	id: string;
	seed: number;
	mode: string;
	status: string;
	startedAt: number;
	durationMs: number;
	appVersion: string;
	/** "real" | "faux" | "" — faux runs are excluded from comparisons. */
	llmKind: string;
	llmModel: string;
	constructionDone: boolean | null;
	money: number;
	/**
	 * Company income (N2-4). null when the run never reported one - a missing
	 * reading is NOT a zero: money is dominated by spending (building costs
	 * money), so income is the metric that says whether the lines earn anything.
	 *
	 * 口径（Issue #104 P0b 澄清）：它是**当年迄今净现金流**（SPEC §10.55），年边界
	 * 归零 ⇒ 局跨过年时它只覆盖最后一年。**它不是本局的收益**（那是 `netCashFlow`）。
	 */
	income: number | null;
	/**
	 * 本局的净现金流（Issue #104 P0b）：`money − loan` = 自公司创建以来的净现金流。
	 * null = 没测到（不是 0）。
	 */
	netCashFlow: number | null;
	/** 是否**真的**与引擎自报的整年值核对过；null = 旧行没记。 */
	netCashFlowVerified: boolean | null;
	/**
	 * 净现金流的每游戏日速率（净现金流 ÷ 这一局经过的游戏日）。null = 没测到。
	 */
	profitPerDay: number | null;
	/**
	 * 公司级**运营利润**（本局累计、跨年连续、卖车不丢）：只有“运货收入 − 运行成本”，
	 * **不含**基建/购车/利息 ⇒ 与 `netCashFlow` 是**两个量**，不可互换。
	 * null = 没测到（不是 0）。
	 */
	operatingProfit: number | null;
	/** 运营利润的每游戏日速率；null = 没测到。 */
	operatingProfitPerDay: number | null;
	/**
	 * 运营利润的**每决策**速率（质量口径，D137）；null = 没测到。
	 *
	 * 问「策略好不好」读这个（分母是模型自己的动作数）；`/日` 是**公司口径**
	 * （这一局赚了多少），两者**不混用**。
	 */
	operatingProfitPerDecision: number | null;
	/** 交付量的**每决策**速率；null = 没测到。 */
	deliveredPerDecision: number | null;
	/** 累计值是否完整（false = 下界）；null = 没测到（旧行没记）。 */
	operatingProfitComplete: boolean | null;
	/**
	 * Cargo + passengers delivered (N2-4b). The admin packet's `income` is NET of
	 * expenses, so during construction it is always negative and inherits money's
	 * confound; deliveredCargo measures whether anything actually moved - unaffected
	 * by building costs and loans, and 0 is a legitimate reading (built, delivered
	 * nothing) distinct from a missing one.
	 *
	 * 口径：它是 OpenTTD **按货种的交付数组的求和**（`cur_economy.delivered_cargo`），
	 * 客运（CT_PASSENGERS）也在里面 ⇒ 这个数**同时含货物与客运**，不是纯货物吨数。
	 * 按货种拆分另有来源（GS 的 cargo monitor），口径不同，不可与之相加。
	 */
	delivered: number | null;
	/** Integrated past the quarterly reset; the comparable flow outcome (SPEC §10.65). */
	deliveredRun: number | null;
	/**
	 * Delivery split by cargo type (GS cargo-monitor measure, accumulated over the
	 * run). "PASS" is the passengers the admin's single counter folds in and
	 * cannot separate. Null when the GS never reported a split (old rows).
	 */
	deliveredByCargo: { label: string; amount: number }[] | null;
	/** False when whole quarters went unseen; null when not reported. */
	deliveredRunComplete: boolean | null;
	/**
	 * 线路数（GS 登记的线路：模型下单、GS 接受的那几条）。
	 *
	 * 归一化的**分母**（ROADMAP 待办 #4）：能力轴量的是总量，而总量的方差由
	 * "建了几条线"主导（那是建造策略的方差，不是模型能力的方差）。
	 * 0 是**真的读数**（模型什么都没建）；null = 没测到（老局没记这个字段）。
	 */
	lines?: number | null;
	/** GS error replies during the run; null when not reported (legacy rows). */
	gsErrors: number | null;
	/** Tool calls refused by the per-decision budget; null when not reported. */
	toolBudgetBlocks: number | null;
	/**
	 * The run ENDED while the world was paused (the agent's own `set_pause`,
	 * SPEC §10.101). Such a run did not "fail to learn" - it was stopped, so it
	 * must be excluded from every comparison (`comparableMetrics`).
	 */
	blockedByPause?: boolean;
	/**
	 * The provider failed too many times in a row and the run stopped (D148).
	 *
	 * The actions were cut short by an outside fault ⇒ this run says nothing
	 * about the model ⇒ excluded from every comparison, and named as such.
	 */
	providerFailed?: boolean;
	/**
	 * **Which** provider failure it was (2026-12-03): `rate_limited`（配额用完，
	 * 会自己恢复 ⇒ 该等一等**重跑这一格**）vs `other`（鉴权/请求形状坏了 ⇒ 等也没用
	 * ⇒ 这一格是坏样本）。让账本自己说得出「这一格该不该重跑」。
	 */
	providerFailureKind?: "rate_limited" | "other";
	/**
	 * The action budget was spent (D137): the model was asked as often as it was
	 * allowed to be. In a fixed-budget regime this is the **normal** end.
	 */
	actionBudgetSpent?: boolean;
	/** Who paused it; only meaningful together with `blockedByPause`. */
	pausedBy?: "agent" | "dashboard" | null;
	/**
	 * The run ended with the world frozen while the harness held nothing
	 * (SPEC §10.102). Distinct from `blockedByPause`: nobody stopped this run,
	 * the world simply stopped moving — so its outcome measures the environment,
	 * not the agent. Excluded from A/B with a disclosed count.
	 */
	worldFrozen?: boolean;
	/** Wall-clock ms from the last world advance to finalize; null = not reported. */
	worldFrozenMs: number | null;
	/** Simulated days this run covered; null when not reported (legacy rows). */
	simulatedDays: number | null;
	/** Episode horizon in simulated days; null when not reported or none set. */
	horizonDays: number | null;
	/** False when the wall-clock cap fired first: not a comparable observation. */
	reachedHorizon: boolean | null;
	/** Which scenario produced this run; null when not recorded (legacy rows). */
	scenario: "freeform" | "prebuilt" | null;
	/** Why the prebuilt setup ended as it did; null when not applicable. */
	scenarioReason: string | null;
	/** Cargo delivered before the measurement window opened (prebuilt only). */
	deliveredAtReady: number | null;
	vehicles: number;
	stations: number;
	decisions: number;
	toolCalls: number;
	toolFailures: number;
	/**
	 * Calls the framework refused because the per-decision tool budget was
	 * spent (D151). null / absent = **not measured** (legacy rows) - never 0.
	 */
	budgetBlocks?: number | null;
	/**
	 * The model's **answers** (the actions) — the denominator the per-decision
	 * readings used (D155). null = not measured (legacy rows).
	 *
	 * 为什么与 `decisions` 分开：provider 的失败不是动作（D148）⇒ `decisions`
	 * 算的是“发起过的决策”。两者都在行里 ⇒ 读数与它的分母同在 ⇒ 事后说得清。
	 */
	actionAnswers?: number | null;
	/** Model calls that failed (rate limit / auth / network) — not actions. */
	actionFailures?: number | null;
	totalTokens: number;
	costTotal: number;
	/**
	 * Whether costTotal is a measurement. `false` = the model had no price table
	 * (custom endpoint), so the efficiency axis must say "not measured" instead
	 * of reading $0.00 as "free". Absent on legacy rows (unknown).
	 */
	costKnown?: boolean;
	/**
	 * OpenTTD build used by this run (null = unknown; part of comparability).
	 * Optional because rows written before this field existed have no version.
	 */
	gameVersion?: string | null;
	/** G6: largest single request prompt, or null when the run measured none. */
	peakRequestTokens: number | null;
	peakRequestTurn: number | null;
	/** Facts injected from route-facts.jsonl (C-1) - counts toward treatment. */
	routeFactsInjected?: number;
	/**
	 * Verified-freeze stats for this run (2026-09-17), or null when the run never
	 * froze. Recorded separately from `arm` because the arm label describes the
	 * MEMORY variable - a freeze A/B runs both arms with --no-memory, so splitting
	 * by `arm` would put every run in one bucket.
	 */
	freeze?: { confirmed: number; unconfirmed: number; failures: number; watchdogTrips: number; maxHoldMs: number } | null;
	/**
	 * The arm the EXPERIMENT assigned this run to (2026-09-17).
	 * Authoritative when present: the arm must never be inferred from how much
	 * memory happened to be injected. /tmp/n2ab proved the difference - the first
	 * treatment run of a fresh data dir has nothing to inject yet (no lessons, no
	 * facts exist), so counting by injection put it in the control arm and the
	 * comparison ran 6 vs 4 while claiming 5 vs 5.
	 */
	arm?: "treatment" | "control";
	/** The experiment's independent variable: what memory was injected. */
	memory: { lessonsInjected: number; strategiesInjected: number; routeFactsInjected: number };
	/**
	 * Run manifest (D3b/S9): what the model actually was and under which
	 * scaffold. Legacy rows keep nulls - a missing record stays missing.
	 */
	manifest?: RunManifest;
	/**
	 * Why the run ended the way it did (D3b/S8): a zero score has several
	 * different causes, and they mean different things. Derived, never stored
	 * on the row by hand.
	 */
	outcomeClass?: string;
	/**
	 * The **server's** wording for that class (2026-12-05, D 类审计).
	 *
	 * Why the row needs it: the class is an **id**, and the page localizes ids
	 * by lookup. But the lookup only exists in the Chinese table ⇒ the English
	 * interface (and any locale without an entry) needs the server's own
	 * sentence as the fallback ⇒ without this field the fallback was the id
	 * itself (`provider_failed`) ⇒ the UI showed a code instead of a fact.
	 *
	 * Shape: the same `{id, text}` idea as `metricExclusion` — the id is the
	 * join key, the text is the server's canonical wording (B5).
	 */
	outcomeLabel?: string;
}

/** Minimum runs per arm before a difference is worth reporting (SPEC §5.3). */
/**
 * Minimum runs per arm before a difference is worth reporting (SPEC §5.3).
 *
 * Raised 3 -> 5 after the m3g rerun (2026-09-15): at n=3 a SINGLE run's built
 * rate flips the confounded guard (3/3 vs 2/3 is one run), so the verdict was
 * decided by one game. A sample size that one run can flip is not a sample.
 */
export const MIN_LESSON_SAMPLE = 5;

/** Delivered values of an arm (missing readings excluded, never zeroed). */
/**
 * The flow outcome for one arm, from ONE source only.
 *
 * `deliveredRun` (integrated past the quarterly reset, SPEC §10.65) is the
 * comparable figure; `delivered` is the raw partial-quarter counter. Mixing them
 * across arms would compare incomparable things, so the caller picks a single
 * source for both arms.
 */
function deliveredSeries(list: GameMetric[], source: DeliveredSource): number[] {
	return list
		.map((m) => (source === "run" ? m.deliveredRun : m.delivered))
		.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
}

/** Which flow figure a comparison used. */
export type DeliveredSource = "run" | "raw";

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
	const sd = Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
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

/** Median of a non-empty list (distribution-aware companion to `mean`). */
function median(list: number[]): number | null {
	if (list.length === 0) return null;
	const s = [...list].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function num(v: unknown): number {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
}

/**
 * Like `num`, but **null** for "not reported" instead of 0.
 *
 * Needed for W2's `worldFrozenMs`: 0 is a real reading there (the world advanced
 * right up to finalize), so folding "never recorded" into 0 would let an absent
 * fact masquerade as a measurement — the exact null≠0 confusion this repository
 * keeps paying for. `num` stays as it is for the older counters, whose lenient
 * default predates this and is not in scope here.
 */
function numOrNull(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Project a finished session into a ledger entry.
 *
 * `memory` records what was actually injected; callers that did not inject
 * anything get zeros, which is the honest default (and the control arm).
 */
export function toGameMetric(
	meta: SessionMetaLike | SessionMeta,
	memory?: { lessonsInjected?: number; strategiesInjected?: number; routeFactsInjected?: number },
): GameMetric {
	const o = (meta.outcome ?? {}) as SessionMetaLike["outcome"];
	const t = (meta.totals ?? {}) as SessionMetaLike["totals"];
	const u = (t && t.usage) || {};
	// An unfinished run has no honest duration; 0 beats a huge bogus number.
	const durationMs =
		typeof meta.endedAt === "number" && meta.endedAt >= meta.startedAt
			? meta.endedAt - meta.startedAt
			: 0;
	return {
		id: String(meta.id),
		seed: num(meta.seed),
		mode: String(meta.mode),
		status: String(meta.status),
		startedAt: num(meta.startedAt),
		durationMs,
		appVersion: String(meta.appVersion ?? ""),
		llmKind: String((meta.llm && meta.llm.kind) ?? ""),
		llmModel: String((meta.llm && meta.llm.model) ?? ""),
		// Unknown is null, never false: "we don't know" and "it failed" differ.
		constructionDone:
			o && o.constructionDone === true ? true : o && o.constructionDone === false ? false : null,
		money: num(o && o.money),
		arm: meta.arm === "treatment" || meta.arm === "control" ? meta.arm : undefined,
		freeze: meta.freeze ?? null,
		delivered:
			o && o.delivered !== undefined && o.delivered !== null && Number.isFinite(Number(o.delivered))
				? Number(o.delivered)
				: null,
		deliveredRun:
			o && o.deliveredRun !== undefined && o.deliveredRun !== null && Number.isFinite(Number(o.deliveredRun))
				? Number(o.deliveredRun)
				: null,
		deliveredRunComplete: o && typeof o.deliveredRunComplete === "boolean" ? o.deliveredRunComplete : null,
		deliveredByCargo:
			o && Array.isArray(o.deliveredByCargo) && o.deliveredByCargo.length
				? o.deliveredByCargo
						.filter((c: { label?: unknown; amount?: unknown }) =>
							c && typeof c.label === "string" && Number.isFinite(Number(c.amount)),
						)
						.map((c: { label: string; amount: number }) => ({ label: c.label, amount: Number(c.amount) }))
				: null,
		gsErrors: num(o && o.gsErrors),
		toolBudgetBlocks: num(o && o.toolBudgetBlocks),
		// 线路数（归一化的分母）：0 是真的读数（什么都没建），null = 没测到。
		lines: numOrNull(o && o.lines),
		// 暂停收场（SPEC §10.101）：只记 true（"确实是被暂停结束的"），
		// undefined = 不是这个原因（不写 false，避免"没记录"与"没发生"混同）。
		blockedByPause: o && o.blockedByPause === true ? true : undefined,
		// D148/D137: the two **named endings** must survive the projection, or
		// the outcome class of the row is derived from its score instead of
		// from why it ended (a provider-failed run would read as "delivered").
		providerFailed: o && o.providerFailed === true ? true : undefined,
		// The **kind** travels with it: "the quota ran out" and "the key is bad"
		// are different endings, and only the first one is worth retrying.
		providerFailureKind:
			o && (o.providerFailureKind === "rate_limited" || o.providerFailureKind === "other")
				? o.providerFailureKind
				: undefined,
		actionBudgetSpent: o && o.actionBudgetSpent === true ? true : undefined,
		pausedBy: (o && (o.pausedBy === "agent" || o.pausedBy === "dashboard") ? o.pausedBy : undefined),
		// W2（SPEC §10.102）：只记 true；`worldFrozenMs` 是证据（可为 0 = 正常），
		// 与 `worldFrozen`（结论）分开，事后才能重判阈值而不必重跑。
		worldFrozen: o && o.worldFrozen === true ? true : undefined,
		worldFrozenMs: numOrNull(o && o.worldFrozenMs),
		simulatedDays: num(o && o.simulatedDays),
		horizonDays: o && typeof o.horizonDays === "number" ? o.horizonDays : null,
		reachedHorizon: o && typeof o.reachedHorizon === "boolean" ? o.reachedHorizon : null,
		scenario: o && (o.scenario === "prebuilt" || o.scenario === "freeform") ? o.scenario : null,
		scenarioReason: o && typeof o.scenarioReason === "string" ? o.scenarioReason : null,
		deliveredAtReady: num(o && o.deliveredAtReady),
		income:
			o && o.income !== undefined && o.income !== null && Number.isFinite(Number(o.income))
				? Number(o.income)
				: null,
		netCashFlow: numOrNull(o && o.netCashFlow),
		netCashFlowVerified: o && typeof o.netCashFlowVerified === "boolean" ? o.netCashFlowVerified : null,
		profitPerDay: numOrNull(o && o.profitPerDay),
		operatingProfit: numOrNull(o && o.operatingProfit),
		operatingProfitPerDay: numOrNull(o && o.operatingProfitPerDay),
		operatingProfitPerDecision: numOrNull(o && o.operatingProfitPerDecision),
		deliveredPerDecision: numOrNull(o && o.deliveredPerDecision),
		operatingProfitComplete:
			o && typeof o.operatingProfitComplete === "boolean" ? o.operatingProfitComplete : null,
		vehicles: num(o && o.vehicles),
		stations: num(o && o.stations),
		decisions: num(t && t.decisions),
		toolCalls: num(t && t.toolCalls),
		toolFailures: num(t && t.toolFailures),
		// D151: absent = not measured (legacy rows), NOT zero.
		budgetBlocks: t && typeof t.budgetBlocks === "number" ? t.budgetBlocks : null,
		// D155: the readings' denominator travels with them.
		actionAnswers: t && typeof t.actionAnswers === "number" ? t.actionAnswers : null,
		actionFailures: t && typeof t.actionFailures === "number" ? t.actionFailures : null,
		totalTokens: num(u.totalTokens),
		costTotal: num(u.costTotal),
		gameVersion: meta.gameVersion ?? null,
		...(typeof u.costKnown === "boolean" ? { costKnown: u.costKnown } : {}),
		// G6：未知为 null（"没测到"≠"很小"）
		peakRequestTokens: u.peakRequestTokens === undefined ? null : num(u.peakRequestTokens),
		peakRequestTurn: typeof u.peakRequestTurn === "number" ? u.peakRequestTurn : null,
		memory: {
			lessonsInjected: num(memory && memory.lessonsInjected),
			strategiesInjected: num(memory && memory.strategiesInjected),
			routeFactsInjected: num(memory && memory.routeFactsInjected),
		},
		// Same projection as the session record: the metric row must not be a
		// narrower copy of the manifest (D6b's payloadHash was lost here).
		manifest: projectManifest(meta.manifest),
	};
}

export interface MetricSummary {
	count: number;
	completed: number;
	/** Share of runs with a known outcome that reached construction-done. */
	builtRate: number | null;
	totalTokens: number;
	costTotal: number;
	/** G6: largest single request prompt seen (null when no run measured one). */
	peakRequestTokens: number | null;
}

/** Roll a set of runs up into headline numbers. */
export function summarise(metrics: GameMetric[]): MetricSummary {
	const list = metrics ?? [];
	const completed = list.filter((m) => m.status === "completed").length;
	const known = list.filter((m) => m.constructionDone !== null);
	const built = known.filter((m) => m.constructionDone === true).length;
	return {
		count: list.length,
		completed,
		builtRate: known.length ? built / known.length : null,
		totalTokens: list.reduce((a, m) => a + m.totalTokens, 0),
		costTotal: list.reduce((a, m) => a + m.costTotal, 0),
		// 峰值取各局最大值；全部未测则 null（不是 0）
		peakRequestTokens: list.reduce<number | null>(
			(a, m) => (m.peakRequestTokens === null ? a : a === null ? m.peakRequestTokens : Math.max(a, m.peakRequestTokens)),
			null,
		),
	};
}

/**
 * Group by seed. Same-seed runs are the only fair comparison, because a different
 * map changes the difficulty (SPEC §5.2 #3).
 */
export function groupBySeed(metrics: GameMetric[]): Record<string, GameMetric[]> {
	const out: Record<string, GameMetric[]> = {};
	for (const m of metrics ?? []) {
		const k = String(m.seed);
		(out[k] = out[k] ?? []).push(m);
	}
	return out;
}

export interface ArmStats {
	count: number;
	meanMoney: number | null;
	meanTokens: number | null;
	/**
	 * Tokens per DECISION (C-3, SPEC §10.43): raw meanTokens is confounded by
	 * how much the arm happened to ACT - a run that ordered 4 routes costs more
	 * tokens than one that ordered 0, with or without memory. Normalize before
	 * comparing "memory costs tokens".
	 */
	tokensPerDecision: number | null;
	builtRate: number | null;
	/**
	 * Mean stations built. A GRADED outcome: at a fixed run window many games end
	 * mid-construction (m3h: 10/10 runs ended at road_start/stA_wait, built rate
	 * 1/10 while m3g at the same settings hit 5/6), so the binary constructionDone
	 * is dominated by truncation rather than by what the agent did. Stations count
	 * progress in a way truncation does not erase.
	 */
	meanStations: number | null;
	/**
	 * Mean company income over the runs that REPORTED one (N2-4). Money cannot
	 * answer "did the lines earn": a run that built nothing spends nothing and
	 * therefore looks richer. Income is the flow that memory should move.
	 */
	meanIncome: number | null;
	/** How many runs reported income (so a mean over 1 of 5 is visible). */
	incomeReported: number;
	/** Mean cargo delivered (N2-4b) - the least confounded outcome we have. */
	meanDelivered: number | null;
	deliveredReported: number;
	/**
	 * Median delivered (2026-09-17). Delivered is ZERO-INFLATED and heavy-tailed:
	 * in /tmp/n2ab3 the arms had means 23.2 vs 11.2 but medians 0 vs 15 - opposite
	 * signs, because one run contributed 77 of the treatment's 116 total. When the
	 * mean and the median disagree, the mean is describing the tail, not the arms.
	 */
	medianDelivered: number | null;
	/** Share of runs that delivered nothing (the zero-inflation itself). */
	zeroDeliveredRate: number | null;
	/**
	 * Hurdle rate = share of runs that delivered ANYTHING (2026-09-17).
	 * The data-generating process is a hurdle: P(deliver>0) times a heavy-tailed
	 * positive amount. 33 measured runs: 70% zeros, non-zero mean ~32, range 13-77.
	 * Power simulation on that distribution: Mann-Whitney 0.08 at n=5/arm, 0.50 at
	 * n=40, 0.80 only near n=80-100 (~24h per experiment). The hurdle rate is the
	 * parameter the process actually has; the mean is its noisiest summary.
	 */
	deliveryRate: number | null;
}

export interface ArmComparison {
	withLessons: ArmStats;
	withoutLessons: ArmStats;
	/** Right arm minus left arm, or null when either side is empty. */
	moneyDelta: number | null;
	/**
	 * Right arm minus left arm of MEAN INCOME (N2-4), or null when either side
	 * never reported income. This is the delta that can actually mean something:
	 * money is spending-dominated, income is what the lines earn.
	 */
	incomeDelta: number | null;
	/** Right minus left of mean delivered (cargo + passengers, N2-4b). */
	deliveredDelta: number | null;
	/**
	 * Which figure `delivered*` fields describe: the run-integrated flow metric
	 * ("run") or the raw partial-quarter counter ("raw", legacy rows only).
	 */
	deliveredSource: DeliveredSource;
	/**
	 * Whether the DELIVERED comparison is decidable: both arms at the sample
	 * floor. Deliberately not gated on `builtRate` equality - that guard exists
	 * because "never built" INFLATES money (nothing spent) and confounds income;
	 * for delivered, never building means delivering 0, which is the honest
	 * outcome rather than a bias. Gating delivered on the money guard would veto
	 * the answer with another metric's problem.
	 */
	deliveredConclusive: boolean;
	/** Human-readable caveat when mean and median disagree in sign. */
	deliveredNote?: string;
	/**
	 * Two-sided Fisher exact p for the DELIVERY RATE (hurdle) difference.
	 * Primary statistic for this outcome: it tests the parameter the generative
	 * process has, and it is the one with the most power per run in simulation.
	 * Null below MIN_LESSON_SAMPLE per arm - an underpowered test is not a result.
	 */
	deliveryPValue: number | null;
	/** Two-sided Mann-Whitney (rank) p on raw delivered: robust to the heavy tail. */
	mannWhitneyPValue: number | null;
	/** Percentile bootstrap 95% CI for (mean treatment - mean control), 2000 draws. */
	meanDiffCi: [number, number] | null;
	/**
	 * Treatment runs that received NO memory at all (N2-5). These are assigned to
	 * treatment but the intervention never arrived, so they dilute the arm and
	 * must be named in the verdict instead of quietly averaged in.
	 */
	treatmentWithoutInjection: number;
	/** True only when BOTH arms have MIN_LESSON_SAMPLE runs AND the arms are comparable. */
	conclusive: boolean;
	/**
	 * The same verdict as a **card** (one shape for every verdict, D165–D167):
	 * the id the page localizes, the state and the numbers.
	 *
	 * Why: `note` is a sentence **with numbers inside** ⇒ the page cannot
	 * translate it ⇒ it leaked English into the Chinese interface (D166).
	 * The card carries the **facts** (how many runs are missing, which arm is
	 * short) so the page can say it in its own language.
	 */
	verdictCard: VerdictCard;
	/**
	 * What to do next (null = nothing to do).
	 *
	 * Why it is here and not in the page: "which arm is short" is an
	 * **assignment** and "how many more" is a **floor** ⇒ both are the
	 * server's rules (D104/D166) ⇒ the page only localizes the id.
	 */
	nextStep: NextStep | null;
	/**
	 * True when the two arms finished at different stages, which makes money
	 * uninterpretable. See `compareArms` for the measurement behind this.
	 */
	confounded: boolean;
	/** Human-readable caveat; always set when `conclusive` is false. */
	note: string;
}

/** Mean of a field, or null for an empty list. */
function mean(values: number[]): number | null {
	if (!values.length) return null;
	return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * The denominator of a "per decision" reading: the model's **answers** (the
 * actions), not the decisions it started (D155).
 *
 * A provider failure is not an action (D148): it produced no plan and (on a
 * rate limit) no tokens ⇒ counting it makes a broken run look like it acted a
 * lot. Rows written before the answers were recorded keep the old denominator.
 */
function decisionDenominatorOf(m: GameMetric): number {
	const answers = m.actionAnswers;
	if (typeof answers === "number" && answers > 0) return answers;
	return m.decisions > 0 ? m.decisions : 1;
}

export function armStats(list: GameMetric[], source: DeliveredSource = "raw"): ArmStats {
	const known = list.filter((m) => m.constructionDone !== null);
	const acting = list.filter((m) => m.decisions > 0);
	// Absent readings are excluded, never counted as 0 (a zero income would read
	// as "this company earns nothing", which is a claim the data does not make).
	const incomeValues = list
		.map((m) => m.income)
		.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	const deliveredValues = deliveredSeries(list, source);
	return {
		count: list.length,
		meanMoney: mean(list.map((m) => m.money)),
		meanTokens: mean(list.map((m) => m.totalTokens)),
		tokensPerDecision: acting.length
			? mean(acting.map((m) => m.totalTokens / decisionDenominatorOf(m)))
			: null,
		builtRate: known.length
			? known.filter((m) => m.constructionDone === true).length / known.length
			: null,
		meanStations: mean(list.map((m) => m.stations)),
		meanIncome: incomeValues.length ? mean(incomeValues) : null,
		incomeReported: incomeValues.length,
		meanDelivered: deliveredValues.length ? mean(deliveredValues) : null,
		deliveredReported: deliveredValues.length,
		medianDelivered: deliveredValues.length ? median(deliveredValues) : null,
		zeroDeliveredRate: deliveredValues.length
			? deliveredValues.filter((v) => v === 0).length / deliveredValues.length
			: null,
		deliveryRate: deliveredValues.length
			? deliveredValues.filter((v) => v > 0).length / deliveredValues.length
			: null,
	};
}

/**
 * Compare the two arms of SPEC §5.2 #3: runs with lessons injected versus without.
 *
 * Scripted (`faux`) runs are dropped: they execute a fixed plan, so they say
 * nothing about whether the model did better with memory.
 *
 * Deliberately refuses to call a difference "conclusive" below
 * `MIN_LESSON_SAMPLE` per arm — SPEC §5.3 forbids speculative conclusions, and a
 * 1-vs-1 comparison is noise.
 */
export type CompareBy = "memory" | "freeze";

/**
 * Aggregated disclosure for a metric that must never be silently zero.
 *
 * 事故（2026-09-18，R1）：`channel health` 这行披露**从未出现在任何实验日志里**。
 * 两个原因叠加：(1) 打印它的 `m3-verdict.ts` 不在跑实验的那条路径上
 * （`run-experiment.ts` 有自己的摘要）；(2) 即使跑了也永远显示 "not reported" ——
 * 它把 `ArmSummary` 对象当成账本行去取 `gsErrors`，取到 undefined 就被过滤掉了。
 * 于是"§10.66 会在收益主张前披露通道健康"这句话在实现上是**假的**。
 *
 * 规则：聚合与缺省语义只有一处实现（这里），脚本只负责打印；
 * 且 `reported` 与 `total` 分开报——**缺报不是 0**。
 */
export interface MetricStat {
	/** Number of rows that actually reported this metric. */
	reported: number;
	/** Largest value seen among reporting rows (0 when none reported). */
	max: number;
	/** Sum over reporting rows (0 when none reported). */
	total: number;
}

/** Aggregate one numeric metric across rows; `null` means "nobody reported it". */
/**
 * G7（SPEC §10.85）：判据在**这个配置**下会不会动。
 *
 * 真机事实：horizon=30 的 19 局 `deliveredRun` **全部为 0**；horizon=300 的 6 局
 * 全部非 0（90–589）。判据由 `COMPANY_ECONOMY.deliveredCargo` 积分而来，而那是
 * **按季度重置**的计数器（`QUARTER_DAYS = 90`，SPEC §10.65），所以短于一周期的窗口
 * 只能观测到"没有变化"——那不是"效果为零"，是**判据恒为常数、什么都测不出来**。
 *
 * 一个恒为常数的判据，任何比较都是谎言（AGENTS §2 铁律 5 的同类）：守卫要在跑之前拦住。
 */
export const MIN_COMPARABLE_HORIZON_DAYS = 180; // 2 × QUARTER_DAYS

/** Is this horizon long enough for the delivery criterion to be able to move? */
export function horizonIsComparable(horizonDays: number | null | undefined): boolean {
	return typeof horizonDays === "number" && horizonDays >= MIN_COMPARABLE_HORIZON_DAYS;
}

/**
 * Is the outcome actually able to discriminate in this set of runs?
 *
 * `degenerate` means: every run delivered nothing (or nothing was measured at all).
 * That is *not* the same as "the treatment had no effect", and reporting it as an
 * effect size would be a silent lie - so the verdicts must say it out loud.
 */
export function deliveredOutcome(rows: Array<{ deliveredRun: number | null }>): {
	measured: number;
	nonZero: number;
	degenerate: boolean;
} {
	const list = rows ?? [];
	const measured = list.filter((r) => r.deliveredRun !== null && r.deliveredRun !== undefined).length;
	const nonZero = list.filter((r) => typeof r.deliveredRun === "number" && r.deliveredRun !== 0).length;
	return { measured, nonZero, degenerate: nonZero === 0 };
}

export function metricStat(values: Array<number | null | undefined>): MetricStat | null {
	const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	if (nums.length === 0) return null;
	return { reported: nums.length, max: Math.max(...nums), total: nums.reduce((a, b) => a + b, 0) };
}

/** Human-readable form used by every verdict printer (`not reported` ≠ 0). */
export function formatMetricStat(stat: MetricStat | null): string {
	return stat ? `n=${stat.reported} max=${stat.max} total=${stat.total}` : "not reported";
}

/** Channel health + tool ceiling for one arm: both can invalidate a comparison. */
export function degradationStats(rows: GameMetric[]): {
	gsErrors: MetricStat | null;
	toolBudgetBlocks: MetricStat | null;
	/**
	 * G6: largest single request prompt, `max` = the biggest across runs.
	 *
	 * 这是"离上下文窗口还有多远"的唯一事实来源（累计 token 回答不了）。
	 * 旧记录没有这个字段 → 算未测量（`not reported`），**不是 0**。
	 */
	peakRequestTokens: MetricStat | null;
} {
	return {
		gsErrors: metricStat(rows.map((m) => m.gsErrors)),
		toolBudgetBlocks: metricStat(rows.map((m) => m.toolBudgetBlocks)),
		peakRequestTokens: metricStat(rows.map((m) => m.peakRequestTokens)),
	};
}

/**
 * 可比较的局集合：剔除**被暂停结束**的局（SPEC §10.101）。
 *
 * 为什么必须在**比较入口**统一剔除，而不是在每个统计里各写一次：这类局（agent 自己
 * `set_pause` 后世界冻结、循环停摆）会以 `aborted`/`running` 混进平均值，把
 * "被停掉的局"读成"没学会的局"（MEMORY D56）。留在这里 = 每个消费者拿到同一集合。
 * 原始 `metrics` 仍可从 ledger 读到（`readMetrics`），便于审计。
 */
/**
 * 一局**不能说明训练效果**的具名原因（P0-3 面板口径）；null = 可比。
 *
 * 与 `comparableMetrics` 的分工是**两个问题**，不是一处重复：
 * - `comparableMetrics` 问「这局能不能进 A/B 统计」（窄口径，动它会改历史判定）；
 * - 本函数问「这局的成绩能不能说明训练效果」（宽排除、逐条具名）——
 *   例如 horizon 未达的局可以进某些统计，但它证明不了任何趋势。
 * 面板把排除**按原因分别计数**（D56：不许把不同原因压成一个数字）。
 */
/**
 * The named exclusions — a **closed set of ids** (2026-12-05, D-class audit).
 *
 * Why an id and not a sentence: the page shows this word to a reader, and the
 * Chinese interface must not leak the server's English (D104). A sentence with
 * numbers in it cannot be translated by whole-string matching (the D104 trap),
 * so the **id** is the join key and the English sentence is only the fallback.
 *
 * The two provider failures stay apart (2026-12-03): the quota ran out (it
 * recovers ⇒ the cell is worth retrying) vs the provider refused for another
 * reason (a bad key or a broken request shape ⇒ retrying is pointless).
 */
export const METRIC_EXCLUSION_IDS = [
	"not_measured",
	"stopped_paused",
	"world_frozen",
	"demo_faux",
	"interrupted",
	"provider_quota_exhausted",
	"provider_failed",
	"token_cap",
	"cost_cap",
	"horizon_not_reached",
	"measurement_window_never_opened",
	"cadence_not_honoured",
] as const;

export type MetricExclusionId = (typeof METRIC_EXCLUSION_IDS)[number];

/** The server's own wording per id — the fallback the page shows in English. */
const METRIC_EXCLUSION_TEXT: Record<MetricExclusionId, string> = {
	not_measured: "outcome not measured",
	stopped_paused: "stopped (paused)",
	world_frozen: "world frozen",
	demo_faux: "demo (not a real LLM)",
	interrupted: "interrupted",
	provider_quota_exhausted: "provider quota exhausted",
	provider_failed: "provider failed",
	token_cap: "token cap reached",
	cost_cap: "cost cap reached",
	horizon_not_reached: "horizon not reached",
	measurement_window_never_opened: "measurement window never opened",
	cadence_not_honoured: "cadence not honoured",
};

/** A named exclusion: the stable id plus the server's wording. */
export interface MetricExclusion {
	/** The stable id (the front end localizes by id). */
	id: MetricExclusionId;
	/** The server's own wording (the canonical sentence; the fallback). */
	text: string;
}

function exclusion(id: MetricExclusionId): MetricExclusion {
	return { id, text: METRIC_EXCLUSION_TEXT[id] };
}

export function metricExclusion(m: GameMetric | null | undefined): MetricExclusion | null {
	if (!m) return exclusion("not_measured");
	// 优先级：先判「被人停/世界冻住」（结果根本没跑完），再判「这是演示/被打断」，
	// 最后才是「没到窗口/没计量」。一个局只报**第一个**命中原因，可复现。
	//
	// **前提是「结果没跑完」**（2026-12-08 真机，N1 的 seed 55 对）：节拍制度要求
	// 「模型思考时冻结世界」⇒ 最后一轮决策结束时世界**本来就**是冻结的 ⇒
	// 收尾时 `blockedByPause` 为真**不代表这一局被人停掉了**。跑完了视界的局
	// 收尾时是不是暂停的，**不影响它可比** ⇒ 排除的前提不成立 ⇒ 不排除。
	// （那一局被作废 = 白花 0.8M token 的配额 = 少一对样本。）
	if (m.blockedByPause === true && m.reachedHorizon !== true) return exclusion("stopped_paused");
	if (m.worldFrozen === true && m.reachedHorizon !== true) return exclusion("world_frozen");
	if (m.llmKind === "faux") return exclusion("demo_faux");
	if (m.status === "interrupted") return exclusion("interrupted");
	// **provider 故障结束的局不可比**（D148）：动作被外部截断 ⇒ 这一局说的不是
	// 模型的事 ⇒ 具名（不许与“没到视界”压成同一个原因：D56）。
	if (m.providerFailed === true) {
		// The **kind** decides the name: "the quota ran out" is a cell worth
		// retrying, "the provider failed" is not (D148 + 2026-12-03).
		return exclusion(m.providerFailureKind === "rate_limited" ? "provider_quota_exhausted" : "provider_failed");
	}
	if (m.reachedHorizon === false) {
		// Name the actual stop reason: "horizon not reached" is true but useless
		// when a declared cap ended the run. Same predicate as the loop (D74).
		const outcome = classifyOutcome(m);
		if (outcome === "token_cap") return exclusion("token_cap");
		if (outcome === "cost_cap") return exclusion("cost_cap");
		return exclusion("horizon_not_reached");
	}
	// **测量窗口没打开的局不可比**（2026-11-16，E2 矩阵）：prebuilt 等不到"可运营
	// 线路"就超时 ⇒ 窗口从未打开 ⇒ harness 自己的日志写着 "this run is NOT a valid
	// measurement"。不排除它，矩阵就会拿「管理一条现成线路」与「从零自己建线」这两个
	// **不同的问题**放在一张表里比（E2：6 格里 2 格如此）。
	if (m.scenario === "prebuilt" && m.scenarioReason === "timeout") {
		return exclusion("measurement_window_never_opened");
	}
	// **节拍没生效的局不可比**（D152）：manifest 说这一局用 30 游戏日的决策节拍，
	// 但冻结（模型思考时世界不动）没有对**每一次**决策生效 ⇒ 世界在模型思考时
	// 照跑 ⇒ 实际窗口不是 manifest 说的那个 ⇒ 两臂的窗口又不一样了。
	// 不排除它，比较就会在"窗口不同"的两局之间做（2026-12-01：711 天 vs 400 天）。
	//
	// 两种失效都算“节拍没兑现”：① 确认冻结的次数少于决策数（有决策没冻住）；
	// ② **看门狗触发**（冻结被提前解除 ⇒ 世界在模型思考时又动了 ⇒ 下一次决策
	// 的日期会提前 ⇒ 两臂的日期就对不齐了）。
	const cadenceDays = m.manifest?.cadenceDays ?? 0;
	if (typeof cadenceDays === "number" && cadenceDays > 0) {
		const confirmed = m.freeze?.confirmed ?? 0;
		const watchdogTrips = m.freeze?.watchdogTrips ?? 0;
		if (confirmed < (m.decisions ?? 0) || watchdogTrips > 0) return exclusion("cadence_not_honoured");
	}
	if (m.deliveredRun === null || m.deliveredRun === undefined) return exclusion("not_measured");
	return null;
}

export function comparableMetrics(metrics: GameMetric[]): GameMetric[] {
	return (Array.isArray(metrics) ? metrics : []).filter((m) => m && m.blockedByPause !== true);
}

export function compareArms(rawMetrics: GameMetric[], by: CompareBy = "memory"): ArmComparison {
	// 被暂停结束的局不是"没学会"，一律不参与 A/B（SPEC §10.101）。
	const metrics = comparableMetrics(rawMetrics);
	// Two exclusions, for two different reasons.
	//
	// 1. `faux` (scripted) runs execute a fixed plan, so they say nothing about
	//    whether the model did better with memory.
	//
	// 2. `interrupted` runs (2026-09-12) were killed before they finished. Their
	//    outcome measures the operator pressing Ctrl-C, not the agent's skill, so
	//    comparing them with completed runs compares incomparable things
	//    (MEMORY.md A2). This is not hypothetical: the first five real runs in the
	//    ledger were all `interrupted` with money/vehicles/stations at 0 - left
	//    over from the era when the game was silently frozen. Counting them as
	//    "without-lessons" votes would drag that arm's mean to zero and manufacture
	//    a "memory makes you better" result out of a bug.
	const all = metrics ?? [];
	const scripted = all.filter((m) => m.llmKind === "faux").length;
	const interrupted = all.filter((m) => m.llmKind !== "faux" && m.status === "interrupted").length;
	// W2（SPEC §10.102）：世界冻住的局，**没有人**停它，是世界自己不动了。
	// 它的 outcome 测的是环境而不是 agent（历史上 2026-09-12 的 pause_on_join
	// 就是这样静默地让一批局停在 0），所以与 interrupted 同级排除并披露计数。
	// 注意：`blockedByPause`（被人停的）已在 `comparableMetrics` 里先剔除，
	// 两者是**不同**的原因，不允许合并成一个数字。
	const frozen = all.filter((m) => m.worldFrozen === true);
	const real = all.filter(
		(m) => m.llmKind !== "faux" && m.status !== "interrupted" && m.worldFrozen !== true,
	);
	// G1 (SPEC §10.68): a run that hit the wall-clock cap before its simulated
	// horizon measured a SHORTER world, so it is not the same unit of observation.
	// Excluded with disclosure; rows written before the field existed (null) stay
	// in, and their unknown opportunity length is disclosed separately.
	const horizonShort = real.filter((m) => m.reachedHorizon === false);
	// A short run can be short for **different reasons**, and the disclosure has
	// to name the real one: a run the **provider** cut off was not stopped by
	// the wall clock, and an operator who reads "wall-clock cap" goes looking at
	// the machine instead of the quota (D160).
	const horizonShortByProvider = horizonShort.filter((m) => m.providerFailed === true);
	const horizonShortByWallClock = horizonShort.filter((m) => m.providerFailed !== true);
	// G4: a prebuilt run whose scenario never became ready measured nothing about
	// management decisions, so it must not be averaged into either arm.
	const scenarioNotReady = real.filter(
		(m) => m.scenario === "prebuilt" && m.scenarioReason !== null && m.scenarioReason !== "ready",
	);
	const horizonUnknown = real.filter((m) => m.reachedHorizon === null);
	const measured = real.filter(
		(m) =>
			m.reachedHorizon !== false &&
			!(m.scenario === "prebuilt" && m.scenarioReason !== null && m.scenarioReason !== "ready"),
	);
	// Treatment arm = ANY injected memory: lessons OR route facts (C-1). The
	// m3e run exposed the gap: runs that received facts-but-no-lessons were
	// being scored as controls, splitting the arms by an accounting bug.
	// Arm assignment: the ASSIGNED arm wins whenever it was recorded. Falling
	// back to injection counts is only for legacy rows written before 2026-09-17.
	//
	// Why this had to change: on a fresh data dir the first treatment run has
	// nothing to inject (no lessons or facts exist yet), so counting by injection
	// silently moved it into the control arm - /tmp/n2ab reported "5 vs 5" while
	// actually comparing 4 with-lessons against 6 without.
	const hasArm = (m: (typeof real)[number]) => m.arm === "treatment" || m.arm === "control";
	const injectedSomething = (m: (typeof real)[number]) =>
		m.memory.lessonsInjected > 0 || (m.memory.routeFactsInjected ?? 0) > 0;
	// When the independent variable is the FREEZE, the two arms are divided by
	// whether the pause was actually acknowledged - not by `arm`, which describes
	// the memory variable. A run that asked to freeze but never got a single
	// acknowledgement received no intervention, so it counts as control.
	const frozeConfirmed = (m: (typeof real)[number]) => (m.freeze?.confirmed ?? 0) > 0;
	const withLessons =
		by === "freeze"
			? measured.filter(frozeConfirmed)
			: measured.filter((m) => (hasArm(m) ? m.arm === "treatment" : injectedSomething(m)));
	// Control arm = received NOTHING (neither lessons nor facts). Using only
	// lessonsInjected here put facts-only runs in BOTH arms (m3e).
	const withoutLessons =
		by === "freeze"
			? real.filter((m) => !frozeConfirmed(m))
			: real.filter((m) => (hasArm(m) ? m.arm === "control" : !injectedSomething(m)));
	// Same source for both arms, decided by whether the corrected figure exists
	// on BOTH sides. Old rows predate `deliveredRun`; a comparison that silently
	// used "run" for one arm and "raw" for the other would be exactly the kind of
	// invisible mixing this file exists to prevent.
	const flowAvailable = (list: GameMetric[]) =>
		list.filter((m) => typeof m.deliveredRun === "number" && Number.isFinite(m.deliveredRun)).length >=
		MIN_LESSON_SAMPLE;
	const deliveredSource: DeliveredSource =
		flowAvailable(withLessons) && flowAvailable(withoutLessons) ? "run" : "raw";
	const a = armStats(withLessons, deliveredSource);
	const b = armStats(withoutLessons, deliveredSource);

	const enough = a.count >= MIN_LESSON_SAMPLE && b.count >= MIN_LESSON_SAMPLE;
	const moneyDelta =
		a.meanMoney === null || b.meanMoney === null ? null : a.meanMoney - b.meanMoney;
	const incomeDelta =
		a.meanIncome === null || b.meanIncome === null ? null : a.meanIncome - b.meanIncome;
	const deliveredDelta =
		a.meanDelivered === null || b.meanDelivered === null
			? null
			: a.meanDelivered - b.meanDelivered;

	// Money is only comparable if both arms got equally far. A run that never
	// finished construction has spent nothing on vehicles or route, so its money
	// is HIGHER precisely BECAUSE it failed. "More money" means "built less".
	//
	// Measured 2026-09-12 (SPEC §10.34): across six runs, the single run that
	// finished construction had the LOWEST money, and this function reported a
	// confident +6342 for the arm that built NOTHING (builtRate 0.00 vs 0.33).
	// The number was real and its sign meant the opposite of what it looked like.
	// This is MEMORY.md A2 (never compare incomparable things) one level down: the
	// existing exclusions catch runs that never finished, not arms that differ.
	const buildGap =
		a.builtRate === null || b.builtRate === null ? 0 : Math.abs(a.builtRate - b.builtRate);
	// The rule tightened after MIN_LESSON_SAMPLE rose 3 -> 5 (2026-09-15): at a
	// fixed 1/3 gap threshold, ONE differing run stopped being visible once the
	// sample grew (0/5 vs 1/5 = 0.2 < 1/3) even though money was still decided by
	// that single run. Money is only comparable when the arms reached the SAME
	// construction rate; a small gap is as uninterpretable as a large one.
	const ratesEqual =
		a.builtRate !== null && b.builtRate !== null && Math.abs(a.builtRate - b.builtRate) < 1e-9;
	const confounded = (buildGap > 0 && !ratesEqual) || buildGap >= BUILD_RATE_GAP;

	let note = "";
	if (!enough) {
		const missing = [
			a.count < MIN_LESSON_SAMPLE ? `${MIN_LESSON_SAMPLE - a.count} more with-lessons run(s)` : "",
			b.count < MIN_LESSON_SAMPLE
				? `${MIN_LESSON_SAMPLE - b.count} more without-lessons run(s)`
				: "",
		].filter(Boolean);
		// Not a verdict, just what is missing.
		note = `Not enough runs to compare: need ${missing.join(" and ")}.`;
		if (!real.length) {
			note = "No real (non-scripted) runs recorded yet.";
			if (interrupted > 0) {
				// Say WHY nothing is comparable, rather than implying no game was
				// ever played. Silently dropping rows is how a ledger stops being
				// trustworthy.
				note = `No comparable runs: ${interrupted} real run(s) were interrupted before ` +
					`finishing and are excluded (their outcome is the operator stopping them, ` +
					`not the agent's result).`;
			}
		}
	}

	// Always disclose what was excluded - silent filtering is how a comparison
	// starts lying. This applies whether or not there is enough data to compare:
	// "need 3 more runs" is misleading if two runs were quietly dropped.
	const parts: string[] = [];
	if (interrupted > 0) parts.push(`${interrupted} interrupted`);
	if (scripted > 0) parts.push(`${scripted} scripted`);
	// G1: shorter-than-horizon runs are excluded, and rows with no recorded
	// horizon are disclosed as "unknown opportunity" rather than assumed equal.
	if (scenarioNotReady.length > 0)
		parts.push(`${scenarioNotReady.length} whose prebuilt scenario never became ready`);
	if (horizonShortByWallClock.length > 0)
		parts.push(`${horizonShortByWallClock.length} that hit the wall-clock cap before the horizon`);
	if (horizonShortByProvider.length > 0)
		parts.push(`${horizonShortByProvider.length} cut short by a provider failure (not the wall clock)`);
	if (horizonUnknown.length > 0)
		parts.push(`${horizonUnknown.length} with no recorded simulated horizon (unknown opportunity)`);
	if (frozen.length > 0)
		parts.push(`${frozen.length} that ended with the world frozen (not stopped by anyone - SPEC §10.102)`);

	const compared =
		`Compared ${a.count} with-lessons vs ${b.count} without-lessons run(s)`;

	// The exclusion clause is ALWAYS present when something was dropped, whatever
	// else the note says. An earlier version let a "need 3 more runs" note replace
	// it, which re-hid the very thing the disclosure exists to reveal.
	const excluded = parts.length ? ` Excluded ${parts.join(" and ")}.` : "";
	// Token attribution guard (C-3, SPEC §10.43): raw meanTokens差 can be pure
	// action-count confounding. When per-decision costs match, say so, so a
	// "memory doubled tokens" claim cannot rest on the arms acting differently.
	let tokenNote = "";
	if (
		a.tokensPerDecision !== null && b.tokensPerDecision !== null &&
		a.meanTokens !== null && b.meanTokens !== null
	) {
		const perDecisionGap = Math.abs(a.tokensPerDecision - b.tokensPerDecision) /
			Math.max(a.tokensPerDecision, b.tokensPerDecision);
		const meanGap = Math.abs(a.meanTokens - b.meanTokens) / Math.max(a.meanTokens, b.meanTokens);
		if (meanGap > 0.25 && perDecisionGap <= 0.15) {
			tokenNote =
				` Token means differ (${Math.round(a.meanTokens)} vs ${Math.round(b.meanTokens)}) ` +
				`but per-decision cost is the same (${Math.round(a.tokensPerDecision)} vs ` +
				`${Math.round(b.tokensPerDecision)}) - the gap is how much each arm ACTED, ` +
				`not a memory cost.`;
		}
	}
	const body = note ? `${note}${excluded}` : `${compared}.${excluded}${tokenNote}`;

	// A confounded comparison leads with the warning, but still discloses
	// exclusions: "+6342" must never be readable without the sentence that says
	// its sign means the opposite.
	const confoundNote =
		`${compared}, but they are NOT comparable: the arms finished construction ` +
		`at different rates (${fmtRate(a.builtRate)} vs ${fmtRate(b.builtRate)}). ` +
		`A run that never built spends nothing, so its money is higher BECAUSE it ` +
		`failed - the money delta above is not a benefit.`;

	return {
		withLessons: a,
		withoutLessons: b,
		moneyDelta,
		incomeDelta,
		deliveredDelta,
		deliveredSource,
		deliveryPValue: enough
			? fisherExactTwoSided(
					deliveredSeries(withLessons, deliveredSource),
					deliveredSeries(withoutLessons, deliveredSource),
				)
			: null,
		mannWhitneyPValue: enough
			? mannWhitneyTwoSided(
					deliveredSeries(withLessons, deliveredSource),
					deliveredSeries(withoutLessons, deliveredSource),
				)
			: null,
		meanDiffCi: enough
			? bootstrapMeanDiffCi(
					deliveredSeries(withLessons, deliveredSource),
					deliveredSeries(withoutLessons, deliveredSource),
				)
			: null,
		deliveredConclusive:
			a.count >= MIN_LESSON_SAMPLE &&
			b.count >= MIN_LESSON_SAMPLE &&
			a.meanDelivered !== null &&
			b.meanDelivered !== null,
		...(() => {
			const ma = a.meanDelivered;
			const mb = b.meanDelivered;
			const da = a.medianDelivered;
			const db = b.medianDelivered;
			if (ma === null || mb === null || da === null || db === null) return {};
			const meanSign = Math.sign(ma - mb);
			const medianSign = Math.sign(da - db);
			// 饱和提示（2026-09-18 校准发现）：900s 窗口下双臂 deliveryRate 都是 100%，
			// 障碍率失去方差 → Fisher 必然 p=1。此时"没有差异"说的是这个统计量，
			// 不是这个世界；比较必须转向量级（均值/中位/秩）。
			if (a.deliveryRate === 1 && b.deliveryRate === 1) {
				return {
					deliveredNote:
						"hurdle rate is saturated (100% in both arms): the delivery-rate test cannot " +
						"discriminate here - compare magnitudes (mean/median/rank) instead.",
				};
			}
			if (meanSign !== 0 && medianSign !== 0 && meanSign !== medianSign) {
				return {
					deliveredNote:
						`mean and median DISAGREE in sign (mean ${ma.toFixed(1)} vs ${mb.toFixed(1)}, ` +
						`median ${da} vs ${db}): delivered is zero-inflated and heavy-tailed, so a few ` +
						`runs carry the mean. Do not read the mean alone as a result.`,
				};
			}
			return {};
		})(),
		treatmentWithoutInjection:
			by === "freeze"
				? withLessons.filter((m) => (m.freeze?.confirmed ?? 0) === 0).length
				: withLessons.filter((m) => !injectedSomething(m)).length,
		confounded,
		conclusive: enough && !confounded,
		verdictCard: armsVerdictCard({
			conclusive: enough && !confounded,
			confounded,
			withCount: a.count,
			withoutCount: b.count,
			requiredPerArm: MIN_LESSON_SAMPLE,
			delta: moneyDelta,
			measure: { id: "money", label: "Money", unit: "mean money" },
		}),
		nextStep: nextStepForArms({
			conclusive: enough && !confounded,
			confounded,
			withCount: a.count,
			withoutCount: b.count,
			requiredPerArm: MIN_LESSON_SAMPLE,
		}),
		note: confounded ? `${confoundNote}${excluded}` : body,
	};
}

/**
 * A gap at or above this is always treated as confounded (kept as the dramatic
 * case: arms that clearly finished at different stages). The stricter
 * equal-rates rule above catches the smaller gaps that a larger sample makes
 * invisible to a fixed threshold.
 */
const BUILD_RATE_GAP = 1 / 3;

/** Render a built rate for a human, including the unknown case. */
function fmtRate(r: number | null): string {
	return r === null ? "unknown" : `${Math.round(r * 100)}%`;
}

/* ============================================================
 * P2-3 统计预登记（跑前拒绝不够 n 的比较，G7 同型先例）
 * ============================================================
 *
 * 效应量与所需样本量**先于数据**写死：免得看完结果再挑一个"刚好显著"的口径。
 * 公式（正态近似、双臂各 n 局、80% 功效、α=0.05 的常用近似）：
 *     n ≈ 16 · (CV / 效应量)²
 * 其中 CV = 观测变异系数（标准差/均值），效应量 = 相对提升（0.2 = +20%）。
 *
 * 预登记条目（P2 系列实验不得事后修改）：
 *   - 默认声明效应量 = +20%（0.2）；
 *   - CV=1 时 +20% 需要 400 局/臂 —— **声明 +20% 而只跑十几局 = 拒绝**，
 *     不是给出一个安慰剂 p 值。
 */

/** 检出 `effectSize`（相对提升）所需**每臂**局数：n ≈ 16·(CV/effect)²。 */
export function requiredSampleSize(cv: number, effectSize: number): number {
	if (!(cv > 0) || !(effectSize > 0)) return Number.POSITIVE_INFINITY;
	return Math.ceil(16 * Math.pow(cv / effectSize, 2));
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

export interface ExperienceOutcome {
	experienceId: string;
	runs: number;
	outcomes: number[];
	mean: number | null;
	median: number | null;
}

/**
 * M4b 观测性：哪条经验被用过、用过它的局的成绩分布。
 *
 * 边界（预登记）：只陈述共现，**不做因果主张**；同一局用过多条经验时，
 * 该局的成绩**重复计入**每条经验的分布（这是"用过之后的分布"的字面语义）。
 */
export function experienceOutcomes(
	runs: { runId: string; recalledIds: string[]; outcome: number | null }[],
): ExperienceOutcome[] {
	const byId = new Map<string, (number | null)[]>();
	for (const r of runs) {
		for (const id of new Set(r.recalledIds)) {
			if (!byId.has(id)) byId.set(id, []);
			byId.get(id)!.push(r.outcome);
		}
	}
	const out: ExperienceOutcome[] = [];
	for (const [experienceId, list] of byId) {
		const measured = list.filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
		const mean = measured.length ? measured.reduce((a, b) => a + b, 0) / measured.length : null;
		const median = measured.length
			? measured.length % 2
				? measured[(measured.length - 1) / 2]!
				: (measured[measured.length / 2 - 1]! + measured[measured.length / 2]!) / 2
			: null;
		out.push({ experienceId, runs: list.length, outcomes: measured, mean, median });
	}
	return out.sort((a, b) => b.runs - a.runs || a.experienceId.localeCompare(b.experienceId));
}
