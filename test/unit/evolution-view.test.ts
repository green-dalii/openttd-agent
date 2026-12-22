/**
 * Unit tests — Evolution 页视图模型。
 *
 * 职责: 锁定跨局记忆页的**展示契约**:两臂对照怎么说、样本不足时怎么说、
 *   策略卡为什么可注入/不可注入。
 * 事实来源: SPEC §6.1 #4、§5.2 #3、§5.3；docs/DASHBOARD-API.md §3.5。
 * 禁止: 在此断言规则实现（promotion/样本判定由服务端负责，见 src/evolution/web-view.ts）。
 *
 * 为什么"样本不足"必须显式测:这个页面的唯一说服力来源是**对照实验**。
 * 如果它在 1 局 vs 1 局时就显示"带 lessons 更好",它就变成了一个自我安慰的仪表盘
 * —— 而 SPEC §5.3 明确禁止这种没有证据的因果结论。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";
import { barHelpers } from "../helpers/bar-helpers.js";

const SRC = readFileSync(join(PUBLIC_DIR, "assets/js/evolution-view.js"), "utf8");

interface EvModel {
	data: unknown;
	loading: boolean;
	error: unknown;
	armCards(): { label: string; runs: string; money: string }[];
	verdictText(): string;
	verdictOk(): boolean;
	pairedCards(): {
		key: string;
		metric: string;
		/** Is this the pre-registered main axis? (the server decides). */
		primary: boolean;
		/** The word that says so, in the interface's language. */
		primaryWord: string;
		pairs: string;
		meanDiff: string;
		ciText: string;
		cv: string;
		needText: string;
		/** The server's next step, turned into one sentence (P3-3). */
		nextStepText: string;
		verdict: string;
		known: boolean;
		unit: string;
	}[];
	pairedVerdictText(): string;
	pairedNeedText(): string;
	/** The two-arm comparison's next step (P3-3). */
	armsNextStepText(): string;
	pairedDiffChart(): { labels: string[]; series: { name: string; data: (number | null)[]; dots?: boolean }[] };
	pairedExclusions(): { reason: string; pairs: number }[];
	gameRows(): {
		id: string;
		memory: string;
		hasMemory: boolean;
		operating: string;
		lines: string;
		/** One bar: the value, its share of the column, and whether it is a real zero. */
		operatingBar: { value: number; ratio: number; sign: number; nonZero: boolean } | null;
		linesBar: { value: number; ratio: number; sign: number; nonZero: boolean } | null;
		tokenBar: { value: number; ratio: number; sign: number; nonZero: boolean } | null;
		operatingBarNegPct: number;
		operatingBarPosPct: number;
		operatingBarFillClass: string;
		linesBarPct: number;
		linesBarFillClass: string;
		tokenBarPct: number;
		tokenBarFillClass: string;
		operatingBarTitle: string;
		linesBarTitle: string;
		tokenBarTitle: string;
	}[];
	operatingSeries(): { name: string; data: (number | null)[] }[];
	capabilitySeries(metric: string, denom: string): { name: string; data: (number | null)[] }[];
	capabilityLabels(): string[];
	operatingLabels(): string[];
	moneySeries(): { data: number[] }[];
	moneyLabels(): string[];
	lessonRows(): { text: string; kind: string; kindLabel: string; superseded: boolean; evidence: string }[];
	actionLessons(): { text: string; kind: string; kindLabel: string }[];
	resultLessons(): { text: string; kind: string; kindLabel: string }[];
	strategyRows(): {
		id: string;
		label: string;
		promoted: boolean;
		enabled: boolean;
		injectable: boolean;
		reason: string;
		/** The gate's measure: operating profit per game day. */
		operatingValue: string;
		/** Company health: net cash flow per game day ("—" when not measured). */
		netCashFlowValue: string;
		/** The gate's evidence: the per-game operating profit readings. */
		readings: string;
	}[];
	injectableCount(): number;
	empty(): boolean;
}

