/**
 * Unit tests — Dashboard overhaul (#129, #130, #131).
 *
 * 职责: 用纯单测锁定 2026-12-26 真机 Retina 审查发现的 P0–P3 修复与结构契约：
 *   - #129: WS snapshot 不因 2MB 背压丢弃 telemetry、Live 消费嵌入 telemetry、
 *           Run 页三态（cold_start / active / finished_review）不误报死机或重叠引导、
 *           companyValue 多年负权益提示、latestPhase 不在括号内截断、costCacheStrip 读 costTotal、
 *           Replay 单步成本遵守 costKnown、Growth 零样本无假置信区间、i18n 修复 Reason/not recorded。
 *   - #130: 四页顶栏统一右锚点、History 顶部双子视图切换（Runs & Replay / Evolution & Memory）、
 *           Replay 含 Operating/day、Configure 去重顶部条并支持默认值内联提示、
 *           Compare 低样本自适应收敛。
 *   - #131: 缩放控件移出绘图区避免遮挡点、Hero 图支持零基线与 Operating Profit / Delivered、
 *           低样本图表不拉满全宽空折线图、暗色表面层级与中文字体栈。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { growthVerdictCard } from "../../src/evolution/verdict.js";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

function loadBrowserScripts(files: string[]) {
	const ctx: Record<string, unknown> = {
		window: {} as Record<string, unknown>,
		console,
		Intl,
		Date,
		Math,
		Number,
		String,
		Boolean,
		Array,
		Object,
		Map,
		Set,
		JSON,
		RegExp,
		Error,
		setTimeout,
		clearTimeout,
		document: {
			documentElement: { setAttribute() {}, getAttribute() { return null; } },
			body: { childNodes: [] },
			getElementById() { return null; },
			querySelector() { return null; },
			querySelectorAll() { return []; },
			addEventListener() {},
		},
		localStorage: { getItem() { return null; }, setItem() {} },
	};
	(ctx.window as Record<string, unknown>).window = ctx.window;
	vm.createContext(ctx);
	for (const rel of files) {
		vm.runInContext(read(rel), ctx, { filename: rel });
	}
	return ctx.window as Record<string, Record<string, unknown>>;
}

describe("P0 (#129): WS telemetry delivery, Run lifecycle, cost honesty & i18n", () => {
	it("server raises WS buffer ceiling and avoids sending duplicate telemetry when snapshot embeds it", () => {
		const src = read("src/web/server.ts");
		expect(src).toMatch(/MAX_WS_BUFFERED_BYTES\s*=\s*8\s*\*\s*1024\s*\*\s*1024/);
		expect(src).toMatch(/hasEmbeddedTelemetry|snapshotHasTelemetry/);
	});

	it("live.js consumes embedded s.telemetry and s.sessionId from onSnapshot", () => {
		const src = read("src/web/public/assets/js/live.js");
		const start = src.indexOf("onSnapshot:");
		const end = src.indexOf("onEvent:", start);
		const block = src.slice(start, end);
		expect(block).toContain("s.telemetry");
		expect(block).toContain("applyTelemetry");
		expect(block).toContain("s.sessionId");
	});

	it("LiveView distinguishes finished_review from cold_start and avoids false frozen alarms", () => {
		const win = loadBrowserScripts([
			"src/web/public/assets/js/terms.js",
			"src/web/public/assets/js/locales.js",
			"src/web/public/assets/js/i18n.js",
			"src/web/public/assets/js/common.js",
			"src/web/public/assets/js/live-view.js",
		]);
		const liveView = win.LiveView as { create: () => Record<string, unknown> };
		const m = liveView.create() as Record<string, unknown> & {
			runControl: boolean;
			run: Record<string, unknown>;
			companies: Record<string, unknown>;
			date: Record<string, unknown>;
			recent: Array<Record<string, unknown>>;
			coldStart: () => boolean;
			finishedReview: () => boolean;
			startGuide: () => { show: boolean };
			controlNote: (now: number) => string;
			runHealth: (now: number) => { state: string; tiles: Array<{ k: string; v: string; state: string }> };
		};
		m.runControl = true;
		m.run = { state: "idle", endReason: "completed" };
		m.date = { year: 1956, month: 1, day: 15 };
		m.companies = { "0": { info: { id: 0, inauguratedYear: 1950 }, economy: { money: -2067, companyValue: 1, loan: 300000 }, stats: { vehicles: 10, stations: 18 }, history: [] } };
		m.recent = [{ seq: 1, kind: "date", ts: 1000, payload: { year: 1956, month: 1, day: 15 } }];

		expect(m.coldStart()).toBe(false);
		expect(m.finishedReview()).toBe(true);
		expect(m.startGuide().show).toBe(false);
		expect(m.controlNote(Date.now())).toBe("");
		const health = m.runHealth(Date.now());
		expect(health.tiles[0]?.state).not.toBe("bad");
		expect(health.tiles[0]?.v).not.toBe("frozen");
		expect(health.tiles[2]?.state).not.toBe("bad");
	});

	it("LiveView formats costCacheStrip from u.costTotal and explains post-year-1 companyValue=1 honestly", () => {
		const win = loadBrowserScripts([
			"src/web/public/assets/js/terms.js",
			"src/web/public/assets/js/locales.js",
			"src/web/public/assets/js/i18n.js",
			"src/web/public/assets/js/common.js",
			"src/web/public/assets/js/live-view.js",
		]);
		const liveView = win.LiveView as {
			create: () => Record<string, unknown>;
			formatPhaseLabel?: (raw: string) => string;
		};
		const m = liveView.create() as Record<string, unknown> & {
			telemetry: Record<string, unknown>;
			date: Record<string, unknown>;
			companies: Record<string, unknown>;
			costCacheStrip: () => Array<{ k: string; v: string; h: string }>;
			resultKpis: () => Array<{ k: string; v: string; hint?: string }>;
		};
		m.telemetry = {
			brain: { kind: "real", costKnown: false },
			totals: { retries: 1, faults: 2 },
			usage: { total: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, totalTokens: 4200, costTotal: 0 } },
		};
		const strip = m.costCacheStrip();
		const costItem = strip.find((c) => c.k === "Cost");
		expect(costItem?.v).toContain("unknown");
		expect(costItem?.v).not.toBe("$0");
		const cacheItem = strip.find((c) => c.k === "Cache hit");
		expect(cacheItem?.v).toBe("75%");

		m.date = { year: 1956, month: 1, day: 15 };
		m.companies = { "0": { info: { inauguratedYear: 1950 }, economy: { money: -2067, companyValue: 1, loan: 300000 }, stats: {}, history: [] } };
		const valTile = m.resultKpis().find((k) => k.k === "Value (last yr)");
		expect(valTile?.hint).not.toContain("first year");
		expect(valTile?.hint).toMatch(/equity|negative|minimal/i);

		expect(typeof liveView.formatPhaseLabel).toBe("function");
		const phase = liveView.formatPhaseLabel!("1955-12-28: 13 decisions, 189 tool calls (13 failed, 13 refused), 24437 events, 5,697,997 tokens");
		expect(phase).not.toContain("(13 failed,");
		expect(phase).toContain("13 decisions");
	});

	it("growthVerdictCard does not claim an interval includes 0 when ci is null", () => {
		const card = growthVerdictCard({
			verdict: "not determinable",
			slope: null,
			ci: null,
			cv: null,
			requiredN: 3,
			declaredEffect: 0.2,
		});
		expect(card.text).not.toContain("interval includes 0");
		expect(card.text).not.toContain("=>");
	});

	it("Sessions Replay uses run-level costKnown fallback for individual step cost", () => {
		const js = read("src/web/public/assets/js/sessions.js");
		const html = read("src/web/public/pages/sessions.html");
		expect(js).toContain("stepCostText(");
		expect(html).toContain("stepCostText(s)");
	});

	it("fixes i18n mistranslation of Reason and stops '{0} recorded' from corrupting 'not recorded'", () => {
		const locales = read("src/web/public/assets/js/locales.js");
		expect(locales).toMatch(/"Reason":\s*"原因"/);
		expect(locales).toMatch(/"not recorded":\s*"未记录"/);
	});
});

describe("P1 (#130): Four-page IA and workflow clarity", () => {
	it("History page adds top segmented sub-view tabs defaulting to Runs & Replay", () => {
		const html = read("src/web/public/pages/sessions.html");
		const view = read("src/web/public/assets/js/sessions-view.js");
		expect(html).toContain("historyTab");
		expect(view).toContain("historyTab");
		expect(html).toContain("Runs &amp; Replay");
		expect(html).toContain("Evolution &amp; Memory");
	});

	it("History Replay includes Operating profit / day KPI and compact 3-line run cards", () => {
		const view = read("src/web/public/assets/js/sessions-view.js");
		expect(view).toContain('k: "Operating / day"');
		expect(read("src/web/public/pages/sessions.html")).toContain("pick-metrics");
	});

	it("Configure removes redundant headline-strip and manual Preview button, showing inline defaults", () => {
		const html = read("src/web/public/pages/configure.html");
		expect(html).not.toContain('id="next-run-summary"');
		expect(html).not.toContain("refreshPreview()");
		expect(read("src/web/public/assets/js/configure-view.js")).toContain("knobDefaultHint");
	});

	it("Compare keeps header anchor unified with lang-switch and adapts layout when < 2 models", () => {
		const html = read("src/web/public/pages/compare.html");
		expect(html).toContain("runbar");
		expect(html).toContain("planIsPrimary()");
	});
});

describe("P2-P3 (#131): Visualization & dark visual system v4", () => {
	it("moves chart zoom controls out of plot overlay area and adds zero-baseline + hover marker support", () => {
		const css = read("src/web/public/assets/css/style.css");
		const ucharts = read("src/web/public/assets/js/ucharts.js");
		expect(css).toMatch(/\.chart-ctrl\s*\{[^}]*position:\s*static|margin-left:\s*auto/);
		expect(ucharts).toContain("zeroBaseline");
		expect(ucharts).toContain("hoverMarker");
	});

	it("Live Hero supports Operating profit / day and Delivered curves alongside Cash/Loan/Income", () => {
		const view = read("src/web/public/assets/js/live-view.js");
		expect(view).toContain('id: "operating"');
		expect(view).toContain('id: "delivered"');
	});

	it("uses refined 3-tier dark surfaces and CJK font stack in style.css", () => {
		const css = read("src/web/public/assets/css/style.css");
		expect(css).toContain("#090c10");
		expect(css).toContain("PingFang SC");
	});
});
