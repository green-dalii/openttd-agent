/**
 * Unit tests — the Live page view model.
 *
 * 职责: 在 `node:vm` 里加载**真实的页面 view model**，锁定它的推导与分派，
 *   不依赖浏览器、不依赖 Alpine。
 *
 * 为什么这样分层（docs/FRONTEND.md §3.4 阶段 4）:
 *   迁移到 Alpine 的风险不是"指令写错"，而是**把已有的业务规则弄丢**
 *   （哪些事件可见、成功/失败怎么判、空态该说什么、成本与结果怎么分开）。
 *   规则留在可测的纯函数里，模板退化为声明式渲染，规则就不会悄悄消失。
 *
 * 事实来源: docs/DASHBOARD-UI.md §5.1、docs/DASHBOARD-API.md §4（WS 帧形状）。
 * 禁止: 断言 Alpine 模板结构；只断言"给什么状态 → 得出什么显示值"。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";
import { barHelpers } from "../helpers/bar-helpers.js";

const SRC = readFileSync(join(PUBLIC_DIR, "assets/js/live-view.js"), "utf8");

/** Minimal UI stub: enough for the model's formatting calls. */
function uiStub() {
	return {
		...barHelpers(),
		fmtInt: (v: unknown) => (v === null || v === undefined ? "—" : String(v)),
		fmtMoney: (v: unknown) => `£${v}`,
		fmtTok: (v: unknown) => `${v}t`,
		fmtCost: (v: unknown) => `$${v}`,
		// Faithful to common.js: unknown pricing must read as "unknown", not "$0".
		fmtCostKnown: (v: unknown, known?: boolean) => (known === false ? "unknown" : `$${v}`),
		fmtDuration: (v: unknown) => `${v}ms`,
		fmtAgo: (v: unknown) => `${v}ago`,
		fmtClock: (v: unknown) => `c${v}`,
		fmtPct: (v: number, d?: number) => `${(v * 100).toFixed(d ?? 1)}%`,
		fmtGameDate: (v: unknown) => String(v),
		esc: (v: unknown) => String(v),
		// The page's own vocabulary: translated by id (common.js `term`).
		// The stub returns the **id** so a test can see *which* term was
		// looked up (the real page returns the wording for the current
		// language). The English fallback is kept as a second element.
		term: (id: string, fallback: string) => `[${id}] ${fallback}`,
		pickColor: (_i: number) => "#5ac8fa",
		categoryOf: (k: unknown) => (k === "date" ? "time" : "other"),
		categoryLabel: (c: unknown) => String(c),
		categoryClass: (c: unknown) => `t-${c}`,
		categoryCounts: (evs: { kind?: unknown }[] | undefined) => {
			const counts: Record<string, number> = {};
			let total = 0;
			for (const e of evs ?? []) {
				const c = e.kind === "date" ? "time" : "other";
				counts[c] = (counts[c] || 0) + 1;
				total++;
			}
			return { counts, total, order: Object.keys(counts) };
		},
		eventMatches: (e: { kind?: unknown }, q: string) => !q || String(e.kind).includes(q),
		briefOf: (e: { kind?: unknown }) => `brief(${e.kind})`,
	};
}

interface RouteRow {
	_job: number;
	_vehicles: number;
	_waiting: number;
	_income: number | null;
	_profit: number | null;
	idle: boolean;
	income: string;
	incomeHint?: string;
	profit: string;
	profitHint?: string;
	endpoints: string;
	endpointsHint?: string;
	/** F3：这条线运的货（GS 自报）；"—" = 未计量。 */
	cargo: string;
	cargoHint?: string;
	/** F3：这条线是不是货运线（cargo 既不是 PASS 也不是缺省）。 */
	freight: boolean;
	/** 货运 F4（A5）：这条线运了多少（推导值）；"not attributable" = 归不出来。 */
	delivered: string;
	deliveredHint?: string;
	_delivered: number | null;
	key: string;
}

/**
 * One bar: the value, its share of the column's scale, and whether it is a
 * **real zero** (a real zero paints no minimum-width dot).
 */
interface Bar {
	value: number;
	ratio: number;
	sign?: number;
	nonZero: boolean;
}

interface LiveModel {
	/** P1-3：FLEET 分解（服务端 wire 字段）。 */
	fleet?: { companyTotal: number | null; owned: number; inDepot: number | null; onRoad: number | null; unattributed: number | null } | null;
	fleetAttributionRows(): { k: string; v: string; note: string }[];
	// state
	companies: Record<string, unknown>;
	recent: { kind?: string; ts?: number; payload?: { raw?: number; year?: number; month?: number; day?: number } }[];
	telemetry: unknown;
	steps: unknown[];
	thinking: unknown[];
	stages: unknown[];
	run: unknown;
	runControl: boolean;
	date: unknown;
	evSearch: string;
	evHidden: Set<string>;
	cashMetric: string;
	tokenMetric: string;
	stepFilter: string;
	// derivations
	primaryCompany(): Record<string, unknown>;
	primaryHistory(): Record<string, unknown>[];
	sparkSeries(metric?: string): number[];
	companyValueKnown(raw: unknown): boolean;
	hasSpark(metric?: string): boolean;
	sparkSpecs(): ({ data: number[] } | null)[];
	resultKpis(): { k: string; v: string; hint?: string; spark?: string }[];
	costKpis(): { k: string; v: string; hint?: string }[];
	cashSeries(): { name: string; data: number[]; color: string }[];
	cashLabels(): string[];
	tokenSeries(): { name: string; color: string }[];
	tokenItems(): { label: string; values: number[]; sub: string }[];
	visibleSteps(): { kind: string; ok?: boolean }[];
	visibleEvents(): { kind: string }[];
	categoryChips(): { cat: string; label: string; n: number; off: boolean }[];
	notice(): { show: boolean; kind: string; title: string; body: string; canStart: boolean };
	/** 冷启动：没有局、也没有任何读数（审计 A1/A3）。 */
	coldStart(): boolean;
	/** 空态的三步引导（替代一屏破折号）。 */
	startGuide(): {
		show: boolean;
		steps: { n: number; title: string; body: string; action: string; href: string; start: boolean }[];
	};
	/** 会话 id（遥测快照优先；本地 `sessionId` 从来没人写）。 */
	runSessionId(): string | null;
	/** 运行时长（读服务端的 run.startedAt，不是没人赋值的本地字段）。 */
	elapsedText(nowMs?: number): string;
	/** 每 5 s 递增的时钟（时钟驱动 `elapsedText` 的重绘，不靠忙轮询）。 */
	nowTick: number;
	routes: unknown[];
	routesAvailable: boolean;
	routeSortKey: "income" | "job" | "vehicles" | "waiting" | "profit";
	routeSortDir: "asc" | "desc";
	routeRows(): RouteRow[];
	diagnosisRows(payload: unknown): {
		job: number;
		reasonId: string;
		reasonLabel: string;
		detail: string;
		ends: {
			role: string;
			waiting: string;
			waitingVia: string;
			acceptance: string;
			cargoRating: string;
			neighbourRoads: string;
			isRoadStation: string;
			isDriveThrough: string;
		}[];
		errors: string[];
	}[];
	routesSorted(): RouteRow[];
	/* ---- 线路与货物的条形（2026-12-09 用户审计） ---- */
	routeBars(): { key: string; job: number; delivered: Bar | null; waiting: Bar | null; income: Bar | null }[];
	barFor(job: number, kind: "delivered" | "waiting" | "income"): Bar | null;
	barPct(job: number, kind: "delivered" | "waiting" | "income", negative?: boolean): number;
	barTitle(job: number, kind: "delivered" | "waiting" | "income"): string;
	barFillClass(job: number, kind: "delivered" | "waiting" | "income"): string;
	cargoBars(): { key: string; produced: Bar | null; transported: Bar | null }[];
	cargoBar(key: string, kind: "produced" | "transported"): Bar | null;
	cargoBarPct(key: string, kind: "produced" | "transported"): number;
	cargoBarTitle(key: string, kind: "produced" | "transported"): string;
	cargoBarFillClass(key: string, kind: "produced" | "transported"): string;
	ownCargoBars(): { key: string; amount: Bar | null }[];
	townBars(): { key: string; population: Bar | null }[];
	townBar(key: string | number): Bar | null;
	townBarPct(key: string | number): number;
	townBarTitle(key: string | number): string;
	townBarFillClass(key: string | number): string;
	industryBars(): { key: string; produced: Bar | null; transported: Bar | null }[];
	industryBar(key: string, kind: "produced" | "transported"): Bar | null;
	industryBarPct(key: string, kind: "produced" | "transported"): number;
	industryBarTitle(key: string, kind: "produced" | "transported"): string;
	industryBarFillClass(key: string, kind: "produced" | "transported"): string;
	ownCargoBar(key: string): Bar | null;
	ownCargoBarPct(key: string): number;
	ownCargoBarTitle(key: string): string;
	ownCargoBarFillClass(key: string): string;
	routesSummary(): {
		available: boolean;
		count: number;
		running: number;
		vehicles: number;
		waiting: number;
		vehiclesDeduplicated?: boolean;
		waitingDeduplicated?: boolean;
		stops?: number;
	};
	/** 数据新鲜度（连接活着 ≠ 数据在流）。 */
	lastFrameAt: number | null;
	link: string;
	dataAge(nowMs?: number): { text: string; tone: string };
	routesNote(): string;
	/** 城镇（Bridge GS 取样：人口前 10） */
	townsRows(): { key: string; id: unknown; name: string; population: string; at: string; _population: number }[];
	/** 城镇 id → 名字（缺失回退 `#id`，不编造） */
	townName(id: number | unknown): string;
	townsSummary(): { available: boolean; shown: number; total: number | null; shownPopulation: number | null };
	townsNote(): string;
	townsEmpty(): string;
	townsSampleNote(): string;
	/** 抽屉空态文案（fleet 与 routes 是两个不同的问题） */
	drawerEmptyText(): string;
	/** 产业/货种/公司口径（P1+P2） */
	industries: { id?: unknown; cargo?: unknown; name?: unknown; produced?: unknown; transported?: unknown; stock?: unknown }[];
	industriesTotal: unknown;
	cargoTotals: { label?: unknown; produced?: unknown; transported?: unknown }[];
	industryAvailable: boolean;
	companyCargo: { byCargo?: { label?: string; amount?: number }[]; quarterDelivered?: number | null; monitored?: { cargoes: number; destinations: number } | null; gaps?: { dropped: number; error?: string } | null } | null;
	companyCargoAvailable: boolean;
	cargoName(label: unknown): string;
	cargoSharePct(produced: unknown, transported: unknown): number | null;
	cargoRows(): { key: string; label: string; name: string; produced: string; transported: string; share: string; shareHint: string }[];
	industryRows(): { key: string; id: unknown; name: string; cargo: string; produced: string; transported: string; stock: string }[];
	industrySampleNote(): string;
	industryNote(): string;
	industryEmpty(): string;
	ownCargoRows(): { key: string; name: string; label: string; amount: string }[];
	ownCargoNote(): string;
	ownQuarterText(): string;
	ownDeliveredTotal(): string;
	/** 可视化的数据源（2026-09-25） */
	worldRate(nowMs?: number): { advancing: boolean; daysPerMin: number | null; lastAt: number | null; samples: number };
	fleetMix(): {
		vehicles: { parts: { label: string; n: number; pct: number | null }[]; total: number };
		stations: { parts: { label: string; n: number; pct: number | null }[]; total: number };
		companies: number;
	};
	performance(): { last: number | null; prev: number | null; delta: number | null; max: number; known: boolean };
	runHealth(nowMs?: number): {
		state: string;
		tiles: { k: string; v: string; state: string; hint: string }[];
		action: string;
		rate: { advancing: boolean; daysPerMin: number | null };
	};
	channelAlive(nowMs?: number): boolean;
	healthTiles(): { k: string; v: string; state: string; hint: string }[];
	worldAdvancing(nowMs?: number): boolean;
	mixRows(): { k: string; total: number; parts: { label: string; n: number; pct: number | null; color: string }[] }[];
	drawerShowsRoutes(): boolean;
	drawerRouteRows(): RouteRow[];
	controlNote(nowMs?: number): string;
	silenceReason(): string | null;
	stalled(nowMs?: number): boolean;
	nowSummary(): { state: string; brain: string; lastDecision: string; intent: string; action: string; toolCalls: string };
	memory: unknown;
	memoryInEffect(): {
		active: boolean;
		lessonsInjected: number;
		strategiesInjected: number;
		lessons: { text: string; outcome: string; confidence: string; evidence: string[] }[];
		strategies: { label: string }[];
		summary: string;
	};
	stageList(): unknown[];
	stageViewsNewestFirst(): { index?: number; image?: string }[];
	// 快照面板的默认上限（2026-09-22 实测：24 张时占整页 57%）
	stageViews: { index?: number; image?: string; gameDate?: string; phase?: string }[];
	stageViewsLimit: number;
	stageViewsExpanded: boolean;
	stageViewsShown(): { index?: number; image?: string; gameDate?: string; phase?: string }[];
	stageViewsHiddenCount(): number;
	/** 图表高度取自**视口高度**（不取自宽度——宽度会与滚动条形成闭环）。 */
	chartHeight(preferred?: number): number;
	// 时间线的默认上限（同一族：阶段总结随运行无限增长）
	stagesLimit: number;
	stagesExpanded: boolean;
	stagesShown(): unknown[];
	stagesHiddenCount(): number;
	companiesEmpty(): boolean;
	companyCards(): { id: string; name: string; isAi: boolean; neg: boolean; money: string; value: string; fleet: string }[];
	toggleCategorySet(cat: string): Set<string>;
	// New: action surface (AB-1 dashboard mirror)
	actionCatalog: unknown;
	actionSurface(): {
		actions: { name: string; effect: string; effectLabel: string; badgeClass: string; gateKey: string | null; gateReason: string; key: string }[];
		total: number;
		writes: number;
		conditional: number;
		summary: string;
	} | null;
	/** 暂停归因（snapshot.control） */
	control: { pausedByAgent?: boolean; agentPausedAt?: number | null } | null;
	/** 城镇样本（Bridge GS：人口前 10） */
	towns: { id?: unknown; name?: unknown; population?: unknown; x?: unknown; y?: unknown }[];
	townsTotal: unknown;
	townsAvailable: boolean;
}

/** The LiveView module itself (module-level pure helpers live on it). */
function liveViewModule(): {
	upsertStageView: (l: unknown, x: unknown) => unknown;
	decisionMarkers: (history: unknown, rows: unknown) => { x: number; label: string; turn: number | null }[];
} {
	const sandbox: Record<string, unknown> = { console, JSON, Object, Array, Number, String, Math, Date, Set, Map, Intl };
	sandbox.UI = uiStub();
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	return (sandbox.window as {
		LiveView: {
			upsertStageView: (l: unknown, x: unknown) => unknown;
			decisionMarkers: (history: unknown, rows: unknown) => { x: number; label: string; turn: number | null }[];
		};
	}).LiveView;
}