function uiStub() {
	return {
		...barHelpers(),
		fmtInt: (v: unknown) => String(v ?? 0),
		// The x-axis labels of a chart that plots runs (common.js::runLabels):
		// the seed, with an ordinal when one map appears twice.
		runLabels: (rows: unknown[]) => {
			const counts = new Map<number, number>();
			return (Array.isArray(rows) ? rows : []).map((r) => {
				const row = (r || {}) as { seed?: number; id?: string };
				const seed = row.seed !== undefined && row.seed !== null && Number.isFinite(Number(row.seed))
					? Number(row.seed)
					: null;
				if (seed === null) return String(row.id ?? "").slice(-8);
				const n = (counts.get(seed) || 0) + 1;
				counts.set(seed, n);
				return n === 1 ? String(seed) : `${seed}·${n}`;
			});
		},
		// Server-owned vocabulary is localized **by id** (B5): the front end
		// looks up `metric.<id>.label` / `metric.<id>.unit` and falls back to
		// the server's own wording.
		term: (id: string, fallback: string) => {
			if (id === "pairedMetric.operatingProfitPerDay.unit") return "每游戏日";
			if (id === "paired.exclusion.intervention_not_arrived") {
				return "干预没到达（treatment 臂没有收到任何记忆）";
			}
			return fallback;
		},
		fmtMoney: (v: unknown) => `£${Math.round(Number(v) || 0)}`,
		fmtTok: (v: unknown) => `${v}t`,
		fmtCost: (v: unknown) => `$${v}`,
		// Faithful to common.js: unknown pricing must read as "unknown", not "$0".
		fmtCostKnown: (v: unknown, known?: boolean) => (known === false ? "unknown" : `$${v}`),
		fmtPct: (v: number, d?: number) => `${((Number(v) || 0) * 100).toFixed(d ?? 1)}%`,
		// The one verdict card (D165–D167): the projection the pages render.
		verdictCard: (card: Record<string, unknown> | null) =>
			card
				? {
						id: String(card.id ?? ""),
						word: String(card.word ?? card.text ?? ""),
						text: String(card.text ?? ""),
						state: String(card.state ?? "not_measured"),
						stateWord: String(card.stateWord ?? card.state ?? ""),
						tone: String(card.tone ?? "dim"),
						measure: (card.measure as { id: string; label: string; unit: string }) ?? null,
						value: typeof card.value === "number" ? card.value : null,
						ci: Array.isArray(card.ci) ? (card.ci as number[]) : null,
						requiredN: typeof card.requiredN === "number" ? card.requiredN : null,
						requiredUnit: card.requiredUnit ?? null,
						declaredEffect: typeof card.declaredEffect === "number" ? card.declaredEffect : null,
						reasons: Array.isArray(card.reasons) ? card.reasons : [],
					}
				: null,
		verdictCiText: (card: { ci?: number[] | null }) =>
			card && card.ci
				? `[${Number(card.ci[0]).toFixed(2)}, ${Number(card.ci[1]).toFixed(2)}]`
				: "—",
		verdictNeedText: (card: { requiredN?: number | null; declaredEffect?: number | null }) =>
			typeof card.requiredN === "number"
				? `${card.requiredN} pair(s) needed for +${Math.round((card.declaredEffect ?? 0.2) * 100)}%`
				: "",
		nextStepText: (step: { id?: string; count?: number | null; unit?: string | null; arm?: string | null; thenPairs?: number | null; seeds?: number[] } | null) => {
			if (!step || !step.id) return "";
			const unit = step.unit === "runs" ? "run(s)" : "pair(s)";
			let out = "";
			if (step.id === "collect_pairs") out = `collect ${step.count} ${unit} more`;
			else if (step.id === "collect_arm_runs") out = `run ${step.count} more ${unit} on the ${step.arm} arm`;
			else if (step.id === "collect_runs") out = `run ${step.count} ${unit} more`;
			else if (step.id === "retry_excluded") out = `retry ${step.count} ${unit} (${(step.seeds ?? []).join(", ")})`;
			else if (step.id === "resolve_confound") out = "the arms are not comparable";
			else return "";
			if (typeof step.thenPairs === "number" && step.thenPairs > 0) out += ` after that, ${step.thenPairs} pair(s) are still missing`;
			return out;
		},
	};
}

function load(): EvModel {
	const sandbox: Record<string, unknown> = { console, JSON, Object, Array, Number, String, Math, Date };
	sandbox.UI = uiStub();
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	const view = (sandbox.window as { EvolutionView: { create: () => EvModel } }).EvolutionView;
	return view.create();
}

function withData(payload: unknown): EvModel {
	const m = load();
	m.data = payload;
	m.loading = false;
	return m;
}

const METRIC = (over: Record<string, unknown> = {}) => ({
	id: "20260912-100000-seed7",
	seed: 7,
	status: "completed",
	llmKind: "real",
	startedAt: 1000,
	money: 250000,
	decisions: 9,
	totalTokens: 40000,
	costTotal: 0.42,
	memory: { lessonsInjected: 0, strategiesInjected: 0 },
	...over,
});

const PAIRED = {
	metric: { id: "operatingProfitPerDay", label: "operating profit", unit: "per game day" },
	metricPerDecision: { id: "operatingProfitPerDecision", label: "operating profit", unit: "per decision" },
	pairs: [
		{ seed: 11, controlId: "c1", treatmentId: "t1", control: 10, treatment: 18, diff: 8, treatmentDose: 3 },
		{ seed: 22, controlId: "c2", treatmentId: "t2", control: 20, treatment: 26, diff: 6, treatmentDose: 4 },
	],
	exclusions: [
		{ seed: 33, runId: "t3", reason: "the intervention did not arrive (the treatment arm received no memory)" },
	],
	meanDiff: 7,
	diffCi95: [1.2, 12.8],
	pairedCv: 0.28,
	requiredN: 13,
	declaredEffect: 0.2,
	verdict: "detected",
	// The server's card (src/evolution/verdict.ts) — the page renders it
	// as-is (D165–D167).
	verdictCard: {
		id: "paired.detected",
		text: "the interval excludes 0 => the difference is detected under this design",
		state: "measured",
		measure: { id: "operatingProfitPerDay", label: "operating profit", unit: "per game day" },
		value: 7,
		ci: [1.2, 12.8],
		requiredN: 13,
		requiredUnit: "pairs",
		declaredEffect: 0.2,
		reasons: [],
	},
	message: "paired mean difference 7.000 operating profit (per game day), 95% CI [1.20, 12.80]",
};


