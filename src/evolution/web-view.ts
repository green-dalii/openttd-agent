/**
 * Evolution web view — the single source for what the dashboard is shown.
 *
 * 职责: 把一个 dataDir 的进化层组装成**已注解**的只读视图（供 `/api/evolution`），
 *   并在服务端完成所有**规则判定**。
 * 事实来源: SPEC §5.2 #3（对照实验）、§5.3（入库门槛 / 人工确认）、§6.1 #4。
 * 禁止: 在此做 HTTP 处理（见 src/web/server.ts）。
 *
 * 为什么规则必须在服务端:浏览器**不能**重新实现 promotion 门槛或"样本是否足够"的判定,
 * 否则同一规则会存在两份实现并悄悄漂移——本仓库已经因为 `toWireSnapshot` 有两份
 * 而让主模式的现金曲线空了整整一个版本（MEMORY.md C1）。
 * 页面只负责显示服务端给出的结论。
 */

import { classifyOutcome, describeOutcome } from "./outcome.js";
import { normalizeRun } from "./normalized.js";
import { type CompareBy, compareArms, metricExclusion } from "./metrics.js";
import { buildCompareView } from "./compare-view.js";
import { historyGroups, type GroupBy } from "./history-groups.js";
import { evaluatePromotion, type StrategyCard } from "./strategies.js";
import {
	pairedArmAxes,
	pairedArmComparison,
	type PairedArmAxisReport,
	type PairedArmReport,
} from "./paired-arms.js";
import { readLessons, readMetrics, readMetricsWithCollisions, readStrategies, setStrategyEnabled } from "./store.js";
import { ledgerDirs } from "./pair-layout.js";
import { dedupeRouteFacts, loadRouteFacts, type RouteFact } from "./route-facts.js";
import { summarizeRouteFeatures, type RouteFeatureGroup } from "./route-features.js";
import { describeLessonKind, lessonKindId } from "./lesson-kind.js";
import type { ArmComparison } from "./metrics.js";
import type { GameMetric } from "../types.js";

/** A strategy card plus the server's verdict on whether it may ever be injected. */
export interface AnnotatedStrategy extends StrategyCard {
	promotion: { promoted: boolean; value: number; runs: number; reason: string };
}

/**
 * 一局的归一化读数（给页面画趋势用）。
 *
 * 为什么服务端算：归一化的口径只有一处定义（`normalizeRun`）⇒ 页面重算就是
 * 第二份口径，必然漂移（MEMORY D132 的同一类问题）。
 */
export interface NormalizedSeriesPoint {
	id: string;
	/**
	 * The map (the seed) this point is from - the chart's x axis names the run
	 * by it (the id's tail says nothing to a reader).
	 */
	seed: number | null;
	/** 这一局建了几条线（分母本身）。 */
	lines: number | null;
	/** 这一局有几辆车（另一个分母）。 */
	vehicles: number | null;
	deliveredPerLine: number | null;
	operatingProfitPerLine: number | null;
	deliveredPerVehicle: number | null;
	operatingProfitPerVehicle: number | null;
	/** 每一次决策的交付量（质量口径，D137）。 */
	deliveredPerDecision: number | null;
	/** 每一次决策的运营利润（质量口径）。 */
	operatingProfitPerDecision: number | null;
	/** 这一局被问了多少次（分母本身）。 */
	decisions: number | null;
}