function load(): { model: LiveModel } {
	const sandbox: Record<string, unknown> = { console, JSON, Object, Array, Number, String, Math, Date, Set, Map, Intl };
	sandbox.UI = uiStub();
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	const factory = (sandbox.window as { LiveView: { create: (seed?: unknown) => LiveModel } }).LiveView;
	return { model: factory.create() };
}

/** A company with economy + history, as the server sends it. */
function company(over: Record<string, unknown> = {}) {
	return {
		info: { name: "AI", isAi: true },
		economy: { money: 298825, loan: 300000, income: -1180, companyValue: 0 },
		stats: { vehicles: 4, stations: 2 },
		history: [
			{ year: 1950, month: 1, money: 100000, loan: 100000, income: 0 },
			{ year: 1950, month: 2, money: 250000, loan: 300000, income: -500 },
			{ year: 1950, month: 3, money: 298825, loan: 300000, income: -1180 },
		],
		...over,
	};
}

const TELEMETRY = {
	sessionId: "s1",
	brain: { kind: "real", provider: "custom", model: "m" },
	activeTurn: 2,
	turns: 3,
	lastActivityAt: 5000,
	totals: { decisions: 3, toolCalls: 4, toolFailures: 1 },
	usage: {
		total: { input: 3000, output: 60, reasoning: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 3075, costTotal: 0.4 },
		byTurn: [
			{ turn: 1, steps: 2, usage: { input: 1000, output: 20, reasoning: 5, cacheRead: 0, totalTokens: 1025, costTotal: 0.1 } },
			{ turn: 2, steps: 1, usage: { input: 2000, output: 40, reasoning: 10, cacheRead: 0, totalTokens: 2050, costTotal: 0.3 } },
		],
		byTool: [{ tool: "build_bus_route", calls: 3, failures: 1, avgDurationMs: 1200 }],
	},
};

describe("决策标记在现金曲线上的位置（纯函数）", () => {
	const hist = [
		{ year: 1950, month: 1, day: 10 },
		{ year: 1950, month: 1, day: 20 },
		{ year: 1950, month: 2, day: 5 },
		{ year: 1950, month: 2, day: 15 },
	];

	it("标在「不晚于该决策的最后一个采样点」上", () => {
		// 决策发生在两次采样之间 ⇒ 诚实的位置是「截至那一刻曲线已经到的那个点」。
		const marks = liveViewModule().decisionMarkers(hist, [{ gameDate: "1950-01-18", trigger: "start", turn: 1 }]);
		expect(marks).toEqual([{ x: 0, label: "start", turn: 1 }]);
		// 晚于最后一点的决策 ⇒ 落在最后一点（曲线还没走到那一步）。
		const late = liveViewModule().decisionMarkers(hist, [{ gameDate: "1950-03-01", trigger: "tick" }]);
		expect(late).toEqual([{ x: 3, label: "tick", turn: null }]);
	});

	it("早于整段历史的决策不画标记（不能画在 x=0，那等于说它发生在开跑前）", () => {
		expect(liveViewModule().decisionMarkers(hist, [{ gameDate: "1949-12-01", trigger: "start" }])).toEqual([]);
	});

	it("没有日期的决策不画标记", () => {
		expect(liveViewModule().decisionMarkers(hist, [{ trigger: "start" }])).toEqual([]);
	});

	it("没有历史或没有决策 ⇒ 没有标记", () => {
		expect(liveViewModule().decisionMarkers([], [{ gameDate: "1950-01-18" }])).toEqual([]);
		expect(liveViewModule().decisionMarkers(hist, [])).toEqual([]);
	});
});

describe("Live view model", () => {
	describe("result vs cost are separate questions", () => {
		it("keeps the outcome KPIs free of cost metrics", () => {
			// "Is the company winning" and "what does it cost" are different
			// questions; mixing them in one strip is what made the page hard to read.
			const { model } = load();
			model.companies = { "0": company() };
			const keys = model.resultKpis().map((k) => k.k);
			expect(keys).toContain("Cash");
			expect(keys).toContain("Income / yr");
			expect(keys).not.toContain("Tokens used");
		});

		it("puts token spend in the cost group with tool calls", () => {
			const { model } = load();
			model.companies = { "0": company() };
			model.telemetry = TELEMETRY;
			const found = model.costKpis();
			expect(found.some((k) => k.k === "Tokens used")).toBe(true);
			expect(found.some((k) => k.k === "Tool calls")).toBe(true);
		});

		it("does not present an unpriced model as a free run", () => {
			// Custom endpoints register zero prices. "$0" would claim the run was
			// free; the truth is that we have no price table for it.
			const { model } = load();
			model.companies = { "0": company() };
			model.telemetry = { ...TELEMETRY, brain: { ...TELEMETRY.brain, costKnown: false } };
			const kpi = model.costKpis().find((k) => k.k === "Tokens used");
			expect(kpi?.hint).toBe("unknown");

			model.telemetry = { ...TELEMETRY, brain: { ...TELEMETRY.brain, costKnown: true } };
			expect(model.costKpis().find((k) => k.k === "Tokens used")?.hint).toContain("$");
		});

		it("reports transport health, and says 'not measured' instead of 'clean'", () => {
			// D6c: a retried call costs the same tokens and produces the same steps as
			// a clean one. If the page cannot tell them apart, "slow and expensive"
			// can only be blamed on the model.
			const { model } = load();
			model.companies = { "0": company() };

			// Old snapshot / bare-Agent backend: no wire data at all.
			model.telemetry = TELEMETRY;
			let wire = model.costKpis().find((k) => k.k === "Wire");
			expect(wire?.v).toBe("not measured");
			expect(wire?.hint).toContain("no wire data");

			// Harness backend, clean run: 0 is a measurement.
			model.telemetry = {
				...TELEMETRY,
				totals: { ...TELEMETRY.totals, retries: 0, faults: 0 },
				recentRuntimeIssues: [],
			};
			wire = model.costKpis().find((k) => k.k === "Wire");
			expect(wire?.v).toBe("clean");
			expect(wire?.hint).toBe("no retries or faults");

			// Harness backend after an injected 503.
			model.telemetry = {
				...TELEMETRY,
				totals: { ...TELEMETRY.totals, retries: 1, faults: 0 },
				recentRuntimeIssues: [{ ts: 1, kind: "retry", message: "attempt 2/4: 503" }],
			};
			wire = model.costKpis().find((k) => k.k === "Wire");
			expect(wire?.v).toBe("1 issue(s)");
			expect(wire?.hint).toContain("attempt 2/4: 503");
		});

		it("shows honest placeholders with no company yet", () => {
			const { model } = load();
			const kpis = model.resultKpis();
			expect(kpis.length).toBeGreaterThan(0);
			for (const k of kpis) expect(k.v, k.k).not.toContain("NaN");
		});
	});

	describe("cash history", () => {
		it("reads the selected metric from each history point", () => {
			const { model } = load();
			model.companies = { "0": company() };
			model.cashMetric = "money";
			expect(model.cashSeries()[0]!.data).toEqual([100000, 250000, 298825]);
			model.cashMetric = "loan";
			expect(model.cashSeries()[0]!.data).toEqual([100000, 300000, 300000]);
		});

		it("labels the axis with game dates, not indices", () => {
			const { model } = load();
			model.companies = { "0": company() };
			expect(model.cashLabels()).toEqual(["1950-01", "1950-02", "1950-03"]);
		});

		it("returns nothing (not NaN) before any company exists", () => {
			const { model } = load();
			expect(model.cashSeries()).toEqual([]);
			expect(model.cashLabels()).toEqual([]);
		});

		it("skips companies with no history so the chart does not show an empty series", () => {
			const { model } = load();
			model.companies = { "0": company(), "1": { info: { name: "B" }, history: [] } };
			expect(model.cashSeries()).toHaveLength(1);
		});
	});

	describe("token composition (stacked bars)", () => {
		it("splits each turn into input/output/cache（**全零序列从图例中剔除**）", () => {
			// 2026-09-23：5.7h 长跑里 `reasoning` 恒为 0，但旧契约仍把它放进图例与堆叠，
			// 占用空间且让真实序列难以分辨。新契约：series 若所有 turn 都为 0，就不出场。
			const { model } = load();
			model.telemetry = TELEMETRY;
			model.tokenMetric = "total";
			const items = model.tokenItems();
			expect(items).toHaveLength(2);
			// fixture 里 reasoning 列恒 0，应被剔除；剩下 [input, output, cache] 三个数值
			expect(items[0]!.values).toEqual([1000, 20, 5]);
			expect(items[0]!.label).toBe("T1");
		});

		it("**全零序列的剔除是可重放的**（2026-09-22 长跑 reasoning 恒 0）", () => {
			const { model } = load();
			model.telemetry = {
				usage: {
					byTurn: [
						{ turn: 1, usage: { input: 100, output: 10, reasoning: 0, cacheRead: 0 } },
						{ turn: 2, usage: { input: 200, output: 20, reasoning: 0, cacheRead: 0 } },
					],
				},
			};
			model.tokenMetric = "total";
			const items = model.tokenItems();
			expect(items[0]!.values).toEqual([100, 10]); // reasoning 0 + cache 0 → 两者都被剔除
		});

		it("switches to a single cost series when asked", () => {
			const { model } = load();
			model.telemetry = TELEMETRY;
			model.tokenMetric = "cost";
			expect(model.tokenSeries()).toHaveLength(1);
			expect(model.tokenItems()[0]!.values).toEqual([0.1]);
		});

		it("never emits NaN when a turn lacks usage", () => {
			// A blank chart with no error is the worst outcome; assert real numbers.
			const { model } = load();
			model.telemetry = { usage: { byTurn: [{ turn: 1 }] } };
			for (const v of model.tokenItems()[0]!.values) {
				expect(Number.isFinite(v)).toBe(true);
			}
		});

		it("has no items before the first turn", () => {
			const { model } = load();
			model.telemetry = { usage: {} };
			expect(model.tokenItems()).toEqual([]);
		});
	});

	describe("steps", () => {
		const STEPS = [
			{ kind: "message", turn: 1 },
			{ kind: "tool", turn: 1, ok: true },
			{ kind: "tool", turn: 2, ok: false },
		];

		it("shows everything by default", () => {
			const { model } = load();
			model.steps = STEPS;
			model.stepFilter = "all";
			expect(model.visibleSteps()).toHaveLength(3);
		});

		it("filters to LLM messages, tools, or failures", () => {
			const { model } = load();
			model.steps = STEPS;
			model.stepFilter = "message";
			expect(model.visibleSteps()).toHaveLength(1);
			model.stepFilter = "tool";
			expect(model.visibleSteps()).toHaveLength(2);
			model.stepFilter = "failed";
			expect(model.visibleSteps()).toHaveLength(1);
		});
	});

	describe("events", () => {
		const EVENTS = [
			{ kind: "date", seq: 1 },
			{ kind: "company_info", seq: 2 },
			{ kind: "date", seq: 3 },
		];

		it("counts categories for the filter chips", () => {
			const { model } = load();
			model.recent = EVENTS;
			const chips = model.categoryChips();
			expect(chips.map((c) => c.cat).sort()).toEqual(["other", "time"]);
			expect(chips.find((c) => c.cat === "time")!.n).toBe(2);
		});

		it("hides a category the user switched off", () => {
			const { model } = load();
			model.recent = EVENTS;
			model.evHidden = new Set(["time"]);
			expect(model.visibleEvents().map((e) => e.kind)).toEqual(["company_info"]);
		});

		it("searches across the brief", () => {
			const { model } = load();
			model.recent = EVENTS;
			model.evSearch = "company";
			expect(model.visibleEvents()).toHaveLength(1);
		});

		it("shows newest first, because this is a 'what just happened' feed", () => {
			const { model } = load();
			model.recent = EVENTS;
			expect(model.visibleEvents()[0]!.kind).toBe("date");
		});

		it("drops the oldest events rather than growing without bound", () => {
			const { model } = load();
			model.recent = Array.from({ length: 400 }, (_, i) => ({ kind: "date", seq: i }));
			expect(model.visibleEvents().length).toBeLessThanOrEqual(160);
		});

		it("marks a hidden category on its chip", () => {
			const { model } = load();
			model.recent = EVENTS;
			model.evHidden = new Set(["time"]);
			expect(model.categoryChips().find((c) => c.cat === "time")!.off).toBe(true);
		});
	});

	describe("notice (the honest empty state)", () => {
		it("says nothing when a real LLM is driving", () => {
			const { model } = load();
			model.telemetry = TELEMETRY;
			expect(model.notice().show).toBe(false);
		});

		it("explains an idle serve-mode page and offers to start", () => {
			// The empty panels are the symptom; this is the explanation.
			const { model } = load();
			model.runControl = true;
			model.run = { state: "idle" };
			const n = model.notice();
			expect(n.show).toBe(true);
			expect(n.title).toMatch(/no run/i);
			expect(n.canStart).toBe(true);
		});

		it("distinguishes 'no LLM' from 'no run'", () => {
			const { model } = load();
			model.runControl = true;
			model.run = { state: "running" };
			model.telemetry = { brain: { kind: "faux" } };
			const n = model.notice();
			expect(n.show).toBe(true);
			expect(n.title).not.toMatch(/no run/i);
			// 文案在 2026-11-01 分成了两种诚实说法（脚本演示 / 纯观察内置 AI），
			// 所以断言看标题+正文的合体，而不是钉死某一句。
			expect(`${n.title} ${n.body}`).toMatch(/observ|scripted/i);
		});

		it("never claims a scripted demo is only observing the built-in AI", () => {
			// `--offline-demo` really does make decisions; they just come from a script.
			// The old body said the panels are empty because nothing drives the game,
			// which was false. The honest reason is "no model was called".
			const { model } = load();
			model.runControl = true;
			model.run = { state: "running" };
			model.telemetry = { brain: { kind: "faux", provider: "faux", model: "faux" } };
			const n = model.notice();
			expect(n.title).toMatch(/scripted demo/i);
			expect(n.body).not.toMatch(/built-in game AI/i);
			expect(n.body).toMatch(/no model|not from a model/i);
		});

		it("surfaces a failed start in full", () => {
			const { model } = load();
			model.runControl = true;
			model.run = { state: "idle", error: "no provider/model configured" };
			const n = model.notice();
			expect(n.kind).toBe("err");
			expect(n.body).toContain("no provider/model configured");
		});

		it("tells the user how to get control when the server has none", () => {
			const { model } = load();
			model.runControl = false;
			const n = model.notice();
			expect(n.show).toBe(true);
			expect(n.canStart).toBe(false);
			// The instruction is rendered as a separate hint line, so assert on
			// everything the user is shown rather than on one field.
			expect(`${n.body} ${(n as { hint?: string }).hint ?? ""}`).toMatch(/--serve/);
		});
	});

	describe("now (the 'what is it doing' summary)", () => {
		it("reports the run state and the brain identity", () => {
			const { model } = load();
			model.runControl = true;
			model.run = { state: "running", mode: "agent" };
			model.telemetry = TELEMETRY;
			const n = model.nowSummary();
			expect(n.state).toBe("running");
			expect(n.brain).toMatch(/real/i);
		});

		it("flags a scripted demo so it is never mistaken for a real model", () => {
			const { model } = load();
			model.telemetry = { brain: { kind: "faux" } };
			expect(model.nowSummary().brain).toMatch(/scripted|not a real/i);
		});

		it("reports how long since the last decision, to expose a stuck agent", () => {
			const { model } = load();
			model.telemetry = { ...TELEMETRY, lastActivityAt: 1000 };
			expect(model.nowSummary().lastDecision).not.toBe("");
		});

		it("shows the latest intent and the latest action", () => {
			const { model } = load();
			model.steps = [
				{ kind: "message", turn: 1, text: "build a line between towns" },
				{ kind: "tool", turn: 1, tool: "build_bus_route", summary: "sent", ok: true },
			];
			const n = model.nowSummary();
			expect(n.intent).toContain("build a line");
			expect(n.action).toContain("build_bus_route");
		});

		it("says so rather than inventing something when there is no activity", () => {
			const { model } = load();
			const n = model.nowSummary();
			expect(n.intent).toMatch(/no .*(decision|activity|step)/i);
			expect(n.action).toBe("—");
		});
	});
});