describe("evolution-view: 每一根轴一张判决卡（2026-12-15）", () => {
	// 为什么：记忆问题「买不买得起」取决于**哪根轴**（盘上：运营利润/日 的配对
	// CV 85% ⇒ 需 290 对；交付量/局 的配对 CV 28% ⇒ 需 31 对）⇒ 页面必须把
	// 服务端给的**每一根轴**都写出来，读者自己看得出哪根轴便宜。
	const axis = (id: string, over: Record<string, unknown> = {}) => ({
		metric: { id, label: id, unit: "u" },
		primary: id === "operatingProfitPerDay",
		pairs: PAIRED.pairs,
		meanDiff: 7,
		diffCi95: [1.2, 12.8],
		pairedCv: 0.28,
		requiredN: 13,
		declaredEffect: 0.2,
		verdict: "detected",
		nextStep: null,
		verdictCard: {
			id: "paired.detected",
			text: "the interval excludes 0 => the difference is detected under this design",
			state: "measured",
			measure: { id, label: id, unit: "u" },
			value: 7,
			ci: [1.2, 12.8],
			requiredN: 13,
			requiredUnit: "pairs",
			declaredEffect: 0.2,
			reasons: [],
		},
		...over,
	});

	it("四根轴各一张卡（服务端给几根就画几根）", () => {
		const m = withData({
			metrics: [],
			pairedByAxis: [
				axis("operatingProfitPerDay"),
				axis("operatingProfitPerDecision"),
				axis("deliveredRun"),
				axis("deliveredPerDecision"),
			],
		});
		const cards = m.pairedCards();
		expect(cards).toHaveLength(4);
	});

	it("**主轴被标出来**，伴随轴不是（换了轴不等于换了结论）", () => {
		const m = withData({
			metrics: [],
			pairedByAxis: [axis("operatingProfitPerDay"), axis("deliveredRun")],
		});
		const cards = m.pairedCards();
		const main = cards.find((c) => c.key === "operatingProfitPerDay")!;
		const companion = cards.find((c) => c.key === "deliveredRun")!;
		expect(main.primary).toBe(true);
		expect(companion.primary).toBe(false);
		expect(main.primaryWord).not.toBe("");
	});

	it("每根轴的数都是服务端的（页面不重算）", () => {
		const m = withData({
			metrics: [],
			pairedByAxis: [
				axis("operatingProfitPerDay", {
					pairedCv: 0.85,
					requiredN: 290,
					// 判决卡是**同一份判决的另一种形状** ⇒ 它的 requiredN 必须同值
					// （页面读的是卡 ⇒ 两个字段不一致时以卡为准）。
					verdictCard: { ...axis("operatingProfitPerDay").verdictCard, requiredN: 290 },
				}),
				axis("deliveredRun", {
					pairedCv: 0.28,
					requiredN: 31,
					meanDiff: -110.17,
					verdictCard: {
						...axis("deliveredRun").verdictCard,
						requiredN: 31,
						value: -110.17,
					},
				}),
			],
		});
		const cards = m.pairedCards();
		const main = cards.find((c) => c.key === "operatingProfitPerDay")!;
		const delivered = cards.find((c) => c.key === "deliveredRun")!;
		expect(main.cv).toBe("85%");
		expect(main.needText).toContain("290");
		expect(delivered.cv).toBe("28%");
		expect(delivered.needText).toContain("31");
		expect(delivered.meanDiff).toBe("-110.17");
	});

	it("标题行说的是**哪根轴**的价钱（否则读者会把最贵的那根当成全部）", () => {
		const m = withData({ metrics: [], paired: PAIRED });
		expect(m.pairedNeedText()).toContain("operating profit");
		expect(m.pairedNeedText()).toContain("13");
	});

	it("老服务端只有 paired / pairedPerDecision ⇒ 照样有卡（不白屏）", () => {
		const m = withData({ metrics: [], paired: PAIRED, pairedPerDecision: { ...PAIRED, metric: PAIRED.metricPerDecision } });
		expect(m.pairedCards().length).toBeGreaterThanOrEqual(1);
	});
});

