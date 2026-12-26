/**
 * Unit tests — Dashboard Round 1 polish (#127).
 *
 * 职责: 锁定 2026-12-26 真机截图审查发现的 P0/P1 修复：
 *   1) Route detail 表头列数与 tbody 单元格数严格一致（修复 vehicles 列缺失导致的 4 列错位）；
 *   2) compare.html 页面标题统一为 `openttd-agent · compare`；
 *   3) Now 面板剥离原始 Markdown 星号且不把日期误当执行相位；
 *   4) Configure 页在 KEY STORED 状态下不再输出黄色"Paste the API key"警告；
 *   5) Live 页展示 Cost & Cache Hit % 条并去重 `showing money`；
 *   6) Cargo 零交付行汇总折叠，Cargo last month 采用 bullet bar；
 *   7) 运行态禁用主按钮降权，不抢 Pause/Stop 视觉焦点。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Dashboard Round 1 (#127): structural & UX contracts", () => {
	it("Route detail thead columns match tbody <td> count (includes vehicles and action column)", () => {
		const view = read("src/web/public/assets/js/live-view.js");
		const html = read("src/web/public/pages/live.html");

		const colBlock = view.slice(view.indexOf("const ROUTE_COLUMNS"), view.indexOf("const ROUTE_SORTABLE"));
		const colIds = [...colBlock.matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]);
		expect(colIds).toEqual([
			"job",
			"endpoints",
			"cargo",
			"delivered",
			"vehicles",
			"waiting",
			"income",
			"profit",
			"action",
		]);

		const tbodyStart = html.indexOf('<table class="routes">');
		const tbodyEnd = html.indexOf("</table>", tbodyStart);
		const tableHtml = html.slice(tbodyStart, tbodyEnd);
		const bodyStart = tableHtml.indexOf("<tbody>");
		const bodyHtml = tableHtml.slice(bodyStart);
		const tdCount = (bodyHtml.match(/<td\b/g) ?? []).length;
		expect(tdCount).toBe(colIds.length);
		expect(bodyHtml).toContain("r.vehicles");
	});

	it("standardizes compare.html title to match the other dashboard pages", () => {
		expect(read("src/web/public/pages/compare.html")).toContain("<title>openttd-agent · compare</title>");
	});

	it("strips raw Markdown markers in Now goal text and does not render a date as Phase", () => {
		const view = read("src/web/public/assets/js/live-view.js");
		const liveJs = read("src/web/public/assets/js/live.js");
		expect(view).toContain("stripMarkdown");
		expect(liveJs).toContain("stripMarkdown");
		// latestPhase must prefer executor phase/stage rather than blindly splitting a date prefix
		const lp = liveJs.slice(liveJs.indexOf("latestPhase()"), liveJs.indexOf("tokenSummary()"));
		expect(lp).not.toMatch(/String\(last\.note\)\.split\(":"\)\[0\]/);
	});

	it("de-emphasizes disabled primary buttons in CSS so Pause/Stop lead during an active run", () => {
		const css = read("src/web/public/assets/css/style.css");
		expect(css).toMatch(/\.btn\.primary:disabled|button\.primary:disabled/);
	});

	it("Live hero removes duplicate 'showing money' label and surfaces a Cost & Cache strip", () => {
		const html = read("src/web/public/pages/live.html");
		const view = read("src/web/public/assets/js/live-view.js");
		expect((html.match(/showing ' \+ cashMetric/g) ?? []).length).toBeLessThanOrEqual(1);
		expect(view).toContain("costCacheStrip");
		expect(html).toContain("costCacheStrip()");
	});

	it("Freight delivered table collapses zero-delivery rows and Cargo table uses bullet bars", () => {
		const view = read("src/web/public/assets/js/live-view.js");
		const html = read("src/web/public/pages/live.html");
		expect(view).toContain("ownCargoNonZeroRows");
		expect(view).toContain("ownCargoZeroCount");
		expect(html).toContain("bullet-bar");
	});

	it("Configure page stops showing yellow paste-key warning when a key is already stored", () => {
		const pview = read("src/web/public/assets/js/providers-view.js");
		const html = read("src/web/public/pages/configure.html");
		const hintFn = pview.slice(pview.indexOf("keySaveHint()"), pview.indexOf("currentModel()"));
		expect(hintFn).toContain("badgeCls === \"ok\"");
		// Secondary styling class so stored-key guidance reads as calm info rather than warning
		expect(html).toContain("key-stored-hint");
	});

	it("dashboard:smoke includes a structural table column-count parity guard", () => {
		const smoke = read("scripts/dashboard-smoke.mjs");
		expect(smoke).toContain("TABLE_MISMATCH");
	});
});