describe("company cards", () => {
	it("lists every company, including the AI flag", () => {
		const { model } = load();
		model.companies = {
			"0": company(),
			"1": { info: { name: "Human", isAi: false }, economy: { money: 5 }, stats: {} },
		};
		const cards = model.companyCards();
		expect(cards).toHaveLength(2);
		expect(cards[0]!.isAi).toBe(true);
		expect(cards[1]!.isAi).toBe(false);
	});

	it("flags a negative balance so the card can be coloured", () => {
		const { model } = load();
		model.companies = { "0": company({ economy: { money: -5000 } }) };
		expect(model.companyCards()[0]!.neg).toBe(true);
	});

	it("copes with a company that has no info/economy/stats yet", () => {
		const { model } = load();
		model.companies = { "0": {} };
		const card = model.companyCards()[0]!;
		expect(card.name).toContain("Company 0");
		expect(card.money).not.toContain("NaN");
	});

	it("is empty when there is no company", () => {
		const { model } = load();
		expect(model.companyCards()).toEqual([]);
	});
});

describe("live-view: KPI sparkline series", () => {
	// Regression (2026-09-12): the rewrite left <canvas class="kpi-spark"> in the
	// template but dropped the U.paintSparks() call, so Cash and Income simply had
	// no trend line and nothing errored. Separately, hasHistory(metric) ignored its
	// argument and consulted the *selected* cash metric, so "Income / yr" claimed
	// history whenever Cash had any.
	function withHist(history: Record<string, number>[]) {
		const { model } = load();
		model.companies = { "0": company({ history }) } as unknown as Record<string, unknown>;
		return model;
	}

	it("sparkSeries returns the named metric, in order", () => {
		const m = withHist([
			{ money: 10, income: 1 },
			{ money: 20, income: 2 },
			{ money: 30, income: 3 },
		]);
		expect(m.sparkSeries("money")).toEqual([10, 20, 30]);
		expect(m.sparkSeries("income")).toEqual([1, 2, 3]);
	});

	it("sparkSeries drops non-finite points (missing metric must not become NaN)", () => {
		const m = withHist([{ money: 10 }, { money: 20 }, { money: 30 }]);
		expect(m.sparkSeries("income")).toEqual([]);
		expect(m.sparkSeries("money")).toEqual([10, 20, 30]);
	});

	it("sparkSeries tolerates no metric / no company", () => {
		expect(withHist([]).sparkSeries("money")).toEqual([]);
		expect(withHist([]).sparkSeries(undefined)).toEqual([]);
		const { model: empty } = load();
		expect(empty.sparkSeries("money") as unknown as number[]).toEqual([]);
	});

	it("hasSpark needs more than one point", () => {
		expect(withHist([{ money: 1 }]).hasSpark("money")).toBe(false);
		expect(withHist([{ money: 1 }, { money: 2 }]).hasSpark("money")).toBe(true);
	});

	it("hasSpark is per-metric, not per-selected-metric (the old bug)", () => {
		const m = withHist([{ money: 5 }, { money: 6 }]);
		expect(m.hasSpark("money")).toBe(true);
		// Cash has two points; Income has none. The old implementation returned true
		// for both because it looked at cashMetric.
		expect(m.hasSpark("income")).toBe(false);
	});

	it("sparkSpecs aligns to resultKpis order and is null where there is no series", () => {
		const m = withHist([{ money: 1, income: 2 }, { money: 3, income: 4 }]);
		const specs = m.sparkSpecs();
		const kpis = m.resultKpis();
		expect(specs.length).toBe(kpis.length);
		// Tile i and spec i must describe the same KPI - that is the invariant
		// UI.paintSparks relies on when it matches tiles positionally.
		kpis.forEach((k, i) => {
			if (specs[i]) expect(specs[i]!.data.length).toBeGreaterThan(1);
			else expect(k.spark ? m.hasSpark(k.spark) : false).toBe(false);
		});
	});

	it("sparkSpecs has no entry for KPIs without a spark field", () => {
		const m = withHist([{ money: 1, income: 2 }, { money: 3, income: 4 }]);
		const specs = m.sparkSpecs();
		m.resultKpis().forEach((k, i) => {
			if (!k.spark) expect(specs[i]).toBeNull();
		});
	});
});

describe("live-view: stage view upsert (Alpine :key must stay unique)", () => {
	// Regression (2026-09-12): onStage appended blindly, so a re-delivered frame
	// produced TWO entries with the same `index`. `index` is the Alpine x-for :key,
	// and duplicate keys made the stage list render ZERO nodes with no console error.
	function upsert(list: unknown, v: unknown) {
		const fn = liveViewModule().upsertStageView as (
			l: unknown,
			x: unknown,
		) => { index?: number; image?: string }[];
		return fn(list, v);
	}
	const stamp = (i: number, extra: Record<string, unknown> = {}) => ({ index: i, gameDate: "1950-01-01", ...extra });

	it("appends a new index", () => {
		const a = upsert([], stamp(0));
		expect(a).toHaveLength(1);
		const b = upsert(a, stamp(1));
		expect(b.map((x) => x.index)).toEqual([0, 1]);
	});

	it("replaces (not duplicates) a re-delivered index", () => {
		// the exact bug: same frame twice -> two entries, both index 0
		let list = upsert([], stamp(0));
		list = upsert(list, stamp(0));
		expect(list).toHaveLength(1);
		expect(new Set(list.map((x) => x.index)).size).toBe(list.length);
	});

	it("keeps the image when a later frame for the same index lacks it", () => {
		// stageImage frames carry only {index, file}; the body frame may arrive later
		let list = upsert([], stamp(0, { image: "000.png" }));
		list = upsert(list, stamp(0));
		expect(list[0]!.image).toBe("000.png");
	});

	it("lets a later frame supply the image", () => {
		let list = upsert([], stamp(0));
		list = upsert(list, stamp(0, { image: "000.png" }));
		expect(list[0]!.image).toBe("000.png");
	});

	it("never merges different indexes", () => {
		let list = upsert([], stamp(0, { image: "000.png" }));
		list = upsert(list, stamp(1, { image: "001.png" }));
		expect(list.map((x) => x.image)).toEqual(["000.png", "001.png"]);
	});

	it("is idempotent under repeated delivery (the double-listener case)", () => {
		let list: { index?: number }[] = [];
		for (let i = 0; i < 5; i++) list = upsert(list, stamp(3, { image: "003.png" }));
		expect(list).toHaveLength(1);
	});

	it("caps the list at 24 entries", () => {
		let list: { index?: number }[] = [];
		for (let i = 0; i < 40; i++) list = upsert(list, stamp(i));
		expect(list).toHaveLength(24);
		expect(list[list.length - 1]!.index).toBe(39);
	});

	it("ignores junk instead of throwing", () => {
		expect(upsert(undefined, undefined)).toEqual([]);
		expect(upsert([], null)).toEqual([]);
		expect(upsert([stamp(0)], undefined)).toHaveLength(1);
	});

	it("does not mutate the input array", () => {
		const original = [stamp(0)];
		const next = upsert(original, stamp(1));
		expect(original).toHaveLength(1);
		expect(next).toHaveLength(2);
	});
});

describe("live-view: memory in effect (本局被注入了什么)", () => {
	// The snapshot carries what this game was TOLD. The ledger only has a count, and
	// a count cannot tell you whether the intended lesson was the one injected - so
	// the page shows content. This is the surface that makes "is it wired?"
	// answerable by looking, rather than by reading logs.
	function withMemory(mem: unknown) {
		const { model } = load();
		model.memory = mem;
		return model;
	}

	it("没有记忆时明确说'什么都没注入',而不是留空", () => {
		const m = withMemory(null);
		const out = m.memoryInEffect();
		expect(out.active).toBe(false);
		expect(out.summary).toMatch(/nothing/i);
		expect(out.lessons).toEqual([]);
	});

	it("有记忆时给出计数与摘要", () => {
		const out = withMemory({
			lessonsInjected: 2,
			strategiesInjected: 1,
			lessons: [
				{ text: "build near towns", kind: "do", confidence: 0.8, evidence: ["money +1"] },
				{ text: "avoid long routes", kind: "dont", confidence: 0.5, evidence: ["money -1"] },
			],
			strategies: [{ action: "build_bus_route", params: { distance: 24 } }],
		}).memoryInEffect();
		expect(out.active).toBe(true);
		expect(out.lessonsInjected).toBe(2);
		expect(out.strategiesInjected).toBe(1);
		expect(out.lessons).toHaveLength(2);
		expect(out.summary).toContain("2");
	});

	it("保留实测读数与证据(用户要能判断这条经验是否可信)", () => {
		const out = withMemory({
			lessons: [
				{
					text: "routes longer than 200 tiles did not finish inside the horizon",
					outcome: { metric: "construction", before: 0, after: 1 },
					confidence: 0.5,
					evidence: ["road still building at the horizon"],
				},
			],
		}).memoryInEffect();
		// 面板把读数渲染成人读的一行（前端是 JS，无类型；这里锁的是**显示内容**）
		expect(out.lessons[0]!.outcome).toBe("construction 0 → 1");
		expect(out.lessons[0]!.evidence).toEqual(["road still building at the horizon"]);
	});

	it("策略卡渲染成可读的一行(含参数)", () => {
		const out = withMemory({
			strategies: [{ action: "build_bus_route", params: { distance: 24 } }],
		}).memoryInEffect();
		expect(out.strategies[0]!.label).toContain("build_bus_route");
		expect(out.strategies[0]!.label).toContain("distance=24");
	});

	it("计数缺失时回退到实际条目数(不显示 0 却有内容)", () => {
		const out = withMemory({ lessons: [{ text: "a", kind: "do", evidence: ["e"] }] }).memoryInEffect();
		expect(out.lessonsInjected).toBe(1);
		expect(out.active).toBe(true);
	});

	it("容忍垃圾/缺字段(不抛异常,不渲染空条目)", () => {
		const out = withMemory({
			lessons: [{}, null, { text: "  " }, { text: "ok", kind: "do", evidence: [] }],
			strategies: [null, { params: {} }, { action: "build_road" }],
		}).memoryInEffect();
		expect(out.lessons.map((l) => l.text)).toEqual(["ok"]);
		expect(out.strategies.map((s) => s.label)).toEqual(["build_road"]);
	});

	it("非数组字段不会炸掉渲染", () => {
		expect(() => withMemory({ lessons: "nope", strategies: 42 }).memoryInEffect()).not.toThrow();
		expect(withMemory({ lessons: "nope" }).memoryInEffect().lessons).toEqual([]);
	});
});

/**
 * 模板 ↔ 视图模型的交叉守卫（AGENTS §5.2）。
 *
 * 事故类型："静默缺失的 UI"——模板绑定到一个**已不存在的属性**时，
 * 渲染结果是空白/不显示，**控制台零报错**，单测与 lint 都抓不到。
 * R2 把 lesson 的 `kind` 换成 `outcome` 时，模板里还留着 `l.kind`：
 * 若不改，用户会看到一个空的 do/avoid 徽标而没有任何报警。
 * 这条测试把两边钉在一起：模板里对 lesson 用的每个字段，
 * 视图模型都必须真的产出。
 */