describe("evolution-view: 配对对照（同一 seed 的一对）", () => {

	it("逐对差、CI、配对 CV 与所需对数都来自服务端（页面不重算）", () => {
		const m = withData({ metrics: [], paired: PAIRED });
		const cards = m.pairedCards();
		expect(cards).toHaveLength(1);
		expect(cards[0]!.pairs).toBe("2");
		expect(cards[0]!.meanDiff).toBe("+7.00");
		expect(cards[0]!.ciText).toContain("1.20");
		expect(cards[0]!.ciText).toContain("12.80");
		expect(cards[0]!.cv).toBe("28%");
		expect(cards[0]!.needText).toContain("13");
		expect(cards[0]!.known).toBe(true);
	});

	it("没有配对数据 ⇒ 不画卡（空态不是 0）", () => {
		const m = withData({ metrics: [] });
		expect(m.pairedCards()).toEqual([]);
		expect(m.pairedVerdictText()).toContain("No paired");
	});

	it("每决策口径也画一张卡（两个分母都在，页面只选不重算）", () => {
		const m = withData({
			metrics: [],
			paired: PAIRED,
			pairedPerDecision: {
				...PAIRED,
				metric: PAIRED.metricPerDecision,
				meanDiff: 9.5,
				diffCi95: [2, 17],
				pairedCv: 0.31,
				requiredN: 21,
				verdictCard: {
					...PAIRED.verdictCard,
					measure: PAIRED.metricPerDecision,
					value: 9.5,
					ci: [2, 17],
					requiredN: 21,
				},
			},
		});
		const cards = m.pairedCards();
		expect(cards).toHaveLength(2);
		expect(cards[1]!.meanDiff).toBe("+9.50");
		expect(cards[1]!.ciText).toContain("2.00");
		expect(cards[1]!.needText).toContain("21");
		// The two cards must not share a key (Alpine would reuse the node).
		expect(cards[0]!.key).not.toBe(cards[1]!.key);
	});

	it("CI 含 0 ⇒ 页面照抄「不可判定」与服务端的所需对数，不自己下结论", () => {
		const m = withData({
			metrics: [],
			paired: {
				...PAIRED,
				diffCi95: [-4, 18],
				verdict: "not determinable",
				requiredN: 42,
				verdictCard: {
					...PAIRED.verdictCard,
					id: "paired.not_determinable",
					ci: [-4, 18],
					requiredN: 42,
				},
			},
		});
		expect(m.pairedVerdictText()).toContain("not determinable");
		// The required n is the server's number too (a rule: how many pairs an
		// effect of this size would need) - the page writes it out, never
		// computes it.
		expect(m.pairedNeedText()).toContain("42");
		expect(m.pairedCards()[0]!.needText).toContain("42");
		expect(m.pairedCards()[0]!.verdict).toBe("not determinable");
	});

	it("读数的措辞按 id 翻（服务端只有一份措辞）", () => {
		const m = withData({ metrics: [], paired: PAIRED });
		// The unit comes from the server; the page localizes it by the
		// reading's id instead of copying the wording into a page table.
		expect(m.pairedCards()[0]!.unit).toBe("每游戏日");
	});

	it("作废的对具名显示（干预没到达 ≠ 差值 0）", () => {
		const m = withData({ metrics: [], paired: PAIRED });
		const rows = m.pairedExclusions();
		expect(rows).toHaveLength(1);
		expect(rows[0]!.reason).toContain("intervention did not arrive");
		expect(rows[0]!.pairs).toBe("1");
	});

	it("两个口径报的是同一批排除 ⇒ 不重复计数", () => {
		// The per-day and per-decision reports exclude the **same runs**, so
		// counting both would double every reason ("2 pairs excluded" for one
		// pair) - the reader would think two pairs were lost.
		const excl = [
			{ seed: 33, runId: "c3", reasonId: "control_run_excluded", reason: "provider failed", detail: "provider failed" },
		];
		const m = withData({
			metrics: [],
			paired: { ...PAIRED, exclusions: excl },
			pairedPerDecision: { ...PAIRED, exclusions: excl },
		});
		const rows = m.pairedExclusions();
		expect(rows).toHaveLength(1);
		expect(rows[0]!.pairs).toBe("1");
	});

	it("同一个 seed 的两条排除原因 ⇒ 还是「一对」，不是「两对」", () => {
		// One pair can be voided for two named reasons (the run itself, and
		// the pair it voided). Counting the rows would say "2 pairs excluded"
		// for one pair - the reader would think two pairs were lost.
		const m = withData({
			metrics: [],
			paired: {
				...PAIRED,
				exclusions: [
					{ seed: 33, runId: "c3", reasonId: "control_run_excluded", reason: "provider failed", detail: "provider failed" },
					{ seed: 33, runId: "t3", reasonId: "pair_void_control", reason: "pair void", detail: "provider failed" },
				],
			},
		});
		const rows = m.pairedExclusions();
		expect(rows).toHaveLength(2);
		for (const r of rows) expect(r.pairs).toBe("1");
	});

	it("排除原因按 id 翻（服务端只有一份措辞）", () => {
		const m = withData({
			metrics: [],
			paired: {
				...PAIRED,
				exclusions: [
					{
						seed: 33,
						runId: "t3",
						reasonId: "intervention_not_arrived",
						reason: "the intervention did not arrive (the treatment arm received no memory)",
						detail: null,
					},
				],
			},
		});
		const rows = m.pairedExclusions();
		expect(rows).toHaveLength(1);
		expect(rows[0]!.reason).toBe("干预没到达（treatment 臂没有收到任何记忆）");
	});
});

describe("evolution-view: 配对差的点图（让「配对」在图上看得见）", () => {
	const PAIRED = {
		verdict: "not determinable",
		meanDiff: -25.08,
		diffCi95: null,
		pairedCv: 0.14,
		requiredN: 8,
		declaredEffect: 0.2,
		pairs: [
			{ seed: 11, control: 104.13, treatment: 72.5, diff: -31.62, treatmentDose: 23 },
			{ seed: 33, control: 27.7, treatment: 9.16, diff: -18.54, treatmentDose: 23 },
		],
		exclusions: [],
	};

	it("每个对一个点，**不连线**（对之间没有连续性）", () => {
		const m = withData({ paired: PAIRED, pairedPerDecision: null });
		const chart = m.pairedDiffChart();
		expect(chart.labels.length).toBe(2);
		const dots = chart.series.find((x) => x.dots === true);
		expect(dots).toBeTruthy();
		expect(dots!.data).toEqual([-31.62, -18.54]);
		// 别的序列都是**水平线**（零线、均值线）⇒ 没有把对连起来。
		for (const s of chart.series.filter((x) => x.dots !== true)) {
			expect(new Set(s.data).size).toBe(1);
		}
	});

	it("零线永远在（符号是全部的问题）", () => {
		const m = withData({ paired: PAIRED, pairedPerDecision: null });
		const chart = m.pairedDiffChart();
		expect(chart.series.some((s) => s.data.every((v) => v === 0))).toBe(true);
	});

	it("没有可用对时，**空图**而不是一张画着 0 的图", () => {
		const m = withData({ paired: { ...PAIRED, pairs: [], meanDiff: null }, pairedPerDecision: null });
		const chart = m.pairedDiffChart();
		expect(chart.labels.length).toBe(0);
		expect(chart.series.length).toBe(0);
		expect(chart.labels.length).toBe(0);
	});
});