export interface EvolutionView {
	metrics: GameMetric[];
	lessons: unknown[];
	strategies: AnnotatedStrategy[];
	/**
	 * 逐局的归一化读数（最旧 → 最新）。
	 *
	 * null = **不可比**（没建线 ⇒ 分母为 0；老局没记读数 ⇒ 分母没测到），
	 * 不是 0 ⇒ 页面画成断点，而不是"这一局什么都没运"。
	 */
	normalizedSeries: NormalizedSeriesPoint[];
	/** Arm comparison for the M3 acceptance ("with vs without lessons"). */
	/** 对照结果（`compareArms` 的返回）——判据的单一事实源，不再留 unknown。 */
	arms: ArmComparison;
	/**
	 * The **paired** (same seed) comparison of the two memory arms.
	 *
	 * 为什么与 `arms` 并存：`arms` 比的是两臂的**均值**（不配对）⇒ 地图难度的
	 * 方差没被消掉；配对分析把同一张地图的两局配成一对 ⇒ 区间窄得多，而且
	 * 「干预没到达」的那一对会被**具名作废**而不是当成差值 0（D136）。
	 *
	 * 判据在服务端算（页面只显示），因为「够不够样本」「CI 含不含 0」是规则。
	 */
	paired: PairedArmReport;
	/** The same comparison on the per-decision reading (the quality axis). */
	pairedPerDecision: PairedArmReport;
	/**
	 * The paired comparison on **every registered reading** - one verdict per
	 * axis, each with its own interval, paired CV and required n.
	 *
	 * Why (2026-12-15): the memory question is priced by its **axis**. On the
	 * same six pairs the main reading (`operatingProfitPerDay`) has a paired
	 * CV of 85% ⇒ 290 pairs, while `deliveredRun` has 28% ⇒ 31 pairs. A reader
	 * who only ever sees the first axis cannot know that the question is
	 * affordable on another one - so the server computes every axis and marks
	 * which one the question was **pre-registered** on.
	 */
	pairedByAxis: PairedArmAxisReport[];
	/**
	 * Route feature groups over the union of the ledger dirs' route facts
	 * (Issue #107 P2): server aggregates by world-independent key
	 * (kind+cargo), deduped by the ledger's own fact key so a dose fact
	 * restored into many arms counts once. Page only displays.
	 */
	routeFeatures: RouteFeatureGroup[];
}

/**
 * The view for a comparison whose runs live in **several** data dirs (one per
 * pair, so the memory dose never crosses pairs).
 *
 * Why: the experiment runner gives each pair its own dir (D137) ⇒ the metrics
 * of one experiment are spread over those dirs ⇒ reading only the root would
 * report zero runs.
 *
 * The lessons/strategies of every dir are concatenated: each pair has its own
 * library (that is the point) ⇒ the union is what the experiment produced.
 */
export function evolutionViewForDirs(dirs: string[], by: CompareBy = "memory"): EvolutionView {
	const metrics: GameMetric[] = [];
	const lessons: unknown[] = [];
	const strategies: AnnotatedStrategy[] = [];
	const routeFacts: RouteFact[] = [];
	for (const dir of dirs) {
		try {
			metrics.push(...readMetrics(dir));
		} catch {
			// A pair with no ledger yet contributes nothing (not an error).
		}
		try {
			lessons.push(...readLessons(dir));
		} catch {
			// same
		}
		try {
			strategies.push(
				...readStrategies(dir).map((c) => ({ ...c, promotion: evaluatePromotion(c) })),
			);
		} catch {
			// same
		}
		try {
			routeFacts.push(...loadRouteFacts(dir));
		} catch {
			// same
		}
	}
	return buildEvolutionView(metrics, lessons, strategies, by, dedupeRouteFacts(routeFacts));
}

/** Read + annotate everything the Evolution page shows. Never throws. */
export function evolutionView(dataDir: string, by: CompareBy = "memory"): EvolutionView {
	let metrics: GameMetric[] = [];
	try {
		metrics = readMetrics(dataDir);
	} catch {
		metrics = [];
	}

	let lessons: unknown[] = [];
	try {
		lessons = readLessons(dataDir);
	} catch {
		lessons = [];
	}

	let strategies: AnnotatedStrategy[] = [];
	try {
		strategies = readStrategies(dataDir).map((c) => ({ ...c, promotion: evaluatePromotion(c) }));
	} catch {
		strategies = [];
	}

	let routeFacts: RouteFact[] = [];
	try {
		routeFacts = loadRouteFacts(dataDir);
	} catch {
		routeFacts = [];
	}

	return buildEvolutionView(metrics, lessons, strategies, by, routeFacts);
}

/**
 * The one construction of the view (metrics + lessons + strategies → the
 * annotated view).
 *
 * Why a separate function: the single-dir path and the multi-dir path (one dir
 * per pair) must produce **the same** view ⇒ one construction, not two.
 */