describe("live.html: 记忆面板绑定与视图模型一致", () => {
	it("模板对 lesson 绑定的字段都存在于 memoryInEffect() 的输出里", () => {
		const html = readFileSync(join(PUBLIC_DIR, "pages", "live.html"), "utf8");
		const block = html.slice(html.indexOf("mem-list"), html.indexOf("memoryInEffect().strategies"));
		const bound = new Set<string>();
		for (const m of block.matchAll(/\bl\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) bound.add(m[1]!);
		expect(bound.size).toBeGreaterThan(0);

		const { model } = load();
		model.memory = {
			lessons: [
				{
					text: "the route delivered 137 units in 300 game days",
					outcome: { metric: "delivered", before: 0, after: 137 },
					confidence: 0.6,
					evidence: ["delivered 137"],
				},
			],
		};
		const out = model.memoryInEffect();
		const lesson = out.lessons[0]! as unknown as Record<string, unknown>;
		for (const key of bound) {
			expect(Object.prototype.hasOwnProperty.call(lesson, key), `模板绑定了 l.${key}，视图模型必须提供`).toBe(true);
		}
		// 旧的 do/dont 语义不许再出现在模板里（它是指令，不是读数）
		expect(block).not.toMatch(/l\.kind|mem-do|mem-dont/);
	});
});

/**
 * Action surface panel (AB-1 dashboard mirror) — 运营者要能**看到** agent 现在能做什么。
 *
 * 锁的事项：列表必须从 `/api/capabilities` 的形状派生（name/effect/gate），不能凭空写。
 * 写动作、读动作、有门控的动作要分开计数；空目录也要可渲染（不崩）。
 */
describe("live-view: action surface panel", () => {
	// Same shape as /api/capabilities: { actions: [{name, effect, gate}], generatedFrom }.
	function withCatalog(payload: unknown) {
		const { model } = load();
		model.actionCatalog = payload;
		return model;
	}

	it("derives counts from the catalog (read/write/conditional)", () => {
		// Three reads + two writes + one gated tool = the kind of mixed surface a
		// real run exposes (e.g. observe, capabilities, recall are read; build/set
		// are write; recall is gated by memory).
		const m = withCatalog({
			actions: [
				{ name: "observe", effect: "read", gate: null },
				{ name: "estimate_route", effect: "read", gate: null },
				{ name: "capabilities", effect: "read", gate: null },
				{ name: "build_bus_route", effect: "write", gate: null },
				{ name: "set_route_vehicles", effect: "write", gate: null },
				{ name: "recall", effect: "read", gate: { key: "memory", reason: "no memory is available" } },
			],
		});
		const out = m.actionSurface();
		expect(out).not.toBeNull();
		expect(out!.total).toBe(6);
		expect(out!.writes).toBe(2);
		expect(out!.conditional).toBe(1);
		// The summary line is what the panel header renders; do not let it drift.
		expect(out!.summary).toBe("6 action(s) · 2 change game state · 1 conditional");
	});

	it("shows the gate reason for conditional actions (operator must know why)", () => {
		// 不说原因的门控就是隐藏状态——AB-1 的根本动机。
		const m = withCatalog({
			actions: [
				{ name: "inspect_route", effect: "read", gate: { key: "gs_channel", reason: "route economics are not available" } },
			],
		});
		const out = m.actionSurface();
		expect(out!.actions[0]!.gateKey).toBe("gs_channel");
		expect(out!.actions[0]!.gateReason).toMatch(/route economics/);
	});

	it("returns null (not {}) when the catalog is empty/absent so the panel stays hidden", () => {
		// Page contract: server returns 404 when the hook is absent (no LLM brain
		// wired). The panel must not render an empty list pretending to be the
		// surface — that would be a UI lie about capability.
		const m = withCatalog(null);
		expect(m.actionSurface()).toBeNull();

		const m2 = withCatalog({ actions: [] });
		// Empty list is still a valid catalog but renders nothing useful; we
		// surface it as null so the panel stays hidden rather than showing "0
		// actions" (the panel's header line — "N action(s) ..." — would otherwise
		// collide with this empty-list case).
		expect(m2.actionSurface()).toBeNull();
	});

	it("keys items by name so Alpine's :key stays unique", () => {
		// If two rows share a :key, the whole list renders zero nodes (live-view's
		// own stage-view upsert test covers the same invariant for stages). The
		// view model must not produce duplicate keys.
		const m = withCatalog({
			actions: [
				{ name: "observe", effect: "read", gate: null },
				{ name: "build_bus_route", effect: "write", gate: null },
				{ name: "set_pause", effect: "write", gate: null },
			],
		});
		const out = m.actionSurface();
		const keys = out!.actions.map((a) => a.key);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("labels every write action so the badge is human-readable", () => {
		// The badge text is the only thing telling the operator "this changes the
		// game state" — without it, the read/write split is invisible.
		const m = withCatalog({
			actions: [
				{ name: "observe", effect: "read", gate: null },
				{ name: "build_bus_route", effect: "write", gate: null },
				{ name: "retire_route", effect: "write", gate: null },
			],
		});
		const out = m.actionSurface();
		for (const a of out!.actions) {
			expect(a.effectLabel.length).toBeGreaterThan(0);
			expect(a.badgeClass).toMatch(/^tag-(read|write)$/);
		}
		const writes = out!.actions.filter((a) => a.effect === "write");
		for (const w of writes) {
			expect(w.effectLabel).toBe("changes game state");
			expect(w.badgeClass).toBe("tag-write");
		}
	});
});

/**
 * Stage views 的**渲染上限**（2026-09-22 用户实测）。
 *
 * 快照每到一个施工相位就多一张，真机量到 24 张时该面板 **4317px**、占整页 **57%**
 * （整页 7639px ≈ 8.5 屏），而每张缩略图只有 ~310px 宽。数量随运行时长无限增长，
 * 所以默认视图必须有上限——但**上限不是删数据**：展开后必须全给。
 */
describe("stage views 默认只渲染最新若干张", () => {
	function withViews(n: number) {
		const { model } = load();
		model.stageViews = Array.from({ length: n }, (_, i) => ({
			index: i,
			gameDate: "1950-0" + (i + 1),
			phase: "st" + i,
		}));
		return model;
	}

	it("默认只给最新 N 张，且是**最新**的（顺序不能反）", () => {
		const m = withViews(24);
		const shown = m.stageViewsShown();
		expect(shown.length).toBe(m.stageViewsLimit);
		// 最新在前：索引最大的那个必须在第一位
		expect(shown[0]!.index).toBe(23);
		expect(shown.map((v) => v.index)).toEqual([23, 22, 21, 20, 19, 18]);
	});

	it("未显示的张数可被读出（按钮文案要用它）", () => {
		expect(withViews(24).stageViewsHiddenCount()).toBe(24 - 6);
		expect(withViews(3).stageViewsHiddenCount()).toBe(0);
	});

	it("展开后**全部**都给（上限是默认视图，不是删数据）", () => {
		const m = withViews(24);
		m.stageViewsExpanded = true;
		expect(m.stageViewsShown().length).toBe(24);
		expect(m.stageViewsHiddenCount()).toBe(0);
	});

	it("没有快照时返回空数组而不是 null（x-for 不得穿过可空表达式）", () => {
		const { model } = load();
		expect(model.stageViewsShown()).toEqual([]);
	});
});

/**
 * 事件列表的**引用稳定性**（2026-09-22 实测 13,000+ 次 DOM 变更/秒的根因）。
 *
 * `onSnapshot` 每帧赋一个新数组 → Alpine 的 x-for 整表重渲染 → docH 抖动 131px →
 * 滚动锚定把这 131px 原样转嫁成用户的滚动漂移（"页面自己在滚"）。
 * 事件是追加的，所以"长度 + 末尾序号相同"就等价，此时必须**保持同一个引用**。
 */
describe("sameEventList: 等价就不换引用", () => {
	function model() {
		return load().model as unknown as { sameEventList: (a: unknown, b: unknown) => boolean };
	}
	function make(n: number) {
		return Array.from({ length: n }, (_, i) => ({ seq: i + 1, kind: "date", text: "e" + i }));
	}

	it("同样的内容（不同数组实例）判为等价", () => {
		const a = make(3);
		const b = make(3); // 内容一样、实例不同
		expect(a === b).toBe(false);
		expect(model().sameEventList(a, b)).toBe(true);
	});

	it("长度不同就不同", () => {
		expect(model().sameEventList(make(3), make(4))).toBe(false);
	});

	it("末尾事件变了就不同", () => {
		const a = make(3);
		const b = make(3);
		b[2]!.seq = 99;
		expect(model().sameEventList(a, b)).toBe(false);
	});

	it("末尾文本长大了就不同（同一事件在流式增长）", () => {
		const a = make(2);
		const b = make(2);
		b[1]!.text = "e1 plus more";
		expect(model().sameEventList(a, b)).toBe(false);
	});

	it("空数组/非数组不抛错（快照字段缺失是常态）", () => {
		expect(model().sameEventList([], [])).toBe(true);
		expect(model().sameEventList(undefined, [])).toBe(true);
		expect(model().sameEventList(null, make(1))).toBe(false);
	});
});

/**
 * 阶段总结时间线的默认上限（与 Stage views 同一族问题）。
 * 真机量到 46 段 = 2254px，占整页三分之一，而它只是"已经做了什么"的清单。
 */
describe("时间线默认只渲染最新若干段", () => {
	function withStages(n: number) {
		const { model } = load();
		model.stages = Array.from({ length: n }, (_, i) => ({ gameDate: "1950-0" + (i + 1), turn: i, note: "n" + i }));
		return model;
	}

	it("默认给最新 N 段，且最新在前", () => {
		const m = withStages(46);
		const shown = m.stagesShown() as { turn: number }[];
		expect(shown.length).toBe(m.stagesLimit);
		expect(shown[0]!.turn).toBe(45);
	});

	it("未显示段数可读（按钮文案要用）", () => {
		expect(withStages(46).stagesHiddenCount()).toBe(46 - 8);
		expect(withStages(2).stagesHiddenCount()).toBe(0);
	});

	it("展开后全部给（上限不是丢数据）", () => {
		const m = withStages(46);
		m.stagesExpanded = true;
		expect(m.stagesShown().length).toBe(46);
	});

	it("无数据时给空数组（x-for 不得穿过可空表达式）", () => {
		const { model } = load();
		expect(model.stagesShown()).toEqual([]);
	});
});

/**
 * `chartHeight`：**固定高度**，与视口/宽度/内容无关。
 *
 * 为什么改成固定（2026-09-23）：高度一旦参与按需计算，就多一条反馈通道
 * （高度 → 文档高 → 滚动条 → 宽度 → 布局 → 高度）。用户的原话是
 * "难道不应该是固定高度吗"——固定高度让这条通道在结构上不存在。
 */
describe("chartHeight: 固定高度", () => {
	const h = (p?: number) => (load().model as unknown as { chartHeight(p?: number): number }).chartHeight(p);

	it("**不看视口**：同一个 preferred 在任何窗口下都返回同一个值", () => {
		// 旧实现读 window.innerHeight：这条断言就是它的墓碑。
		const values = new Set([h(260), h(260), h(260)]);
		expect([...values]).toEqual([260]);
	});

	it("上下限：不低于 160，不高于 340（无参默认 260；主轴图取 320）", () => {
		expect(h(80)).toBe(160);
		expect(h(600)).toBe(340);
		expect(h(undefined)).toBe(260);
		expect(h(220)).toBe(220);
		expect(h(320)).toBe(320);
	});
});
describe("routeRows / routesSorted / routesNote（仪表盘线路面板）", () => {
	const sampleRoutes = [
		{ job: 103, vehicles: 0, waiting: 0, profitYtd: 0, incomePerDay: null, townA: 4, townB: 20 },
		{ job: 100, vehicles: 6, waiting: 12, profitYtd: 3650, incomePerDay: 18.25, townA: 4, townB: 20 },
		{ job: 101, vehicles: 4, waiting: 11, profitYtd: -1, incomePerDay: null, townA: 4, townB: 20 },
		{ job: 999, vehicles: 3, waiting: 0, profitYtd: 200, incomePerDay: 10 },
	];
	function makeView() { return load().model; }

	it("routeRows：没有车 → idle 标记 + 不可测的诚实说明", () => {
		const v = makeView();
		v.routes = sampleRoutes; v.routesAvailable = true;
		const r = v.routeRows().find((x) => x._job === 103)!;
		expect(r.idle).toBe(true);
		expect(r.income).toBe("—");
		expect(r.incomeHint).toMatch(/no vehicles/);
	});

	it("routeRows：profitYtd = -1 → '—'，不编造亏损", () => {
		const v = makeView();
		v.routes = sampleRoutes; v.routesAvailable = true;
		const r = v.routeRows().find((x) => x._job === 101)!;
		expect(r.profit).toBe("—");
		expect(r.profitHint).toMatch(/not readable/);
	});

	it("routeRows：账本未知的 job → 端点显示 '—'，且给一句说明（**不编造城镇对**）", () => {
		const v = makeView();
		v.routes = sampleRoutes; v.routesAvailable = true;
		const r = v.routeRows().find((x) => x._job === 999)!;
		expect(r.endpoints).toBe("—");
		expect(r.endpointsHint).toMatch(/endpoints unknown/);
	});

	// 货运 F3：线路表要能说清**这条线运的货**（客运线 = PASS，货运线 = COAL…）。
	it("routeRows：cargoCarried → 显示货种；缺席 → '—'（未计量，不是空）", () => {
		const v = makeView();
		v.routes = [
			{ job: 100, vehicles: 6, waiting: 12, profitYtd: 3650, incomePerDay: 18.25, townA: 4, townB: 20, cargoCarried: "PASS" },
			{ job: 101, vehicles: 2, waiting: 30, profitYtd: 900, incomePerDay: 4.5, cargoCarried: "COAL" },
			{ job: 102, vehicles: 1, waiting: 0, profitYtd: 0, incomePerDay: null },
		];
		v.routesAvailable = true;
		const rows = v.routeRows();
		expect(rows.find((r) => r._job === 101)!.cargo).toBe("COAL");
		expect(rows.find((r) => r._job === 101)!.freight).toBe(true);
		expect(rows.find((r) => r._job === 100)!.cargo).toBe("PASS");
		expect(rows.find((r) => r._job === 100)!.freight).toBe(false);
		// GS 没报 ⇒ "—" + 一句说明（不许显示成空字符串，那会被读成"不运货"）。
		const unknown = rows.find((r) => r._job === 102)!;
		expect(unknown.cargo).toBe("—");
		expect(unknown.cargoHint).toMatch(/did not report/);
	});

	it("routeRows（货运 F4 / A5）：货运线显示**产业两端** + 运了多少（推导值）", () => {
		const v = makeView();
		v.routes = [
			{
				job: 1000, vehicles: 2, waiting: 30, profitYtd: 2192, incomePerDay: 12,
				kind: "freight", cargoCarried: "COAL", fromIndustry: 28, toIndustry: 53,
				delivered: 80,
			},
			{
				job: 1001, vehicles: 1, waiting: 0, profitYtd: 0, incomePerDay: null,
				kind: "freight", cargoCarried: "COAL", fromIndustry: 30, toIndustry: 53,
				delivered: null, deliveredReason: "2 routes share COAL at industry 53",
			},
			{ job: 900, vehicles: 6, waiting: 12, profitYtd: 3650, incomePerDay: 18.25, townA: 4, townB: 20, cargoCarried: "PASS" },
		];
		v.routesAvailable = true;
		const rows = v.routeRows();
		const freight = rows.find((r) => r._job === 1000)!;
		expect(freight.endpoints).toBe("industry 28 → 53");
		expect(freight.delivered).toBe("80");
		expect(freight.deliveredHint).toMatch(/derived/);
		// 归不出来 ⇒ 写明白（不是 0）。
		const shared = rows.find((r) => r._job === 1001)!;
		expect(shared.delivered).toBe("not attributable");
		expect(shared.deliveredHint).toMatch(/2 routes share/);
		// 客运线不有产业两端，也没有归因读数 ⇒ “—”。
		const pax = rows.find((r) => r._job === 900)!;
		expect(pax.delivered).toBe("—");
	});

	it("routesSorted：**`null` 永远排最后**（升序也排最后，不是最小值）", () => {
		const v = makeView();
		v.routes = sampleRoutes; v.routesAvailable = true;
		v.routeSortKey = "income"; v.routeSortDir = "asc";
		const jobs = v.routesSorted().map((r) => r._job);
		expect(jobs.slice(-2).sort()).toEqual([101, 103]);
		expect(jobs[0]).toBe(999);
	});

	it("routesNote：routesAvailable=false → 「不可得」提示，**不是**「0 条线路」", () => {
		const v = makeView();
		v.routes = []; v.routesAvailable = false;
		expect(v.routesNote()).toMatch(/unavailable/);
	});

	it("routesNote：可得的空数据 → 「还没建线」，与不可得区分", () => {
		const v = makeView();
		v.routes = []; v.routesAvailable = true;
		expect(v.routesNote()).toMatch(/No routes yet/);
	});
});

describe("controlNote / stalled（页面要说出「为什么不动了」）", () => {
	function makeView() { return load().model; }

	it("pausedBy='agent' → 明确说 agent 自己（set_pause）", () => {
		const v = makeView();
		v.run = { state: "paused", pausedBy: "agent", pausedAt: Date.now() - 5 * 60 * 1000 };
		expect(v.controlNote()).toMatch(/agent itself.*set_pause/i);
	});

	it("pausedBy='dashboard' → 明确说由仪表盘按钮", () => {
		const v = makeView();
		v.run = { state: "paused", pausedBy: "dashboard", pausedAt: Date.now() };
		expect(v.controlNote()).toMatch(/the dashboard/);
	});

	it("running、世界不推进、agent 久无活动、通道仍在 → 停滞告警", () => {
		const v = makeView();
		const old = Date.now() - 20 * 60 * 1000;
		v.run = { state: "running" };
		v.telemetry = { lastActivityAt: old };
		// 通道仍在收数据，但**没有 date 事件**（世界被冻住）——这才是"停滞"的证据。
		v.recent = [
			{ kind: "date", ts: old },
			{ kind: "company_stats", ts: Date.now() - 2_000 },
		];
		expect(v.stalled()).toBe(true);
		expect(v.controlNote()).toMatch(/stalled/i);
	});

	it("没有事件证据时不猜原因（刚重载的页面不闪假告警）", () => {
		const v = makeView();
		v.run = { state: "running" };
		v.telemetry = { lastActivityAt: Date.now() - 20 * 60 * 1000 };
		v.recent = [];
		expect(v.controlNote()).toBe("");
	});

	it("running 且最近有决策 → 不告警", () => {
		const v = makeView();
		v.run = { state: "running" };
		v.telemetry = { lastActivityAt: Date.now() - 30_000 };
		expect(v.stalled()).toBe(false);
		expect(v.controlNote()).toBe("");
	});

	it("paused → 停滞判定不应触发（paused 另有说明）", () => {
		const v = makeView();
		v.run = { state: "paused" };
		v.telemetry = { lastActivityAt: Date.now() - 99 * 60 * 1000 };
		expect(v.stalled()).toBe(false);
	});
});

describe("companyValue 占位值", () => {
	it("占位值 1 / 缺失 → 不显示数字", () => {
		const v = load().model;
		for (const raw of [1, 0, -5, undefined, null, Number.NaN]) {
			expect(v.companyValueKnown(raw), `${raw} 应判为未知`).toBe(false);
		}
	});

	it("真实价值 → 显示", () => {
		const v = load().model;
		expect(v.companyValueKnown(250_000)).toBe(true);
		expect(v.companyValueKnown("1") === false, "字符串 \"1\" 同样是占位值").toBe(true);
	});
});

/**
 * 城镇面板（Bridge GS 取样）。
 *
 * 为什么单独立项（2026-09-25 用户实测）：后端**一直在采**城镇
 * （`bridge-gs/main.nut` 的 `town_list`，`world-state.ts` 的 `TownInfo`），
 * 但 `toWireSnapshot` 从没把它发出去 —— 页面因此永远是空的。
 * 这里锁定"发出来之后怎么显示"，以及两条诚实规则：
 * ① 取样 ≠ 全图（样本量与地图总数分开）；② "读不到" ≠ "零个城镇"。
 */
describe("live-view: towns", () => {
	it("按人口降序渲染，并把样本与全图分开（不说'这些就是全图'）", () => {
		const { model } = load();
		model.townsAvailable = true;
		model.townsTotal = 40;
		model.towns = [
			{ id: 4, population: 700, x: 10, y: 20 },
			{ id: 9, population: 2400, x: 30, y: 40 },
		];
		const rows = model.townsRows();
		expect(rows.map((r) => r.id)).toEqual([9, 4]);
		expect(rows[0]!.at).toBe("30, 40");
		const s = model.townsSummary();
		expect(s.total).toBe(40); // 地图总数
		expect(s.shown).toBe(2); // 只是样本
		expect(s.shownPopulation).toBe(3100);
		expect(model.townsSampleNote()).toContain("largest 2 of 40");
		expect(model.townsSampleNote()).toContain("not the whole map");
	});

	it("townsAvailable=false 是'这个 run 读不到'，不是'地图上没有城镇'", () => {
		const { model } = load();
		model.townsAvailable = false;
		const note = model.townsNote();
		expect(note).not.toBe(""); // 非空 = 面板显示说明而不是空表
		expect(note).toMatch(/Bridge GS|agent mode/);
		// 没有通道时不能把未知总数说成 0
		expect(model.townsSummary().total).toBeNull();
	});

	it("有通道但还没样本时：说明会来，而不是留一张空白表", () => {
		const { model } = load();
		model.townsAvailable = true;
		model.towns = [];
		expect(model.townsNote()).toBe(""); // 表要显示
		expect(model.townsRows()).toEqual([]);
		expect(model.townsSampleNote()).toBe(""); // 半句话不留
		expect(model.townsEmpty()).toMatch(/GS publishes/);
	});

	it("人口缺失时显示 —（而不是 0 —— 那会变成一个假的数字）", () => {
		const { model } = load();
		model.townsAvailable = true;
		model.towns = [{ id: 1, population: undefined, x: 1, y: 2 }];
		expect(model.townsRows()[0]!.population).toBe("—");
	});
});

/**
 * 产业/货种/公司口径的**派生规则**（P1+P2）。
 *
 * 为什么派生放在这里而不是 GS：比率有两种口径（产业口径 = 所有公司 /
 * 公司口径 = 本公司的 monitor 累计）。把它算进管道就等于把口径藏起来；
 * 放在可单测的纯函数里，口径必须显式出现在函数名和 UI 文案上（SPEC §10.99）。
 */
describe("live-view: cargo & industry", () => {
	it("产业口径：share = transported / produced（produced=0 时是 null，不是 0%）", () => {
		const { model } = load();
		model.industryAvailable = true;
		model.cargoTotals = [
			{ label: "COAL", produced: 900, transported: 600 },
			{ label: "PASS", produced: 0, transported: 0 },
		];
		const rows = model.cargoRows();
		expect(rows[0]!.label).toBe("COAL");
		expect(rows[0]!.share).toBe("67%");
		expect(rows[0]!.shareHint).toMatch(/all companies/i);
		expect(rows[1]!.share).toBe("—");
	});

	it("产业表按产量降序，并给出取样说明（largest N of M）", () => {
		const { model } = load();
		model.industryAvailable = true;
		model.industriesTotal = 37;
		model.industries = [
			{ id: 1, cargo: "PASS", name: "Town", produced: 10, transported: 4, stock: null },
			{ id: 2, cargo: "COAL", name: "Coal Mine", produced: 900, transported: 600, stock: 120 },
		];
		const rows = model.industryRows();
		expect(rows.map((r) => r.id)).toEqual([2, 1]);
		expect(rows[0]!.stock).toBe("120");
		expect(rows[1]!.stock).toBe("—");
		expect(model.industrySampleNote()).toContain("largest 2 of 37");
		expect(model.industrySampleNote()).toMatch(/not the whole map|sampled/i);
	});

	it("公司口径：分开呈现，并写明**货运单轴**与被监视的范围（货运 F2）", () => {
		const { model } = load();
		model.companyCargoAvailable = true;
		model.companyCargo = {
			byCargo: [{ label: "COAL", amount: 120 }],
			quarterDelivered: 5000,
			monitored: { cargoes: 3, destinations: 17 },
			gaps: { dropped: 0 },
		};
		expect(model.ownCargoRows()[0]!.amount).toBe("120");
		// 口径必须写出来：是**货运交付到产业**，不是"全部交付"。
		expect(model.ownCargoNote()).toMatch(/freight/i);
		expect(model.ownCargoNote()).toMatch(/3 cargoes monitored at 17 industry destinations/);
		// 测试桩的 fmtInt 不做千分位（生产实现会），所以这里断言数值本身
		expect(model.ownQuarterText()).toContain("5000");
	});

	it("真的丢了增量时必须说「累计是下界」（丢掉的增量不能装作没有）", () => {
		const { model } = load();
		model.companyCargoAvailable = true;
		model.companyCargo = {
			byCargo: [{ label: "COAL", amount: 120 }],
			quarterDelivered: null,
			monitored: { cargoes: 1, destinations: 4 },
			gaps: { dropped: 2 },
		};
		expect(model.ownCargoNote()).toMatch(/lower bound/i);
		expect(model.ownCargoNote()).toMatch(/2 destination\(s\) dropped/);
	});

	it("没有缺口时不许出现「下界」（读失败但没丢东西，不该说少了）", () => {
		const { model } = load();
		model.companyCargoAvailable = true;
		model.companyCargo = {
			byCargo: [{ label: "COAL", amount: 120 }],
			quarterDelivered: null,
			monitored: { cargoes: 1, destinations: 4 },
			gaps: { dropped: 0 },
		};
		expect(model.ownCargoNote()).not.toMatch(/lower bound/i);
	});

	it("货种标签归一化：GS 的定长标签（OIL_）→ 友好名（Oil）", () => {
		const { model } = load();
		expect(model.cargoName("OIL_")).toBe("Oil");
		expect(model.cargoName("PASS")).toBe("Passengers");
		expect(model.cargoName("GOOD")).toBe("Goods");
		// 未知标签原样显示（不编名字）
		expect(model.cargoName("ZZZZ")).toBe("ZZZZ");
	});

	it("本公司交付合计：有数据时求和，未收到时 —（不是 0）", () => {
		const { model } = load();
		model.companyCargoAvailable = true;
		model.companyCargo = { byCargo: [{ label: "PASS", amount: 120 }, { label: "COAL", amount: 30 }], quarterDelivered: 900, monitored: { cargoes: 3, destinations: 1 } };
		expect(model.ownDeliveredTotal()).toBe("150");
		// 有通道但还没交付：0 是真实测量值（不是"未知"）
		model.companyCargo = { byCargo: [], quarterDelivered: 0, monitored: { cargoes: 1, destinations: 1 } };
		expect(model.ownDeliveredTotal()).toBe("0");
		model.companyCargoAvailable = false;
		expect(model.ownDeliveredTotal()).toBe("—");
	});

	it("watch 模式：三个口径都显示读不到，且不给 0", () => {
		const { model } = load();
		model.industryAvailable = false;
		model.companyCargoAvailable = false;
		expect(model.industryNote()).toMatch(/Bridge GS|agent mode/);
		expect(model.cargoRows()).toEqual([]);
		expect(model.industryRows()).toEqual([]);
		expect(model.ownCargoRows()).toEqual([]);
		expect(model.ownQuarterText()).toBe("—");
	});
});

/**
 * 为什么"没有进展"——**按世界的证据**分因，而不是一句通用话（2026-09-25 真机）。
 *
 * 事故：agent 在 turn 22 调 `set_pause` 自己冻结了世界。此后进程活着、心跳正常、
 * company 事件照收，但游戏日期永远不再推进 → 没有决策触发。页面当时只显示
 * "No decision for 1 hour… treat this as stalled" —— **没有说出真正的原因**
 * （是 agent 自己停的），用户无从判断该按 Resume 还是该等模型。
 *
 * 新的判据全部来自**世界事实**（不依赖谁写了 run 状态）：
 * ① `control.pausedByAgent`（快照自带，后端记录）→ "agent 自己停的"
 * ② 最近有没有 `date` 事件（世界是否还在推进）
 * ③ agent 最近有没有 step（模型是否还在忙）
 * 三者组合出**互斥**的原因，且每条都带"该做什么"的下一步。
 */
describe("live-view: 没进展的分因诊断（controlNote）", () => {
	const NOW = 1_000_000_000_000;

	it("agent 自己按了暂停（快照事实）→ 直说是它停的，并给 Resume 下一步", () => {
		const { model } = load();
		model.run = { state: "running", pausedBy: null, pausedAt: null };
		model.control = { pausedByAgent: true, agentPausedAt: NOW - 3_600_000 };
		model.telemetry = { lastActivityAt: NOW - 3_600_000, steps: [] };
		model.recent = [];
		const note = model.controlNote(NOW);
		expect(note).toMatch(/agent/i);
		expect(note).toMatch(/paused|pause/i);
		expect(note).toMatch(/resume/i);
	});

	it("世界不推进但模型刚有活动 → '模型还在这一轮里'，不是停滞", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = { lastActivityAt: NOW - 30_000, steps: [] };
		// 真实现场（2026-09-25 僵尸局）：company 事件仍在每秒到达，但**没有新的 date**
		model.recent = [
			{ kind: "date", ts: NOW - 3_600_000 },
			{ kind: "company_stats", ts: NOW - 2_000 },
		];
		const note = model.controlNote(NOW);
		expect(note).toMatch(/still inside a turn|thinking|还在这一轮/i);
		expect(note).toMatch(/not stalled/i); // 明确否定，而不是含 "stalled" 字样
	});

	it("世界不推进且模型也无活动、也没暂停 → 真的停滞，并说明下一步", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = { lastActivityAt: NOW - 7_200_000, steps: [] };
		model.recent = [
			{ kind: "date", ts: NOW - 7_200_000 },
			{ kind: "company_stats", ts: NOW - 2_000 },
		];
		const note = model.controlNote(NOW);
		expect(note).toMatch(/stalled|停滞/i);
		expect(note).toMatch(/stop|resume|check/i);
	});

	it("世界仍在推进（最近的 date 事件很新）→ 没有 notice（正常在跑）", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = { lastActivityAt: NOW - 20_000, steps: [] };
		model.recent = [
			{ kind: "date", ts: NOW - 15_000 },
			{ kind: "company_stats", ts: NOW - 10_000 },
		];
		expect(model.controlNote(NOW)).toBe("");
	});

	it("controlNote 的分因依赖世界事实，而不是 run.state 的表面值", () => {
		const { model } = load();
		// supervisor 还说 running，但快照已经记录 agent 暂停了 —— 以快照为准
		model.run = { state: "running" };
		model.control = { pausedByAgent: true, agentPausedAt: NOW - 60_000 };
		model.telemetry = { lastActivityAt: NOW - 60_000, steps: [] };
		model.recent = [];
		expect(model.controlNote(NOW)).toMatch(/agent/i);
	});
});