describe("evolution-view: 两臂对照（SPEC §5.2 #3）", () => {
	it("样本不足时明说不足,而不是给一个结论", () => {
		const m = withData({
			metrics: [METRIC({ memory: { lessonsInjected: 1, strategiesInjected: 0 } })],
			arms: {
				withLessons: { count: 1, meanMoney: 300000, meanTokens: 10, builtRate: 1 },
				withoutLessons: { count: 1, meanMoney: 200000, meanTokens: 10, builtRate: 1 },
				moneyDelta: 100000,
				conclusive: false,
				// The server's card (D165–D167): the page renders it by id.
				verdictCard: {
					id: "arms.not_enough_runs",
					text: "not enough runs on one of the arms to decide",
					state: "not_measured",
					measure: { id: "money", label: "Money", unit: "mean money" },
					value: null,
					ci: null,
					requiredN: null,
					requiredUnit: null,
					declaredEffect: null,
					reasons: [
						{
							id: "arms.short_arm",
							text: "the with-lessons arm has 1 run(s), 5 are needed",
							count: 4,
						},
					],
				},
				note: "Not enough runs to compare: need 2 more with-lessons run(s).",
			},
		});
		expect(m.verdictOk()).toBe(false);
		// The page says it in **its own** language (the server's sentence has
		// numbers inside ⇒ it cannot be translated, D166).
		// The reason's **wording** (the stub falls back to the server's own
		// sentence for an unknown id; the real page has a Chinese entry).
		expect(m.verdictText()).toContain("the with-lessons arm has 1 run(s)");
	});

	it("样本足够时才给出结论", () => {
		const m = withData({
			metrics: [],
			arms: {
				withLessons: { count: 3, meanMoney: 300000, meanTokens: 10, builtRate: 1 },
				withoutLessons: { count: 3, meanMoney: 200000, meanTokens: 10, builtRate: 1 },
				moneyDelta: 100000,
				conclusive: true,
				verdictCard: {
					id: "arms.conclusive",
					text: "both arms are at the sample floor and comparable",
					state: "measured",
					measure: { id: "money", label: "Money", unit: "mean money" },
					value: 100000,
					ci: null,
					requiredN: null,
					requiredUnit: null,
					declaredEffect: null,
					reasons: [],
				},
				note: "",
			},
		});
		expect(m.verdictOk()).toBe(true);
		expect(m.verdictText()).toMatch(/better/);
		expect(m.verdictText()).toContain("£100000");
	});

	it("两臂各渲染一张卡片", () => {
		const m = withData({
			arms: {
				withLessons: { count: 3, meanMoney: 300000, meanTokens: 10, builtRate: 1 },
				withoutLessons: { count: 2, meanMoney: 200000, meanTokens: 10, builtRate: null },
				moneyDelta: 100000,
				conclusive: false,
				verdictCard: {
					id: "arms.not_enough_runs",
					text: "not enough runs on one of the arms to decide",
					state: "not_measured",
					measure: { id: "money", label: "Money", unit: "mean money" },
					value: null,
					ci: null,
					requiredN: null,
					requiredUnit: null,
					declaredEffect: null,
					reasons: [],
				},
				note: "nope",
			},
		});
		const cards = m.armCards();
		expect(cards).toHaveLength(2);
		expect(cards[0]!.label).toMatch(/with/i);
		expect(cards[1]!.label).toMatch(/without/i);
		// unknown rate must render as a placeholder, not as 0%
		expect(cards[1]!.money).toBe("£200000");
	});

	it("完全没有 arms 时安全", () => {
		const m = withData({ metrics: [] });
		expect(m.armCards()).toEqual([]);
		expect(m.verdictText()).toBeTruthy();
		expect(m.verdictOk()).toBe(false);
	});
});

describe("evolution-view: 跨局列表", () => {
	it("最新的局排在最前", () => {
		const m = withData({
			metrics: [METRIC({ id: "old", startedAt: 1 }), METRIC({ id: "new", startedAt: 9 })],
		});
		expect(m.gameRows().map((r) => r.id)).toEqual(["new", "old"]);
	});

	it("标注本局有没有被注入记忆(对照实验的分组依据)", () => {
		const m = withData({
			metrics: [
				METRIC({ id: "a", memory: { lessonsInjected: 2, strategiesInjected: 1 } }),
				METRIC({ id: "b", memory: { lessonsInjected: 0, strategiesInjected: 0 } }),
			],
		});
		const rows = m.gameRows();
		expect(rows.find((r) => r.id === "a")!.hasMemory).toBe(true);
		expect(rows.find((r) => r.id === "b")!.memory).toBe("none");
	});

	it("现金序列按时间升序(折线要能读出趋势)", () => {
		const m = withData({
			metrics: [METRIC({ startedAt: 9, money: 900 }), METRIC({ startedAt: 1, money: 100 })],
		});
		expect(m.moneySeries()[0]!.data).toEqual([100, 900]);
		expect(m.moneyLabels()).toHaveLength(2);
	});

	it("容忍空/垃圾 metrics", () => {
		expect(withData({ metrics: [] }).gameRows()).toEqual([]);
		expect(withData({ metrics: "nope" }).gameRows()).toEqual([]);
		expect(withData({}).moneySeries()[0]!.data).toEqual([]);
	});
});

