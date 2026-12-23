/**
 * Ambient declarations for the front-end globals.
 *
 * 职责: 让 `tsc --checkJs`（见 `tsconfig.frontend.json`）能检查
 *   `src/web/public/assets/js/*.js`。这些脚本不经过构建链，只靠
 *   `window.UI` / `window.Charts` 通信，此前**完全不被任何类型系统覆盖**。
 *
 * 为什么需要（2026-09-11 事故）: `stackedBars` 的 hover 回调读了
 *   `draw()` 作用域里的 `st`，真实后果是"鼠标悬停 Token Usage 图表时
 *   tooltip 不出来"。这类**未定义标识符**（TS2304）在没有类型检查时
 *   只能靠运行时发现。有了本文件，tsc 会在提交前报出来。
 *
 * 设计取舍:
 *   - 方法签名一律宽松（`any`）：目的是查**名字写错/作用域错误**，
 *     不是给手写 JS 补一套严格类型（那会逼着改运行时代码）。
 *   - 显式列出真实成员而非 `[key: string]: unknown` 索引签名：
 *     索引签名会让 `U.fmtInt2(...)` 静默通过，等于没查。
 * 禁止: 在此写业务逻辑；不要为了迁就类型去改运行时行为。
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Element handle returned by `U.$`. Permissive: pages touch many properties. */
type UiElement = any;

/** The projected verdict card the pages render (the server's shape + words). */
interface VerdictCardView {
	id: string;
	word: string;
	text: string;
	state: string;
	stateWord: string;
	tone: string;
	measure: { id: string; label: string; unit: string } | null;
	value: number | null;
	ci: number[] | null;
	requiredN: number | null;
	requiredUnit: string | null;
	declaredEffect: number | null;
	reasons: { id: string; text: string; count: number | null }[];
}

/** One bar's geometry: the value, its share of the scale, its sign. */
interface UiBarDescriptor {
	value: number;
	ratio: number;
	sign: number;
	nonZero: boolean;
}