/**
 * 可视化背后的纯计算（2026-09-25）。
 *
 * 原则（同 SPEC §10.99 的诚实规则）：**比率与构成都在可单测的纯函数里算**，
 * 模板只做呈现；没有证据时给"未知"而不是 0。
 */
describe("live-view: 可视化的数据源（health / 世界速率 / 车队构成）", () => {
	const NOW = 1_000_000_000_000;

	it("worldRate: 用 date 事件算游戏日/分钟，并标出冻结", () => {
		const { model } = load();
		// 3 分钟内推进了 6 个游戏日 ⇒ 2 days/min；最新 date 很新 ⇒ advancing
		model.recent = [
			{ kind: "date", ts: NOW - 180_000, payload: { raw: 100 } },
			{ kind: "date", ts: NOW - 90_000, payload: { raw: 103 } },
			{ kind: "date", ts: NOW - 2_000, payload: { raw: 106 } },
		];
		const r = model.worldRate(NOW);
		expect(r.advancing).toBe(true);
		expect(r.daysPerMin).toBeGreaterThan(1.5);
		expect(r.daysPerMin).toBeLessThan(2.5);
	});

	it("worldRate: 只有 1 个 date 样本时速率是 null（不是 0），且不算在推进", () => {
		const { model } = load();
		model.recent = [{ kind: "date", ts: NOW - 5_000, payload: { raw: 100 } }];
		const r = model.worldRate(NOW);
		expect(r.daysPerMin).toBeNull();
		expect(r.advancing).toBe(true);
	});

	it("worldRate: date 停在很久前 → advancing=false（世界被冻住的证据）", () => {
		const { model } = load();
		model.recent = [
			{ kind: "date", ts: NOW - 3_600_000, payload: { raw: 100 } },
			{ kind: "company_stats", ts: NOW - 2_000 },
		];
		expect(model.worldRate(NOW).advancing).toBe(false);
	});

	it("fleetMix: 车辆/车站按类型给出占比，只列非零类型（0 类型不占条）", () => {
		const { model } = load();
		model.companies = {
			"0": {
				info: { name: "AI" },
				economy: {},
				stats: {
					vehicles: 17, stations: 9,
					breakdown: { train: 0, truck: 2, bus: 15, aircraft: 0, ship: 0 },
					stationBreakdown: { train: 0, truck: 0, bus: 9, aircraft: 0, ship: 0 },
				},
				history: [],
			},
		};
		const m = model.fleetMix();
		expect(m.vehicles.total).toBe(17);
		expect(m.vehicles.parts.map((x) => [x.label, x.n])).toEqual([["Bus", 15], ["Truck", 2]]);
		expect(m.vehicles.parts[0]!.pct).toBe(88);
		expect(m.stations.total).toBe(9);
		expect(m.stations.parts.map((x) => x.label)).toEqual(["Bus"]);
	});

	it("fleetMix: 没有 breakdown 时 parts 为空（不编构成），total 仍如实", () => {
		const { model } = load();
		model.companies = { "0": { info: {}, economy: {}, stats: { vehicles: 3, stations: 1 }, history: [] } };
		const m = model.fleetMix();
		expect(m.vehicles.total).toBe(3);
		expect(m.vehicles.parts).toEqual([]);
	});

	it("performance: 去年 vs 去年前年，给出差值（没有就 null）", () => {
		const { model } = load();
		model.companies = { "0": { info: {}, economy: { performanceLastYear: 128, performancePrevYear: 114 }, stats: {}, history: [] } };
		const p = model.performance();
		expect(p.last).toBe(128);
		expect(p.prev).toBe(114);
		expect(p.delta).toBe(14);
		expect(p.max).toBe(255);
	});

	it("performance: 首个财年之前的 0/1 是**占位值** → 报'尚无评分'，不是 0 分", () => {
		const { model } = load();
		// 第一个财年结束前游戏报占位值：companyValue 是 1（SPEC §10.95），
		// performance 在真机实测里先是 0、随后 1 —— 同一占位族。画成"0 分"是编造事实。
		for (const ph of [0, 1]) {
			model.companies = { "0": { info: {}, economy: { performanceLastYear: ph, performancePrevYear: ph }, stats: {}, history: [] } };
			const p = model.performance();
			expect(p.known, `占位值 ${ph} 不该被当成评分`).toBe(false);
			expect(p.last).toBeNull();
			expect(p.prev).toBeNull();
			expect(p.delta).toBeNull();
		}
	});

	it("performance: 有真实评分时 known=true 且画条", () => {
		const { model } = load();
		model.companies = { "0": { info: {}, economy: { performanceLastYear: 200, performancePrevYear: 190 }, stats: {}, history: [] } };
		expect(model.performance().known).toBe(true);
	});

	it("performance: 经济数据里没有绩效字段 → 全部为 null（不是 0 分）", () => {
		const { model } = load();
		model.companies = { "0": { info: {}, economy: {}, stats: {}, history: [] } };
		const p = model.performance();
		expect(p.last).toBeNull();
		expect(p.prev).toBeNull();
		expect(p.delta).toBeNull();
	});

	it("runHealthTiles: 把为什么不动变成可读瓦片（原因 + 下一步）", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: true, agentPausedAt: NOW - 60_000 };
		model.telemetry = { lastActivityAt: NOW - 60_000, steps: [] };
		model.recent = [{ kind: "company_stats", ts: NOW - 2_000 }];
		const h = model.runHealth(NOW);
		expect(h.state).toBe("blocked");
		expect(h.action).toMatch(/resume/i);
		expect(h.tiles.map((t) => t.k)).toEqual(["World", "Agent", "Game date", "Decisions"]);
	});

	it("runHealthTiles: 决策瓦片显示答案 / 预算，不是 LLM 轮次（12/12 不是 72）", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = {
			...TELEMETRY,
			turns: 72,
			totals: { decisions: 12, toolCalls: 376, toolFailures: 0 },
			action: { budget: 12, answers: 12, failures: 0 },
		};
		model.recent = [{ kind: "date", ts: NOW - 15_000, payload: { raw: 100 } }];
		const h = model.runHealth(NOW);
		const tile = h.tiles.find((t) => t.k === "Decisions")!;
		expect(tile).toBeTruthy();
		expect(tile.v).toBe("12 / 12");
		expect(tile.v).not.toContain("72");
		expect(tile.state).toBe("warn");
	});

	it("runHealthTiles: 正常在跑 → state=ok，且没有行动建议", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = { lastActivityAt: NOW - 20_000, steps: [] };
		model.recent = [
			{ kind: "date", ts: NOW - 15_000, payload: { raw: 100 } },
			{ kind: "company_stats", ts: NOW - 5_000 },
		];
		const h = model.runHealth(NOW);
		expect(h.state).toBe("ok");
		expect(h.action).toBe("");
	});
});