describe("evolution-view: lesson 库", () => {
	it("按置信度降序", () => {
		const m = withData({
			lessons: [
				{ text: "low", kind: "do", confidence: 0.2, evidence: ["e"] },
				{ text: "high", kind: "do", confidence: 0.9, evidence: ["e"] },
			],
		});
		expect(m.lessonRows().map((l) => l.text)).toEqual(["high", "low"]);
	});

	it("按服务端给的类别分组，并带证据与来源(用户要能判断可信度)", () => {
		const m = withData({
			lessons: [
				{
					text: "route job 101 was reported built",
					kind: "action",
					kindLabel: "what was done",
					confidence: 0.6,
					evidence: ["money -40000", "routes 3"],
					sourceSessionId: "prev-1",
					sourceSeed: 7,
				},
				{
					text: "the run finished with 3 stations",
					kind: "result",
					kindLabel: "how it ended",
					confidence: 0.5,
					evidence: ["stations 3"],
					sourceSessionId: "prev-1",
					sourceSeed: 7,
				},
			],
		});
		const row = m.lessonRows().find((l) => l.text === "route job 101 was reported built")!;
		expect(row.kind).toBe("action");
		expect(row.evidence).toContain("money -40000");
		// The page groups by the id the server gave - it never decides itself.
		expect(m.actionLessons().map((l) => l.text)).toEqual(["route job 101 was reported built"]);
		expect(m.resultLessons().map((l) => l.text)).toEqual(["the run finished with 3 stations"]);
	});

	it("退役的 do / avoid 徽标不再出现(R2：经验是观测，不是指令)", () => {
		const m = withData({
			lessons: [{ text: "old shape", kind: "dont", confidence: 0.6, evidence: ["e"] }],
		});
		const row = m.lessonRows()[0]!;
		expect(row.kindLabel).not.toBe("avoid");
		expect(row.kindLabel).not.toBe("dont");
	});

	it("标出已被覆盖的教训(它不会被注入)", () => {
		const m = withData({
			lessons: [{ text: "old", kind: "do", confidence: 0.5, evidence: ["e"], supersededBy: "x" }],
		});
		expect(m.lessonRows()[0]!.superseded).toBe(true);
	});

	it("容忍空/垃圾 lessons", () => {
		expect(withData({ lessons: [] }).lessonRows()).toEqual([]);
		expect(withData({ lessons: 42 }).lessonRows()).toEqual([]);
	});
});

describe("evolution-view: 策略候选池", () => {
	const strategy = (over: Record<string, unknown> = {}) => ({
		id: "s1",
		action: "build_bus_route",
		params: { distance: 24 },
		valuePerRun: [9000, 12000],
		enabled: false,
		promotion: { promoted: true, value: 10500, runs: 2, reason: "value 10500 over 2 games" },
		...over,
	});

	it("可注入 = 通过门槛 AND 人工确认(两道闸缺一不可)", () => {
		const m = withData({ strategies: [strategy({ enabled: false })] });
		const row = m.strategyRows()[0]!;
		expect(row.promoted).toBe(true);
		expect(row.enabled).toBe(false);
		expect(row.injectable).toBe(false);
	});

	it("未通过门槛时即使人工确认也不可注入", () => {
		const m = withData({
			strategies: [
				strategy({ enabled: true, promotion: { promoted: false, value: 100, runs: 1, reason: "needs >= 2" } }),
			],
		});
		const row = m.strategyRows()[0]!;
		expect(row.injectable).toBe(false);
		expect(row.reason).toContain("needs >= 2");
	});

	it("两道闸都过才是 injectable,并计数", () => {
		const m = withData({
			strategies: [
				strategy({ id: "a", enabled: true }),
				strategy({ id: "b", enabled: false }),
			],
		});
		expect(m.strategyRows().find((s) => s.id === "a")!.injectable).toBe(true);
		expect(m.injectableCount()).toBe(1);
	});

	it("按价值降序", () => {
		const m = withData({
			strategies: [
				strategy({ id: "low", promotion: { promoted: true, value: 1, runs: 2, reason: "" } }),
				strategy({ id: "high", promotion: { promoted: true, value: 999, runs: 2, reason: "" } }),
			],
		});
		expect(m.strategyRows().map((s) => s.id)).toEqual(["high", "low"]);
	});

	it("参数渲染成可读的一行", () => {
		expect(withData({ strategies: [strategy()] }).strategyRows()[0]!.label).toBe(
			"build_bus_route (distance=24)",
		);
	});

	it("缺少 promotion 字段时保守处理(不假装已通过)", () => {
		const m = withData({ strategies: [{ id: "x", action: "a", params: {}, enabled: true }] });
		expect(m.strategyRows()[0]!.promoted).toBe(false);
		expect(m.strategyRows()[0]!.injectable).toBe(false);
	});

	it("容忍空/垃圾 strategies", () => {
		expect(withData({ strategies: [] }).strategyRows()).toEqual([]);
		expect(withData({ strategies: "nope" }).strategyRows()).toEqual([]);
	});

	// 方案 C（2026-11-14）：两个口径**都**要显示 ——
	// 运营利润（闸的度量，策略质量）与净现金流（公司健康）。
	// 只显示一个，看板就会开始替读者做那个我们刚发现的错误换算。
	it("两个口径都显示：运营利润（闸的度量）与净现金流（公司健康）", () => {
		const m = withData({
			strategies: [
				strategy({
					promotion: {
						promoted: true,
						value: 17.07,
						runs: 2,
						netCashFlowPerDay: -1499.28,
						reason: "+17.1 operating profit/game day across 2 games",
					},
				}),
			],
		});
		const row = m.strategyRows()[0]!;
		expect(row.operatingValue).toContain("17");
		// The stub's formatter has no thousands separator; assert the magnitude.
		expect(row.netCashFlowValue).toContain("1499");
	});

	it("净现金流没测到时显示「—」（没测到 ≠ 0）", () => {
		const m = withData({
			strategies: [
				strategy({
					promotion: { promoted: true, value: 17.07, runs: 2, netCashFlowPerDay: null, reason: "" },
				}),
			],
		});
		expect(m.strategyRows()[0]!.netCashFlowValue).toBe("—");
	});

	it("没有 promotion 字段时两个口径都不编数", () => {
		const row = withData({ strategies: [{ id: "x", action: "a", params: {}, enabled: true }] }).strategyRows()[0]!;
		expect(row.operatingValue).toBe("—");
		expect(row.netCashFlowValue).toBe("—");
	});
});