function buildEvolutionView(
	metrics: GameMetric[],
	lessons: unknown[],
	strategies: AnnotatedStrategy[],
	by: CompareBy,
	routeFacts: RouteFact[] = [],
): EvolutionView {
	// P2-4：每条 lesson 带上**它讲的是动作还是结果**（服务端分类，页面不判断）。
	// 没有这条，页面只能把所有 lesson 排成一张字墙 ⇒ 读者找不到「上一局做了什么」。
	const withKind = lessons.map((l) => {
		const raw = l as { outcome?: { metric?: string } };
		const kind = describeLessonKind(lessonKindId(raw?.outcome));
		return { ...(raw as object), kind: kind.id, kindLabel: kind.label, kindHint: kind.hint };
	});
	// D3b/S8: derive the outcome class for every row. Derived, never stored -
	// so it can never disagree with the facts it are computed from.
	//
	// The row also carries the **server's wording** for that class (2026-12-05,
	// D 类审计): the class is an id, and the page localizes ids by lookup ⇒
	// without the server's sentence the fallback would be the id itself
	// (`provider_failed` on screen - a code, not a fact).
	const withClass = metrics.map((m) => {
		const outcomeClass = classifyOutcome(m);
		return { ...m, outcomeClass, outcomeLabel: describeOutcome(outcomeClass).label };
	});
	// The paired (same seed) comparison of the two memory arms - the statistic
	// the memory question is actually asked with (SPEC §10.126). Both readings
	// are computed here so the page never picks a denominator of its own.
	const paired = pairedArmComparison(metrics, { metric: "operatingProfitPerDay" });
	const pairedPerDecision = pairedArmComparison(metrics, {
		metric: "operatingProfitPerDecision",
	});
	// 每根已注册的轴各一个判决（服务端算，页面只写出来）。
	const pairedByAxis = pairedArmAxes(metrics);
	// 归一化序列（最旧 → 最新）：页面的"每条线能运多少"趋势直接用这份数据。
	const normalizedSeries: NormalizedSeriesPoint[] = metrics
		.slice()
		.sort((a, b) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0))
		.map((m) => {
			const n = normalizeRun(m);
			return {
				id: String(m.id ?? ""),
				seed: typeof m.seed === "number" && Number.isFinite(m.seed) ? m.seed : null,
				lines: n.lines,
				vehicles: typeof m.vehicles === "number" && Number.isFinite(m.vehicles) ? m.vehicles : null,
				deliveredPerLine: n.deliveredPerLine,
				operatingProfitPerLine: n.operatingProfitPerLine,
				deliveredPerVehicle: n.deliveredPerVehicle,
				operatingProfitPerVehicle: n.operatingProfitPerVehicle,
				deliveredPerDecision: n.deliveredPerDecision,
				operatingProfitPerDecision: n.operatingProfitPerDecision,
				decisions: n.decisions,
			};
		});
	return {
		metrics: withClass,
		lessons: withKind,
		strategies,
		arms: compareArms(metrics, by),
		normalizedSeries,
		paired,
		pairedPerDecision,
		pairedByAxis,
		routeFeatures: summarizeRouteFeatures(routeFacts),
	};
}

export { setStrategyEnabled };

/**
 * The dashboard's evolution hooks — **one** construction, shared by the
 * supervised server and the standalone runner.
 *
 * Why one: the runner calls `web.attach({evolution: …})`, which **replaces**
 * the server's hooks with its own (D82: a replaced hook means two contracts
 * unless there is one construction). The two copies had already drifted: only
 * the server's added the per-row `excluded` reason, so the same run showed a
 * different exclusion on two paths.
 *
 * The Compare page's payload (B4) is computed **here**, not in the web layer:
 * the four axes, the exclusion counts and the paired verdict are the
 * evolution layer's rules (`scorecard.ts` / `bench-stats.ts`), and the page
 * must not recompute any of them.
 */