describe("decision budget wording + tool calls in Now", () => {
	it("the spent sentence names the decision budget and where to change it", () => {
		const { model } = load();
		model.telemetry = { ...TELEMETRY, action: { budget: 12, answers: 12, failures: 0 } };
		const note = model.silenceReason();
		expect(note).toMatch(/decision budget/i);
		expect(note).toMatch(/Configure/);
		expect(note).not.toMatch(/action budget/i);
	});

	it("nowSummary reports tool calls (the decision budget is in the health tile)", () => {
		const { model } = load();
		model.telemetry = { ...TELEMETRY, totals: { decisions: 12, toolCalls: 376, toolFailures: 0 } };
		expect(model.nowSummary().toolCalls).toBe("376");
	});
});

/**
 * 车队数必须**跨线路去重**（2026-09-25 用户真机：同屏出现 "25 veh" 与 "129"）。
 *
 * 真机数字：17 条线路 / 9 个车站，站点平均出现在 ~3.8 条线路上；公司只有 25 辆车，
 * 却被报成 129（25 × ~5 同量级）。机制：GS 的每条线路读数是"停在这条线**两端站**上的
 * 车"，而车站服务多条线路 ⇒ 同一辆车被重复计数。有车辆 id 就能去重；等待量按站号去重。
 */
describe("routesSummary：跨线路去重（否则两个车队数互相矛盾）", () => {
	const model = load().model;
	const routes = [
		// 三条线路共用车站 4 / 8：站 4 上的 3 辆车会被三条各数一次
		{ job: 100, townA: 4, townB: 8, vehicles: 5, waiting: 30, vehiclesIds: [11, 12, 13, 14, 15], endsA: 4, endsB: 8, waitA: 20, waitB: 10 },
		{ job: 101, townA: 4, townB: 9, vehicles: 3, waiting: 12, vehiclesIds: [11, 12, 13], endsA: 4, endsB: 9, waitA: 20, waitB: 12 },
		{ job: 102, townA: 12, townB: 8, vehicles: 2, waiting: 40, vehiclesIds: [21, 22], endsA: 12, endsB: 8, waitA: 40, waitB: 10 },
	];

	it("车辆按 id 去重（5+3+2 的声明值其实是 7 辆不同的车）", () => {
		model.routes = routes as never;
		const s = model.routesSummary() as unknown as { vehicles: number; vehiclesDeduplicated: boolean };
		expect(s.vehicles).toBe(7);
		expect(s.vehiclesDeduplicated).toBe(true);
	});

	it("等待人数按**站号**去重（站 4 被两条线各报一次 20，站 8 被两条各报一次 10）", () => {
		model.routes = routes as never;
		const s = model.routesSummary() as unknown as { waiting: number; stops: number; waitingDeduplicated: boolean };
		expect(s.stops).toBe(4); // 4, 8, 9, 12
		expect(s.waiting).toBe(20 + 10 + 12 + 40);
		expect(s.waitingDeduplicated).toBe(true);
	});

	it("同一线路两端是同一个站时只算一次（否则站 4 的等待被自己翻倍）", () => {
		model.routes = [
			{ job: 1, townA: 4, townB: 4, vehicles: 1, waiting: 25, vehiclesIds: [1], endsA: 4, endsB: 4, waitA: 25, waitB: 25 },
		] as never;
		const s = model.routesSummary() as unknown as { waiting: number; stops: number };
		expect(s.stops).toBe(1);
		expect(s.waiting).toBe(25);
	});

	it("旧 GS（没有车辆 id）→ 退回求和，但**明说没去重**（不假装已经修好）", () => {
		model.routes = [{ job: 1, vehicles: 4, waiting: 9 }] as never;
		const s = model.routesSummary() as unknown as { vehicles: number; vehiclesDeduplicated: boolean };
		expect(s.vehicles).toBe(4);
		expect(s.vehiclesDeduplicated).toBe(false);
	});
});

/**
 * 数据新鲜度（2026-09-25 用户："Fleet Detail 不会自动更新"）。
 *
 * 面板"数字没变"有两种可能：世界真的没变（事实），或数据早就没在流（缺陷）。
 * 不把"最后一帧多久前"显示出来，用户只能靠猜 —— 而猜错的方向是"相信页面"。
 */
describe("dataAge：说清数据在不在流", () => {
	const model = load().model;
	const NOW = 1_700_000_000_000;

	it("刚收到帧 → ok，且写明是数据而不是含糊的 live", () => {
		model.lastFrameAt = NOW - 3_000;
		const a = model.dataAge(NOW) as unknown as { text: string; tone: string };
		expect(a.tone).toBe("ok");
		expect(a.text).toMatch(/^data /);
	});

	it("30 秒没帧 → warn（还没到死掉的程度，但该被注意到）", () => {
		model.lastFrameAt = NOW - 30_000;
		expect((model.dataAge(NOW) as unknown as { tone: string }).tone).toBe("warn");
	});

	it("90 秒没帧 → bad，并且直说没有数据 90 秒", () => {
		model.lastFrameAt = NOW - 90_000;
		const a = model.dataAge(NOW) as unknown as { text: string; tone: string };
		expect(a.tone).toBe("bad");
		expect(a.text).toBe("no data for 90s");
	});

	it("一帧都没收到 → 未知（dim），不是 0 秒前", () => {
		model.lastFrameAt = null;
		const a = model.dataAge(NOW) as unknown as { text: string; tone: string };
		expect(a.tone).toBe("dim");
		expect(a.text).not.toMatch(/0s/);
	});
});

/** 口径必须写在界面上：不说清"这是哪一种车数"，两个数字就会继续互相打架。 */
describe("车队口径写在界面上（否则 25 与 129 会继续并存）", () => {
	it("路线摘要说清是线路端点的车（按钮文案），而不是含糊的在线路上", () => {
		const html = readFileSync(join(PUBLIC_DIR, "pages/live.html"), "utf8");
		expect(html).toMatch(/vehicles at line ends/);
		// 旧标题（听上去像车队规模，其实只是"站在端点上的车"）
		expect(html).not.toMatch(/Vehicles on routes/);
		// 未去重时（老 GS）必须明说，不能假装已经修好
		expect(html).toMatch(/not de-duplicated/);
	});

	it("页头有独立的数据新鲜度项（连接活着 ≠ 数据在流）", () => {
		const html = readFileSync(join(PUBLIC_DIR, "pages/live.html"), "utf8");
		expect(html).toMatch(/x-text="dataAge\(\)\.text"/);
	});
});

/** 城镇名（2026-09-26）：`#4 → #8` 看不出是哪两座城，而复盘第一个问题就是“选了哪两座”。 */
describe("线路端点与城镇表显示城镇名（缺失回退 id，不编造）", () => {
	it("townName：有名字用名字；缺失/空白回退 #id；非数字是 —", () => {
		const v = load().model;
		v.towns = [
			{ id: 4, population: 700, x: 1, y: 2, name: "New Badworth" },
			{ id: 9, population: 2400, x: 3, y: 4 },
			{ id: 11, population: 100, x: 5, y: 6, name: "   " },
		];
		expect(v.townName(4)).toBe("New Badworth");
		expect(v.townName(9)).toBe("#9");
		expect(v.townName(11)).toBe("#11");
		expect(v.townName(999)).toBe("#999");
		expect(v.townName("x")).toBe("—");
	});

	it("routeRows：端点显示 `名 → 名`（townA/townB 是城镇 id）", () => {
		const v = load().model;
		v.towns = [
			{ id: 4, population: 700, x: 1, y: 2, name: "Foo" },
			{ id: 20, population: 500, x: 2, y: 2, name: "Bar" },
		];
		v.routes = [{ job: 100, townA: 4, townB: 20, vehicles: 6, waiting: 12, profitYtd: 3650, incomePerDay: 18.25 }];
		v.routesAvailable = true;
		expect(v.routeRows()[0]!.endpoints).toBe("Foo → Bar");
	});

	it("townsRows 带 name；缺失回退 #id（回退值也要可读，不能是空）", () => {
		const v = load().model;
		v.towns = [
			{ id: 4, population: 700, x: 1, y: 2, name: "Foo" },
			{ id: 9, population: 2400, x: 3, y: 4 },
		];
		const rows = v.townsRows();
		expect(rows.find((r) => r.id === 4)!.name).toBe("Foo");
		expect(rows.find((r) => r.id === 9)!.name).toBe("#9");
	});

	it("live.html：城镇表渲染 t.name（算了但没渲染是本页最常见失败）", () => {
		const html = readFileSync(join(PUBLIC_DIR, "pages", "live.html"), "utf8");
		expect(html).toMatch(/x-text="t\.name"/);
	});
});

/** D60：缺失折叠成 0 = 捏造。-1 是「不适用」，必须显示 —，不是「运了 0 吨」。 */
describe("transported 的缺失显示 —（不是 0）", () => {
	it("industry 行：transported=null → '—'", () => {
		const v = load().model;
		v.industries = [{ id: 5, cargo: "COAL", name: "Coal Mine", produced: 900, transported: null, stock: 120 }];
		const row = v.industryRows()[0]!;
		expect(row.transported).toBe("—");
		expect(row.produced).toBe("900"); // 真值不受影响
	});

	it("cargo 行：transported=null → '—'，share 也是 '—'（不是 0%）", () => {
		const v = load().model;
		v.cargoTotals = [{ label: "COAL", produced: 900, transported: null }];
		const row = v.cargoRows()[0]!;
		expect(row.transported).toBe("—");
		expect(row.share).toBe("—");
	});

	it("cargoSharePct：transported 缺失或负 → null（不是 0%）", () => {
		const v = load().model;
		expect(v.cargoSharePct(900, null)).toBeNull();
		expect(v.cargoSharePct(900, -1)).toBeNull();
		expect(v.cargoSharePct(900, undefined)).toBeNull();
		expect(v.cargoSharePct(900, 450)).toBe(50);
	});
});

/**
 * P1-3：FLEET 归因分解的显示层（纯函数）。
 * 数据恒等式在 route-stats.test.ts 锁；这里只锁**渲染语义**：null → "—"（未计量，
 * 不是 0），差额行永远带 note（具名是产品行为），无数据 → 空数组（D45 模板守卫）。
 */