describe("evolution-view: 空态", () => {
	it("什么都没记录时明说为空", () => {
		const m = withData({ metrics: [], lessons: [], strategies: [] });
		expect(m.empty()).toBe(true);
	});

	it("加载中或出错时不算空态(避免闪一句'没有数据')", () => {
		const loading = load();
		loading.loading = true;
		expect(loading.empty()).toBe(false);
		const errored = load();
		errored.loading = false;
		errored.error = "boom";
		expect(errored.empty()).toBe(false);
	});

	it("有 metrics 就不算空", () => {
		expect(withData({ metrics: [METRIC()], lessons: [] }).empty()).toBe(false);
	});
});

/* ==========================================================================
 * 阶段 D 的新读数：运营利润/日（**闸的度量**）、线路数（归一化的分母）、
 * 以及卡片的**逐局读数**（闸打开的证据）。
 *
 * 为什么值得单测:这些读数是 E1/E2/E3 唯一可信的产出,但如果页面不呈现它们,
 * 操作者看到的就是"一堆曲线 + 一个结论",无法核对结论从哪来。
 * ====================================================================== */
describe("evolution-view: 阶段 D 的新读数（运营利润/日、线路数、逐局读数）", () => {
	it("局列表给出运营利润/日与线路数,缺读数是 — 而不是 £0", () => {
		const m = withData({
			metrics: [
				METRIC({
					id: "20261117-092829-seed11",
					operatingProfitPerDay: 21.34,
					operatingProfitPerDecision: null,
					deliveredPerDecision: null,
					lines: 8,
					deliveredRun: 1942,
				}),
				METRIC({ id: "20261117-093806-seed11" }),
			],
		});
		const rows = m.gameRows();
		const measured = rows.find((r) => r.id === "20261117-092829-seed11")!;
		expect(measured.operating).toBe("£21");
		expect(measured.lines).toBe("8");
		const missing = rows.find((r) => r.id === "20261117-093806-seed11")!;
		// "没测到" ≠ "测到 0"（D60）：缺读数是破折号。
		expect(missing.operating).toBe("—");
		expect(missing.lines).toBe("—");
	});

	it("运营利润序列按时间排序,缺失的局是 null（图上是断点,不是 0）", () => {
		const m = withData({
			metrics: [
				METRIC({ id: "b", startedAt: 2000, operatingProfitPerDay: 16.36 }),
				METRIC({ id: "a", startedAt: 1000, operatingProfitPerDay: -1.26 }),
				METRIC({ id: "c", startedAt: 3000 }),
			],
		});
		const series = m.operatingSeries();
		expect(series).toHaveLength(1);
		expect(series[0]!.data).toEqual([-1.26, 16.36, null]);
		// x 轴的标签是**种子**（读者想的是"哪张地图"），同一张地图出现多次时
		// 加序号（7 / 7·2 / 7·3）⇒ 两个点不会同名（2026-12-13 真机审计：
		// 原来用的是 session id 的尾巴"d99-94f7"，读者在列表里根本找不到它）。
		expect(m.operatingLabels()).toEqual(["7", "7·2", "7·3"]);
	});

	it("策略卡给出逐局运营利润读数（闸打开的证据）", () => {
		const m = withData({
			metrics: [],
			strategies: [
				{
					id: "s_1mafqzk",
					action: "build_freight_line",
					params: { from: 18, to: 38 },
					enabled: false,
					operatingProfitPerDayPerRun: [-1.2619, 16.36, 48.92],
					operatingProfitSessionIds: ["s1", "s2", "s3"],
					promotion: {
						promoted: true,
						value: 21.34,
						runs: 3,
						reason: "+21.3 operating profit/game day across 3 games",
					},
				},
			],
		});
		const row = m.strategyRows()[0]!;
		expect(row.readings).toMatch(/3 games/);
		expect(row.readings).toMatch(/-1\.3/);
		expect(row.readings).toMatch(/48\.9/);
		expect(row.readings).toMatch(/21\.3/);
	});

	it("没有逐局读数的旧卡显示 —,不显示 0 局", () => {
		const m = withData({
			metrics: [],
			strategies: [
				{
					id: "s_old",
					action: "build_freight_line",
					params: {},
					enabled: false,
					promotion: { promoted: false, value: 0, runs: 0, reason: "no measured profit yet" },
				},
			],
		});
		expect(m.strategyRows()[0]!.readings).toBe("—");
	});
});

/* ==========================================================================
 * 能力图：每条线 / 每辆车 能运多少、能赚多少（阶段 D）。
 *
 * 为什么值得单测:
 *   1. **口径在服务端**（`normalizedSeries`）⇒ 页面不重算，只挑轴。
 *   2. **一次只画一条轴**：两条单位不同的轴共用一把尺子就是撒谎（页自己的规矩）。
 *   3. **不可比 = 断点**（null），不是 0。
 * ====================================================================== */