interface UiModule {
	// dom
	$(id: string): UiElement;
	esc(v: any): string;
	// format
	fmtInt(v: any): string;
	fmtMoney(v: any): string;
	fmtMoneyAxis(v: any): string;
	fmtTok(v: any): string;
	fmtCost(v: any): string;
	/**
	 * Cost with honesty: `costKnown === false` → "unknown" (the model has no price
	 * table, so 0 means unpriced, not free).
	 */
	fmtCostKnown(v: any, costKnown?: boolean, reason?: string | null): string;
	fmtDuration(v: any): string;
	fmtAgo(v: any): string;
	fmtClock(v: any): string;
	fmtPct(v: any, decimals?: any): string;
	fmtGameDate(v: any): string;
	deltaClass(v: any): string;
	deltaChip(v: any): string;
	// bars — the one geometry for the whole dashboard (common.js).
	/** A bar's description, or null when the reading was not measured. */
	barDescriptor(value: any, max: any): UiBarDescriptor | null;
	/** The bar's width in percent (not signed). */
	barWidth(bar: UiBarDescriptor | null): number;
	/** The width of one side of a signed bar (1 = right, -1 = left). */
	barSignedWidth(bar: UiBarDescriptor | null, side: number): number;
	/** The fill class: no bar for a missing reading, empty track for a real zero. */
	barFillClass(bar: UiBarDescriptor | null): string;
	/**
	 * One point is not a trend: fewer than two comparable points show no
	 * direction (the one implementation of that rule).
	 */
	tooFewToTrend(count: any): boolean;
	/** The x-axis labels for a chart that plots runs (the seed, not the id's tail). */
	runLabels(rows: any[]): string[];
	// i18n
	/** Translate a server-owned term by id; falls back to the server's wording. */
	term(id: string, fallback: string): string;
	/** The unit of a paired metric, by the metric's id. */
	termUnit(metricId: string, fallback: string): string;
	/**
	 * A named exclusion (the server sends `{id, text}`): localized by id.
	 * `null` stays `null` — that means "not excluded", not "no reason".
	 */
	exclusionText(excluded: { id?: string; text?: string } | string | null | undefined): string | null;
	/** Make an Alpine component redraw itself when the language changes. */
	bindLocale(component: any): void;
	/**
	 * Bump the **shared locale counter**: every expression that showed a
	 * localized value re-runs (2026-12-05, D-class audit).
	 *
	 * Why it exists: Alpine re-runs an expression only when a reactive
	 * dependency it read changes. `term()` reads this counter ⇒ any expression
	 * showing a localized word is locale-dependent, with no per-getter
	 * bookkeeping (a getter that forgot `localeTick` used to freeze in the
	 * language of the first paint).
	 */
	bumpLocale(): void;
	/**
	 * The language counter's value — read it to make a lookup depend on the
	 * language (the reactive dependency is the **read** of `.v`).
	 */
	localeTick(): number;
	/**
	 * The **one** verdict card (D165–D167): the server's card projected into
	 * words and numbers (the verdict's word by **id**, the four states, the
	 * named reasons). Returns null when the server sent no card.
	 */
	verdictCard(card: any): VerdictCardView | null;
	/** A card's reading, formatted (null = not measured — never 0). */
	verdictValueText(card: VerdictCardView | null): string;
	/** A card's interval, formatted (null = the rule produces none). */
	verdictCiText(card: VerdictCardView | null): string;
	/** A card's "how much more is needed" line (empty when unknown). */
	verdictNeedText(card: VerdictCardView | null): string;
	/**
	 * The **next step** as a line (empty when there is nothing to do).
	 *
	 * The server sends `{id, count, unit, arm, thenPairs, seeds}`; this turns
	 * them into one localized sentence. The page never recomputes them.
	 */
	nextStepText(step: any): string;
	/** The four states a reading can be in. */
	VERDICT_STATES: string[];
	/**
	 * The English wording of the four states ("not measured", not
	 * `not_measured`): the fallback of a by-id lookup must be a **word**.
	 */
	VERDICT_STATE_WORDS: Record<string, string>;
	// events
	categoryOf(e: any): string;
	categoryClass(c: any): string;
	categoryLabel(c: any): string;
	categoryCounts(events: any): { counts: Record<string, number>; total: number; order: string[] };
	eventMatches(e: any, query: any): boolean;
	briefOf(e: any): string;
	// widgets
	toast(msg: any, kind?: any, ttlMs?: any): void;
	confirmDialog(o: any): Promise<boolean>;
	combobox(root: any, opts: any): any;
	segmented(root: any, opts: any): any;
	kpi(o: any): string;
	paintSparks(root: any, perTile?: any): void;
	/**
	 * Container-local scrolling: never touch an ancestor (the document included),
	 * which `Element.scrollIntoView` does. See the helpers in common.js.
	 */
	scrollToEnd(el: any): boolean;
	keepVisible(container: any, child: any): boolean;
	// prefs
	getPref(key: string, fallback?: any): any;
	setPref(key: string, value: any): void;
	// charts helpers
	PALETTE: string[];
	pickColor(i: number): string;
	utilTotals(items: any): number;
	// infra
	connectWs(handlers: any): any;
	renderNav(active: string): string;
	/**
	 * Added later by alpine-bridge.js, so it is optional: common.js defines the
	 * object without it and pages that load the bridge get it.
	 */
	renderChrome?(): void;
	/** The language switch (EN / 中文), rendered once by the chrome. */
	renderLangSwitch?(header: HTMLElement): void;
}

interface ChartsUtil {
	niceTicks(min: number, max: number, count?: number): number[];
	niceDomain(min: number, max: number, opts?: any): number[];
	scaleLinear(domain: number[], range: number[]): (v: number) => number;
	donutSlices(values: number[], opts?: any): any[];
	fmtCompact(v: any): string;
	niceNum(range: number, round: boolean): number;
	fractionsOf(values: number[]): number[];
	stackTotals(items: any, seriesCount: number): any;
	zeroBasedDomain(max: number, count?: number): number[];
}

interface ChartsModule {
	line(canvas: any, cfg: any): void;
	bars(canvas: any, cfg: any): void;
	stackedBars(canvas: any, cfg: any): void;
	/** Stacked AREA: composition over turns, drawn as contiguous bands. */
	stackedArea(canvas: any, cfg: any): void;
	donut(canvas: any, cfg: any): void;
	sparkline(canvas: any, data: number[], cfg?: any): void;
	stageMap(canvas: any, view: any): void;
	destroy(canvas: any): void;
	util: ChartsUtil;
}

interface Window {
	UI: UiModule;
	Charts: ChartsModule;
	[key: string]: any;
}