export function evolutionHooks(dataDir: string): {
	metrics: () => unknown[];
	/** 账本里因 session id 撞号被丢掉的行（Issue #58：丢行必须可见）。 */
	collisions: () => unknown[];
	lessons: () => unknown[];
	strategies: () => unknown[];
	arms: () => unknown;
	setStrategyEnabled: (id: string, enabled: boolean) => boolean;
	/**
	 * The per-run normalised readings (oldest → newest) — the History
	 * capability chart's data.
	 *
	 * 为什么必须走这个 hook：`evolutionView()` 已经在算它了，但页面只拿到
	 * metrics/lessons/strategies/arms ⇒ **能力趋势图会画出一张空图**，而
	 * 空图看起来"正常"（AGENTS §5.2：空态通过 = 没验证）。
	 */
	normalizedSeries: () => unknown[];
	/**
	 * The **paired** (same seed) comparison of the two memory arms.
	 *
	 * 为什么与服务端一起算：「够不够样本」「CI 含不含 0」「哪一对作废」都是规则
	 * ⇒ 页面重算就会有两份口径（C1/D136 的同一类问题）。
	 */
	paired: () => unknown;
	/** The same comparison on the per-decision reading (the quality axis). */
	pairedPerDecision: () => unknown;
	/** The paired comparison on every registered reading (one verdict per axis). */
	pairedByAxis: () => unknown;
	/** Route feature groups over the ledger union (Issue #107 P2). */
	routeFeatures: () => unknown;
	compare: (opts: { models?: string[]; seed?: number; backend?: string; group?: string }) => unknown;
	groups: (by: GroupBy) => unknown;
} {
	// The ledger of a data dir is **itself plus every pair directory under it**
	// (the experiment layout, D137): the runner gives each pair its own dir, so
	// an experiment's runs are spread over them ⇒ reading only the root would
	// report **zero runs** on the dashboard (2026-12-03 真机).
	//
	// **每次请求都重算**：实验还在跑时，一对的目录是**后来才出现**的 ⇒ 算一次
	// 的话，页面永远看不见最后几对（真机 2026-12-04：第三对跑完，页面还是只有一对）。
	const dirs = () => ledgerDirs(dataDir);
	// One view for the whole experiment (computed per request: the page must
	// reflect runs that finished after it was loaded).
	const view = () => evolutionViewForDirs(dirs());
	// The metric rows of every dir, with the collisions of each.
	const rowsAndCollisions = () => {
		const rows: GameMetric[] = [];
		const collisions: ReturnType<typeof readMetricsWithCollisions>["collisions"] = [];
		for (const dir of dirs()) {
			try {
				const read = readMetricsWithCollisions(dir);
				rows.push(...read.rows);
				collisions.push(...read.collisions);
			} catch {
				// A dir with no ledger yet contributes nothing (not an error).
			}
		}
		return { rows, collisions };
	};
	return {
		// Read fresh on each request: the page must reflect games that finished
		// after it was loaded. `excluded` is an additive field — the reason comes
		// from `metricExclusion`, the single writer of that rule (D64/C1).
		metrics: () => view().metrics.map((m) => ({ ...m, excluded: metricExclusion(m) })),
		// Issue #58 的可见性：`metrics` 是"同 id 取最新"之后的投影，被丢掉的行
		// 只能从这里看到。History 的顶部 KPI 用这些行算中位数 ⇒ 必须一并披露，
		// 否则页面会安静地把样本说小（沉默缩小样本是基准最会骗人的方式）。
		collisions: () => rowsAndCollisions().collisions,
		lessons: () => view().lessons,
		strategies: () => view().strategies,
		arms: () => view().arms,
		// The paired (same seed) comparison - the statistic the memory question
		// is actually asked with. Server-side rule; the page only displays it.
		paired: () => view().paired,
		pairedPerDecision: () => view().pairedPerDecision,
		pairedByAxis: () => view().pairedByAxis,
		routeFeatures: () => view().routeFeatures,
		normalizedSeries: () => view().normalizedSeries,
		setStrategyEnabled: (id: string, enabled: boolean) => {
			// The card may live in any of the dirs (each pair has its own
			// library) ⇒ find the one that holds it and write there.
			for (const dir of dirs()) {
				if (setStrategyEnabled(dir, id, enabled)) return true;
			}
			return false;
		},
		compare: (opts) => {
			// The ledger reports the ids that collided (Issue #58): a dropped row
			// must be visible on the page, not silently shrink the sample.
			const { rows, collisions } = rowsAndCollisions();
			return buildCompareView(rows, opts, collisions);
		},
		// The runs grouped by the ledger's own fields (B6). The page does not
		// group them itself: the key has to be the one the ledger records.
		groups: (by) => historyGroups(rowsAndCollisions().rows, by),
	};
}