describe("evolution-view: 能力图（每条线 / 每辆车）", () => {
	const SERIES = [
		{ id: "a", lines: 4, vehicles: 8, deliveredPerLine: 100, operatingProfitPerLine: 300, deliveredPerVehicle: 50, operatingProfitPerVehicle: 150 },
		{ id: "b", lines: 0, vehicles: 0, deliveredPerLine: null, operatingProfitPerLine: null, deliveredPerVehicle: null, operatingProfitPerVehicle: null },
		{ id: "c", lines: 2, vehicles: 4, deliveredPerLine: 50, operatingProfitPerLine: 100, deliveredPerVehicle: 25, operatingProfitPerVehicle: 50 },
	];

	it("默认：交付量 / 每条线", () => {
		const m = withData({ metrics: [], normalizedSeries: SERIES });
		const s = m.capabilitySeries("delivered", "line");
		expect(s).toHaveLength(1);
		expect(s[0]!.data).toEqual([100, null, 50]);
		expect(m.capabilityLabels()).toEqual(["a", "b", "c"]);
	});

	it("切到运营利润 / 每辆车 ⇒ 换轴，不是换单位混画", () => {
		const m = withData({ metrics: [], normalizedSeries: SERIES });
		const s = m.capabilitySeries("operating", "vehicle");
		expect(s[0]!.data).toEqual([150, null, 50]);
	});

	it("没给序列时是空序列（页面不炸）", () => {
		const m = withData({ metrics: [] });
		expect(m.capabilitySeries("delivered", "line")).toEqual([{ name: expect.any(String), dots: true, data: [] }]);
	});
});

describe("evolution-view: 下一步（P3-3：读者要知道该做什么）", () => {
	const PAIRED_WITH_STEP = {
		...PAIRED,
		verdict: "not determinable",
		nextStep: { id: "collect_pairs", count: 6, unit: "pairs", arm: null, thenPairs: 0, seeds: [] },
	};

	it("配对卡把服务端的下一步显示出来（页面不重算）", () => {
		const m = withData({ metrics: [], paired: PAIRED_WITH_STEP });
		const cards = m.pairedCards();
		expect(cards[0]!.nextStepText).toContain("6");
		expect(cards[0]!.nextStepText).toContain("pair");
	});

	it("服务端说「没有下一步」⇒ 页面不编一个出来", () => {
		const m = withData({ metrics: [], paired: { ...PAIRED_WITH_STEP, nextStep: null } });
		expect(m.pairedCards()[0]!.nextStepText).toBe("");
	});

	it("配额挡住的格子 ⇒ 下一步是「重跑」（不是「再收」）", () => {
		const m = withData({
			metrics: [],
			paired: {
				...PAIRED_WITH_STEP,
				nextStep: { id: "retry_excluded", count: 2, unit: "runs", arm: null, thenPairs: 4, seeds: [22, 44] },
			},
		});
		const text = m.pairedCards()[0]!.nextStepText;
		expect(text).toContain("retry");
		expect(text).toContain("22");
		expect(text).toContain("4");
	});

	it("两臂的下一步也是服务端的（哪个臂短是归属，不是页面的事）", () => {
		const m = withData({
			metrics: [],
			arms: {
				verdictCard: PAIRED.verdictCard,
				nextStep: { id: "collect_arm_runs", count: 3, unit: "runs", arm: "treatment", thenPairs: null, seeds: [] },
			},
		});
		expect(m.armsNextStepText()).toContain("treatment");
		expect(m.armsNextStepText()).toContain("3");
	});
});

/**
 * 跨局表的读数列要能比大小（2026-12-09 用户审计：运输量/经济读数不能只有裸数字）。
 *
 * 这张表是**同一批局** ⇒ 列内可比 ⇒ 每列一条条（每列各自归一化）。
 * 纪律同前：缺读数没有条、真实零是空轨道。
 *
 * **运营利润/日可以跨零**（有的局赚钱、有的亏）⇒ 它的条**正数向右、负数向左**。
 */
describe("evolution-view: 跨局表的条形", () => {
	it("运营利润/日跨零（正右负左）", () => {
		const m = withData({
			metrics: [
				METRIC({ id: "a", operatingProfitPerDay: 10 }),
				METRIC({ id: "b", operatingProfitPerDay: -5 }),
			],
		});
		const rows = m.gameRows();
		const a = rows.find((r) => r.id === "a")!.operatingBar!;
		const b = rows.find((r) => r.id === "b")!.operatingBar!;
		expect(a.sign).toBe(1);
		expect(b.sign).toBe(-1);
		// 比例按**最大绝对值** ⇒ 10 的那一条是满格。
		expect(a.ratio).toBe(1);
		expect(b.ratio).toBeCloseTo(0.5, 6);
	});

	it("线路数这一列各自归一化（不受运营利润影响）", () => {
		const m = withData({
			metrics: [
				METRIC({ id: "a", operatingProfitPerDay: 1000, lines: 4 }),
				METRIC({ id: "b", operatingProfitPerDay: 0, lines: 2 }),
			],
		});
		const rows = m.gameRows();
		expect(rows.find((r) => r.id === "a")!.linesBar!.ratio).toBe(1);
		expect(rows.find((r) => r.id === "b")!.linesBar!.ratio).toBeCloseTo(0.5, 6);
	});

	it("缺读数没有条", () => {
		const m = withData({ metrics: [METRIC({ id: "a", operatingProfitPerDay: null, lines: null })] });
		const row = m.gameRows()[0]!;
		expect(row.operatingBar).toBeNull();
		expect(row.linesBar).toBeNull();
	});

	it("真实零是空轨道（不画最小可见点）", () => {
		const m = withData({ metrics: [METRIC({ id: "a", operatingProfitPerDay: 0, lines: 0 })] });
		const row = m.gameRows()[0]!;
		expect(row.operatingBar!.nonZero).toBe(false);
		expect(row.linesBar!.nonZero).toBe(false);
	});
});