describe("fleetAttributionRows（FLEET 分解显示）", () => {
	it("null 渲染 '—'（未计量 ≠ 0）", () => {
		const { model } = load();
		model.fleet = { companyTotal: null, owned: 2, inDepot: null, onRoad: null, unattributed: null };
		const rows = model.fleetAttributionRows();
		expect(rows.find((r: { k: string }) => r.k === "Company total")!.v).toBe("—");
		expect(rows.find((r: { k: string }) => r.k === "— in depot")!.v).toBe("—");
		expect(rows.find((r: { k: string }) => r.k === "— on the road")!.v).toBe("—");
		expect(rows.find((r: { k: string }) => r.k === "Unattributed")!.v).toBe("—");
	});

	it("有值时正常渲染，差额行带具名 note", () => {
		const { model } = load();
		model.fleet = { companyTotal: 5, owned: 3, inDepot: 1, onRoad: 2, unattributed: 2 };
		const rows = model.fleetAttributionRows();
		expect(rows.find((r: { k: string }) => r.k === "Owned by routes")!.v).toBe("3");
		expect(rows.find((r: { k: string }) => r.k === "— on the road")!.v).toBe("2");
		expect(rows.find((r: { k: string }) => r.k === "— in depot")!.v).toBe("1");
		const gap = rows.find((r: { k: string }) => r.k === "Unattributed")!;
		expect(gap.v).toBe("2");
		expect(gap.note).toContain("named gap");
	});

	it("无数据 → 空数组（模板 x-for 的守卫）", () => {
		const { model } = load();
		model.fleet = null;
		expect(model.fleetAttributionRows()).toEqual([]);
		delete model.fleet;
		expect(model.fleetAttributionRows()).toEqual([]);
	});
});

/** The shared clock for the cold-start / elapsed cases below. */
const NOW = 1_700_000_000_000;

/**
 * 冷启动（2026-11-01 审计 A1/A2/A3）：Run 页在"什么都没发生"时不该铺一屏破折号。
 *
 * 真机证据：serve 模式首页有 8 个 `—` + 一条红色 "WORLD frozen"，用户的第一个印象
 * 是"这里什么都没有/出错了"，而实际状态只是"还没开跑"。页面此时应当回答问题
 * "我现在能做什么"，也就是三步引导；世界状态区在没有数据时**不占版面**。
 */
describe("cold start: the page before anything has happened", () => {
	it("is a cold start when there is no run and nothing measured", () => {
		const { model } = load();
		model.runControl = true;
		model.run = { state: "idle" };
		expect(model.coldStart()).toBe(true);
	});

	it("stops being a cold start once a run is active", () => {
		const { model } = load();
		model.run = { state: "running" };
		expect(model.coldStart()).toBe(false);
	});

	it("stops being a cold start once the world has data", () => {
		// A running game may be attached with no LLM at all (`--watch`): the world
		// facts are real, so the page must show them instead of the guide.
		const { model } = load();
		model.run = { state: "idle" };
		model.companies = { "0": { info: { name: "AI" }, economy: {}, history: [] } };
		expect(model.coldStart()).toBe(false);
	});

	it("stops being a cold start once the agent has produced a turn", () => {
		const { model } = load();
		model.run = { state: "idle" };
		model.telemetry = { turns: 2 };
		expect(model.coldStart()).toBe(false);
	});
});

describe("startGuide: three steps instead of a screen of dashes", () => {
	it("offers exactly three ordered steps", () => {
		const { model } = load();
		model.runControl = true;
		model.run = { state: "idle" };
		const g = model.startGuide();
		expect(g.show).toBe(true);
		expect(g.steps.map((s) => s.n)).toEqual([1, 2, 3]);
		expect(g.steps.map((s) => s.title)).toEqual([
			"Choose the model",
			"Set the limits",
			"Start the run",
		]);
	});

	it("points the first two steps at the configure page and makes the third start the run", () => {
		const { model } = load();
		model.runControl = true;
		model.run = { state: "idle" };
		const [first, second, third] = model.startGuide().steps;
		expect(first?.href).toBe("/configure");
		expect(second?.href).toBe("/configure#run-settings");
		// The last step is the action itself: it carries no link, it is a button.
		expect(third?.start).toBe(true);
		expect(third?.href).toBe("");
		expect(first?.start).toBe(false);
	});

	it("stays hidden while a run is in progress", () => {
		const { model } = load();
		model.runControl = true;
		model.run = { state: "running" };
		expect(model.startGuide().show).toBe(false);
	});

	it("stays hidden when this server cannot start runs (plain --watch)", () => {
		const { model } = load();
		model.runControl = false;
		model.run = { state: "idle" };
		expect(model.startGuide().show).toBe(false);
	});

	it("gives way to the error card after a failed start", () => {
		// The reason the start failed is the only thing worth reading; a guide
		// beside it would bury the message.
		const { model } = load();
		model.runControl = true;
		model.run = { state: "idle", error: "no provider/model configured" };
		expect(model.startGuide().show).toBe(false);
	});
});

/**
 * Elapsed（2026-11-01 实测缺陷）：live.js 的 getter 读 `this.startedAt`，
 * 而**全前端没有任何一处给它赋值** —— 运行中顶栏也永远显示 "—"。
 * 服务端早在 `run.startedAt` 给了开始时间（supervisor.ts:113）。
 */
describe("elapsed: the server's start time, not a field nobody writes", () => {
	it("counts from run.startedAt", () => {
		const { model } = load();
		model.run = { state: "running", startedAt: NOW - 125_000 };
		expect(model.elapsedText(NOW)).toBe(`${125_000}ms`);
	});

	it("falls back to the telemetry snapshot when there is no /api/run (agent / watch mode)", () => {
		// `--agent` and `--watch` run in-process: /api/run is 404 there, but the
		// telemetry snapshot every frame already carries the run's start time.
		const { model } = load();
		model.run = null;
		model.telemetry = { turns: 3, startedAt: NOW - 60_000 };
		expect(model.elapsedText(NOW)).toBe(`${60_000}ms`);
	});

	it("names the session from the telemetry snapshot, not from the dead local field", () => {
		const { model } = load();
		model.telemetry = { sessionId: "1700000000-seed7-abcd" };
		expect(model.runSessionId()).toBe("1700000000-seed7-abcd");
	});

	it("has no session id before the first frame (— rather than a made-up name)", () => {
		const { model } = load();
		expect(model.runSessionId()).toBeNull();
	});

	it("reads as not measured when the server reports no start time", () => {
		const { model } = load();
		model.run = { state: "idle", startedAt: null };
		expect(model.elapsedText(NOW)).toBe("—");
	});

	it("never goes negative when the browser clock is behind", () => {
		const { model } = load();
		model.run = { state: "running", startedAt: NOW + 5_000 };
		expect(model.elapsedText(NOW)).toBe(`${0}ms`);
	});
});

/* ==========================================================================
 * 线路诊断（Issue #113）：**为什么这条线不发货**。
 *
 * 为什么值得单测:
 *   1. 诊断的**理由是服务端的封闭词表** ⇒ 页面按 id 翻，不自己发明措辞。
 *   2. **诊断事实要分端展示**：装货端与卸货端的读数不是一回事（"货在等"
 *      ≠ "这条线能运走它"；"车到了却没卸" ≠ "货没送到"）。
 *   3. 没测到的读数是 "—"，不是 0。
 * ====================================================================== */
describe("diagnosisRows: 线路诊断的理由与事实（Issue #113）", () => {
	it("给出具名理由（按 id 翻）与两端的事实", () => {
		const { model: v } = load();
		const rows = v.diagnosisRows({
			available: true,
			diagnoses: [
				{
					job: 1002,
					reason: "cargo_not_planned_via_this_line",
					detail: "route 1002: the waiting coal is not routed via this line",
				},
			],
			facts: [
				{
					job: 1002,
					cargo: "COAL",
					ends: [
						{ role: "load", waiting: 120, waitingVia: 0, acceptanceAroundTile: 8, cargoRating: 3, stationNeighbourRoads: 2, stationIsRoadStation: true, stationIsDriveThrough: false },
						{ role: "unload", waiting: -1, waitingVia: -1, acceptanceAroundTile: 0, cargoRating: -1, stationNeighbourRoads: 1, stationIsRoadStation: true, stationIsDriveThrough: false },
					],
				},
			],
			errors: ["the game could not read one route"],
		});
		expect(rows).toHaveLength(1);
		const row = rows[0]!;
		expect(row.job).toBe(1002);
		expect(row.reasonId).toBe("cargo_not_planned_via_this_line");
		expect(row.reasonLabel.length).toBeGreaterThan(0);
		expect(row.detail).toContain("coal");
		// 两端分别列事实；缺读数是 "—"
		expect(row.ends.length).toBe(2);
		const loadEnd = row.ends.find((e) => e.role === "load")!;
		expect(loadEnd.waiting).toBe("120");
		expect(loadEnd.acceptance).toBe("8");
		const unload = row.ends.find((e) => e.role === "unload")!;
		expect(unload.acceptance).toBe("0");
		expect(unload.cargoRating).toBe("—");
		expect(row.errors).toEqual(["the game could not read one route"]);
	});

	it("没有诊断时是空表（页面不炸）", () => {
		const { model: v } = load();
		expect(v.diagnosisRows(null)).toEqual([]);
		expect(v.diagnosisRows({ available: true })).toEqual([]);
	});
});

/**
 * 线路的**条形**（每行内嵌的占比条）——纯逻辑，必须可测。
 *
 * 为什么要有条（2026-12-09 用户审计："线路、资源、运输量都是文字、数字，
 * 没有对应的数据可视化"）：一列数字要读者自己在脑子里比大小 ⇒ **图不是图**。
 * ⇒ 每列给一条**同一把尺子**的条：多长 = 多大。
 *
 * 三条纪律（缺一不可）：
 *   ① **每列各自归一化**（交付量的最大值不许影响等待量的条长）——不同量纲
 *      共用一把尺子就是撒谎；
 *   ② **缺读数没有条**（不是长度为 0 的条）：没测到 ≠ 零；
 *   ③ **收入跨零**（正数向右、负数向左）：亏钱的线必须一眼能看见。
 */
describe("线路条形", () => {
	it("每一列**各自**归一化（最大值的条是满格）", () => {
		const { model: v } = load();
		v.routes = [
			{ job: 1, vehicles: 2, waiting: 10, delivered: 100, incomePerDay: 5, townA: 1, townB: 2 },
			{ job: 2, vehicles: 1, waiting: 5, delivered: 40, incomePerDay: -3, townA: 1, townB: 3 },
		];
		const bars = v.routeBars();
		expect(bars).toHaveLength(2);
		// 交付量：100 是满格，40 是 40%。
		expect(bars[0]!.delivered!.ratio).toBe(1);
		expect(bars[1]!.delivered!.ratio).toBeCloseTo(0.4, 6);
		// 等待：这一列的最大是 10 ⇒ 5 是 50%（**不受交付量的最大值影响**）。
		expect(bars[0]!.waiting!.ratio).toBe(1);
		expect(bars[1]!.waiting!.ratio).toBeCloseTo(0.5, 6);
	});

	it("缺读数**没有条**（不是 0 长的条）", () => {
		const { model: v } = load();
		v.routes = [
			{ job: 1, vehicles: 2, waiting: 10, delivered: null, deliveredReason: "not attributable", incomePerDay: 5, townA: 1, townB: 2 },
			{ job: 2, vehicles: 1, waiting: 5, delivered: 40, incomePerDay: -3, townA: 1, townB: 3 },
		];
		const bars = v.routeBars();
		expect(bars[0]!.delivered, "归不出来的那条线没有交付条").toBeNull();
		expect(bars[1]!.delivered!.ratio).toBe(1);
	});

	it("收入**跨零**：正数向右、负数向左，比例按最大绝对值", () => {
		const { model: v } = load();
		v.routes = [
			{ job: 1, vehicles: 2, waiting: 10, delivered: 0, incomePerDay: 6, townA: 1, townB: 2 },
			{ job: 2, vehicles: 1, waiting: 5, delivered: 0, incomePerDay: -3, townA: 1, townB: 3 },
		];
		const bars = v.routeBars();
		expect(bars[0]!.income!.sign).toBe(1);
		expect(bars[0]!.income!.ratio).toBe(1);
		expect(bars[1]!.income!.sign).toBe(-1);
		expect(bars[1]!.income!.ratio).toBeCloseTo(0.5, 6);
	});

	it("收入没测到 ⇒ 没有条（不是 0）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 0, waiting: 0, delivered: 0, incomePerDay: null, townA: 1, townB: 2 }];
		const bars = v.routeBars();
		expect(bars[0]!.income).toBeNull();
	});

	it("没有线路 ⇒ 空数组（页面不炸）", () => {
		const { model: v } = load();
		v.routes = [];
		expect(v.routeBars()).toEqual([]);
	});
});

describe("线路条形的模板入口", () => {
	it("按 job 找到那条线的条；找不到就是 null", () => {
		const { model: v } = load();
		v.routes = [{ job: 7, vehicles: 2, waiting: 10, delivered: 100, incomePerDay: -3, townA: 1, townB: 2 }];
		expect(v.barFor(7, "delivered")!.value).toBe(100);
		expect(v.barFor(99, "delivered")).toBeNull();
	});

	it("收入条**跨零**：负数占左半、正数占右半", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 0, incomePerDay: -8, townA: 1, townB: 2 }];
		// 负数 ⇒ 左半有宽度，右半没有。
		expect(v.barPct(1, "income", true)).toBeGreaterThan(0);
		expect(v.barPct(1, "income", false)).toBe(0);
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 0, incomePerDay: 8, townA: 1, townB: 2 }];
		expect(v.barPct(1, "income", false)).toBeGreaterThan(0);
		expect(v.barPct(1, "income", true)).toBe(0);
	});

	it("非收入列的条是整格（0..100%）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 50, incomePerDay: 1, townA: 1, townB: 2 }];
		expect(v.barPct(1, "delivered")).toBe(100);
		expect(v.barPct(1, "waiting")).toBe(100);
	});

	it("没有条时宽度是 0（模板不画）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: null, incomePerDay: 1, townA: 1, townB: 2 }];
		expect(v.barFor(1, "delivered")).toBeNull();
		expect(v.barPct(1, "delivered")).toBe(0);
	});
});

/**
 * 「Infinity 分钟」是**真的坏读数**，不是排版问题（2026-12-09 真机截图）。
 *
 * 成因：`agentIdleMin` 在**没有任何 agent 活动记录**时是 `Infinity`
 * （`lastAgentActivityAt()` 返回 null ⇒ `Number.isFinite(null)` 为假 ⇒ 取
 * `Infinity`），而"世界在推进但 agent 久无动作"那条文案把
 * `Math.round(Infinity)` 直接印了出来 ⇒ 屏幕上出现 "Infinity min"。
 *
 * 为什么这是**诚实性**问题而不只是丑：那条文案在断言"agent 已经 N 分钟没
 * 动作"——可我们**根本没有活动记录**，N 是无穷大，不是一个观测到的时长。
 * 正确说法是"从这一局开始到现在，agent 还没有留下任何动作记录"。
 */
describe("没有 agent 活动记录时，不许印出 Infinity", () => {
	const NOW = 1_000_000_000_000;

	it("世界在推进 + 从无活动记录 → 文案不出现 Infinity", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		// 没有任何活动：telemetry 没有 lastActivityAt，steps 也是空的。
		model.telemetry = { steps: [] };
		model.recent = [
			{ kind: "date", ts: NOW - 5_000 },
			{ kind: "company_stats", ts: NOW - 2_000 },
		];
		const note = model.controlNote(NOW);
		expect(note).not.toMatch(/Infinity/i);
		expect(note).not.toMatch(/NaN/i);
	});

	it("世界在推进 + 从无活动记录 → 说「没有任何动作记录」，而不是一个时长", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = { steps: [] };
		model.recent = [
			{ kind: "date", ts: NOW - 5_000 },
			{ kind: "company_stats", ts: NOW - 2_000 },
		];
		const note = model.controlNote(NOW);
		expect(note).toMatch(/no (recorded )?(agent )?(activity|actions)/i);
	});

	it("有活动记录时照旧给时长（不被这次修复误伤）", () => {
		const { model } = load();
		model.run = { state: "running" };
		model.control = { pausedByAgent: false, agentPausedAt: null };
		model.telemetry = { lastActivityAt: NOW - 42 * 60_000, steps: [] };
		model.recent = [
			{ kind: "date", ts: NOW - 5_000 },
			{ kind: "company_stats", ts: NOW - 2_000 },
		];
		const note = model.controlNote(NOW);
		expect(note).toMatch(/42/);
		expect(note).not.toMatch(/Infinity/i);
	});
});

/**
 * 条形的 tooltip 必须**按 id 翻**（2026-12-09 用户审计）。
 *
 * 为什么：tooltip 是页面自己的文案（不是服务端散文），所以页面**拥有**它
 * ⇒ 必须走 `term(id, fallback)`，否则中文界面的 tooltip 会是英文
 * （"delivered (scaled to the best line)"）。
 *
 * 为什么不能靠 i18n 的整串匹配：tooltip 里**嵌着数字**（"253 — waiting
 * (scaled to the busiest line)"）⇒ 整串每帧都不同 ⇒ 永远匹配不上 ⇒
 * 必须**在拼句之前**把词翻好（词条是常量词，数字单独拼）。
 */
describe("条形 tooltip 的本地化", () => {
	it("tooltip 的说明来自**词条 id**（不是硬编码英文散文）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 100, incomePerDay: -3, townA: 1, townB: 2 }];
		expect(v.barTitle(1, "waiting")).toContain("[chart.bar.waiting]");
	});

	it("数字**拼在翻好的词后面**（整串匹配永远匹配不上带数字的句子）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 100, incomePerDay: -3, townA: 1, townB: 2 }];
		const title = v.barTitle(1, "waiting");
		expect(title).toContain("10");
		expect(title).toMatch(/^10\s/);
	});

	it("交付量与等待量各有自己的词条（不是同一句）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 100, incomePerDay: -3, townA: 1, townB: 2 }];
		expect(v.barTitle(1, "delivered")).toContain("[chart.bar.delivered]");
		expect(v.barTitle(1, "waiting")).toContain("[chart.bar.waiting]");
	});

	it("收入的词条要说明「中间是 0」（跨零条）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 100, incomePerDay: -3, townA: 1, townB: 2 }];
		expect(v.barTitle(1, "income")).toContain("[chart.bar.income]");
		expect(v.barTitle(1, "income")).toMatch(/zero/i);
	});
});

/**
 * 货物/资源块的条形（2026-12-09 用户审计："资源、运输量……没有对应的
 * 数据可视化"）。
 *
 * **尺子的规则与线路条形不同，而且是有理由的**：线路的三列是**不同单位**
 * （交付量、等待量、每日收入）⇒ 各自归一化（共用一把尺子就是撒谎）；
 * 而货物的**产量与运量是同一个单位（吨）** ⇒ 它们**共用一把尺子**，
 * 于是读者能直接看出「运量比产量还多」（上一月的库存也运走了）——
 * 这在两把尺子下是看不见的。
 *
 * 缺读数仍然**没有条**（没测到 ≠ 零，D60）。
 */
describe("货物条形", () => {
	const cargo = (label: string, produced: number | null, transported: number | null) => ({
		label,
		produced,
		transported,
	});

	it("产量与运量**共用一把尺子**（同单位 ⇒ 可以直接比）", () => {
		const { model: v } = load();
		v.cargoTotals = [cargo("Pass", 100, 40), cargo("Coal", 50, 50)];
		const bars = v.cargoBars();
		// 尺子 = 两列里最大的那个读数（100 吨）。
		expect(bars[0]!.produced!.ratio).toBe(1);
		expect(bars[0]!.transported!.ratio).toBeCloseTo(0.4, 6);
		expect(bars[1]!.produced!.ratio).toBeCloseTo(0.5, 6);
		expect(bars[1]!.transported!.ratio).toBeCloseTo(0.5, 6);
	});

	it("缺读数没有条（不是 0 长的条）", () => {
		const { model: v } = load();
		v.cargoTotals = [cargo("Pass", null, 40), cargo("Coal", 50, 50)];
		const bars = v.cargoBars();
		expect(bars[0]!.produced).toBeNull();
		// 尺子只算**已知**的读数（50 吨是 Coal 的产量）⇒ 40/50 = 0.8。
		expect(bars[0]!.transported!.ratio).toBeCloseTo(0.8, 6);
	});

	it("运量比产量多时，读者**能看出**它更多（同尺子下比值 > 1）", () => {
		const { model: v } = load();
		v.cargoTotals = [cargo("Pass", 50, 100), cargo("Coal", 100, 10)];
		const bars = v.cargoBars();
		expect(bars[0]!.produced!.ratio).toBeCloseTo(0.5, 6);
		expect(bars[0]!.transported!.ratio).toBe(1);
		expect(bars[0]!.transported!.ratio / bars[0]!.produced!.ratio).toBeCloseTo(2, 6);
	});

	it("两列都是 0 ⇒ 没有条（尺子为 0 时不许画满格）", () => {
		const { model: v } = load();
		v.cargoTotals = [cargo("Pass", 0, 0), cargo("Coal", 0, 0)];
		const bars = v.cargoBars();
		expect(bars[0]!.produced!.ratio).toBe(0);
		expect(bars[0]!.transported!.ratio).toBe(0);
	});

	it("没有货物数据 ⇒ 空数组（页面不炸）", () => {
		const { model: v } = load();
		v.cargoTotals = [];
		expect(v.cargoBars()).toEqual([]);
	});
});

/**
 * 真实零**不能画出一个小点**（2026-12-09 真机截图：货物运量全是 0，但条上
 * 出现了绿色小点，看起来像"运了一点"）。
 *
 * 区分两种"没有条"：
 *   - **缺读数** ⇒ 整个条不画（连轨道都没有）；
 *   - **真实零** ⇒ 轨道画出来（读者看到"这一列有尺子"），但**填充为空**。
 */
describe("真实零的条", () => {
	it("零值标出 nonZero=false（模板据此不画那个最小可见点）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 0, delivered: 0, incomePerDay: 0, townA: 1, townB: 2 }];
		const bars = v.routeBars();
		expect(bars[0]!.waiting!.nonZero).toBe(false);
		expect(bars[0]!.delivered!.nonZero).toBe(false);
	});

	it("非零值标出 nonZero=true", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 10, delivered: 5, incomePerDay: -3, townA: 1, townB: 2 }];
		const bars = v.routeBars();
		expect(bars[0]!.waiting!.nonZero).toBe(true);
	});

	it("货物条也一样（运量 0 不等于有一点点）", () => {
		const { model: v } = load();
		v.cargoTotals = [{ label: "COAL", produced: 100, transported: 0 }];
		const bars = v.cargoBars();
		expect(bars[0]!.transported!.nonZero).toBe(false);
		expect(bars[0]!.produced!.nonZero).toBe(true);
	});
});

describe("零值的填充样式", () => {
	it("真实零 ⇒ is-zero（不画最小可见点）", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 0, delivered: 0, incomePerDay: 0, townA: 1, townB: 2 }];
		expect(v.barFillClass(1, "waiting")).toBe("bar-fill is-zero");
	});

	it("非零 ⇒ 普通填充", () => {
		const { model: v } = load();
		v.routes = [{ job: 1, vehicles: 2, waiting: 7, delivered: 0, incomePerDay: 0, townA: 1, townB: 2 }];
		expect(v.barFillClass(1, "waiting")).toBe("bar-fill");
	});

	it("货物条同理", () => {
		const { model: v } = load();
		v.cargoTotals = [{ label: "COAL", produced: 100, transported: 0 }];
		expect(v.cargoBarFillClass("COAL", "transported")).toBe("bar-fill is-zero");
		expect(v.cargoBarFillClass("COAL", "produced")).toBe("bar-fill");
	});
});

/**
 * 「本公司交付的货物」也要有条形（2026-12-09 用户审计：运输量不能只有裸数字）。
 *
 * 口径：本公司**这一局**交付到产业的货物量（`companyCargo.byCargo`）——
 * 与左边的「全图产量/运量」**不是同一个口径**，所以条**不共用**尺子，
 * 也不该并排比较。条只回答一件事：**本公司交付的这些货之间，谁多谁少**。
 */
describe("本公司交付货物的条形", () => {
	it("按交付量给出条（本公司这一局内部比较）", () => {
		const { model: v } = load();
		v.companyCargo = {
			byCargo: [
				{ label: "COAL", amount: 100 },
				{ label: "OIL", amount: 25 },
			],
		};
		const bars = v.ownCargoBars();
		expect(bars[0]!.amount!.ratio).toBe(1);
		expect(bars[1]!.amount!.ratio).toBeCloseTo(0.25, 6);
	});

	it("缺读数没有条；真实零不画最小可见点", () => {
		const { model: v } = load();
		v.companyCargo = { byCargo: [{ label: "COAL", amount: 0 }] };
		const bars = v.ownCargoBars();
		expect(bars[0]!.amount!.nonZero).toBe(false);
	});

	it("没有数据 ⇒ 空数组", () => {
		const { model: v } = load();
		v.companyCargo = null;
		expect(v.ownCargoBars()).toEqual([]);
	});
});

/**
 * 产业明细表的条形（2026-12-09 用户审计：资源不能只有裸数字）。
 *
 * 与货物表的关系：产业明细是**每个产业**一行，货物表是**每种货物**一行 ⇒
 * 两个口径，**不共用尺子**（产业表的尺子只在自己这 12 行里）。
 *
 * 库存（stock）**不给条**：它不是"产量轴上的一个数"，而是另一件事
 * （这个产业手里压着多少货）⇒ 给它一条按产量缩放的条会撒谎。
 */
describe("产业明细的条形", () => {
	const ind = (id: number, produced: number | null, transported: number | null) => ({
		id,
		name: `Industry ${id}`,
		cargo: "COAL",
		produced,
		transported,
		stock: 100,
	});

	it("产量与运量**在产业表内部**共用一把尺子", () => {
		const { model: v } = load();
		v.industries = [ind(1, 100, 40), ind(2, 50, 50)];
		const bars = v.industryBars();
		expect(bars[0]!.produced!.ratio).toBe(1);
		expect(bars[0]!.transported!.ratio).toBeCloseTo(0.4, 6);
		expect(bars[1]!.produced!.ratio).toBeCloseTo(0.5, 6);
	});

	it("按 key 查得到那一行（key 是 id:cargo，不只是 id）", () => {
		const { model: v } = load();
		v.industries = [ind(1, 100, 40)];
		const bars = v.industryBars();
		expect(bars[0]!.key).toBe("1:COAL");
		expect(v.industryBar("1:COAL", "produced")!.ratio).toBe(1);
	});

	it("缺读数没有条（按 key 查，不靠行序）", () => {
		const { model: v } = load();
		v.industries = [ind(1, null, 40), ind(2, 50, 50)];
		expect(v.industryBar("1:COAL", "produced")).toBeNull();
		expect(v.industryBar("2:COAL", "produced")!.ratio).toBe(1);
	});

	it("缺读数排在**最后**（没测到不等于最小）", () => {
		const { model: v } = load();
		v.industries = [ind(1, null, 40), ind(2, 50, 50)];
		const bars = v.industryBars();
		expect(bars[bars.length - 1]!.key).toBe("1:COAL");
	});

	it("没有产业数据 ⇒ 空数组", () => {
		const { model: v } = load();
		v.industries = [];
		expect(v.industryBars()).toEqual([]);
	});
});

/**
 * 城镇人口的条形（2026-12-09 用户审计：二十行裸数字，读者要在脑子里比大小）。
 *
 * 口径：**样本**（地图上人口最多的若干个城镇）⇒ 条只在样本内比较，
 * 不许说"这是整张地图的人口分布"。样本量与总数由 `townsSummary` 给出。
 *
 * 缺读数（人口不是数）⇒ 没有条，且**排在最后**（"没测到"不等于"最小"）。
 */
describe("城镇人口的条形", () => {
	it("人口条按**样本内**的最大值缩放", () => {
		const { model: v } = load();
		v.towns = [
			{ id: 1, name: "A", population: 2558 },
			{ id: 2, name: "B", population: 1000 },
		];
		expect(v.townBar(1)!.ratio).toBe(1);
		expect(v.townBar(2)!.ratio).toBeCloseTo(1000 / 2558, 6);
	});

	it("人口不是数 ⇒ 没有条，且排在最后", () => {
		const { model: v } = load();
		v.towns = [
			{ id: 1, name: "A", population: null },
			{ id: 2, name: "B", population: 1000 },
		];
		expect(v.townBar(1)).toBeNull();
		const rows = v.townsRows();
		expect(rows[rows.length - 1]!.key).toBe("1");
	});

	it("真实零不画最小可见点", () => {
		const { model: v } = load();
		v.towns = [{ id: 1, name: "A", population: 0 }];
		expect(v.townBar(1)!.nonZero).toBe(false);
	});

	it("没有城镇 ⇒ 空数组", () => {
		const { model: v } = load();
		v.towns = [];
		expect(v.townBars()).toEqual([]);
	});
});

/**
 * 样本总人口不许把"未知"当 0 加进去（D60）。
 *
 * 成因：样本里只要有一个城镇的人口没测到，`reduce` 就会把它当 0 ⇒
 * 汇总说"这个样本里共 16,431 人"，而实际上我们不知道其中一部分 ⇒
 * 那是一个**我们自己编出来的**总数。
 *
 * 正确做法：读数不完整 ⇒ 汇总读数就是**未知**（null），不是一个小一点的数。
 */
describe("城镇样本的总人口", () => {
	it("样本里有一个城镇人口未知 ⇒ 总数是**未知**，不是一个更小的数", () => {
		const { model: v } = load();
		v.towns = [
			{ id: 1, name: "A", population: 1000 },
			{ id: 2, name: "B", population: null },
		];
		expect(v.townsSummary().shownPopulation).toBeNull();
	});

	it("全部已知 ⇒ 总数就是它们的和", () => {
		const { model: v } = load();
		v.towns = [
			{ id: 1, name: "A", population: 1000 },
			{ id: 2, name: "B", population: 500 },
		];
		expect(v.townsSummary().shownPopulation).toBe(1500);
	});

	it("没有样本 ⇒ 0（样本里没有城镇，和有一个未知不是一回事）", () => {
		const { model: v } = load();
		v.towns = [];
		expect(v.townsSummary().shownPopulation).toBe(0);
	});
});
