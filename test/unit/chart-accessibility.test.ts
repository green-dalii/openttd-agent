/**
 * Unit tests — the charts are readable by a screen reader.
 *
 * 职责: 锁住图表的**无障碍身份**（`ucharts.js` 的 `chartSummaryText` 与
 *   `applyChartA11y`）以及页面**把图接到自己的标题与等价表格**上。
 *
 * 为什么（2026-12-12 全面审计）：uPlot 的图是 `<div>` 里的 `<canvas>`
 *   ⇒ 读屏看到的是**一张没有名字的图**：没有标题、没有数值、没有键盘入口。
 *   视觉上"有图"，无障碍上"什么都没有" ⇒ 这是**内容缺失**，不是风格问题。
 *
 * 规则（一条实现，页面只给 id）：
 *   - 图表宿主有 `role="img"` 与 `tabindex="0"`（读屏能念、键盘能到）；
 *   - 名字来自**页面自己的标题**（`aria-labelledby` ⇒ 标题的译文就是图的名字）；
 *   - 描述指向**载着同一组数的表格/说明**（`aria-describedby`）；
 *   - 没有标题可指时，名字由**系列的最新读数**拼成（`chartSummaryText`），
 *     缺读数写 "—" ⇒ "没测到"永远不会被读成 0。
 *
 * 为什么让**页面给 id**而不是让图自己写句子：图不知道语言，也不知道这个
 *   指标叫什么；标题与表格已经写好了 ⇒ 指向它们就只有**一份**措辞。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const SRC = readFileSync(join(PUBLIC_DIR, "assets/js/ucharts.js"), "utf8");

interface UCharts {
	chartSummaryText(built: unknown): string;
}

function loadCharts(): UCharts {
	const sandbox: Record<string, unknown> = { window: {}, console };
	sandbox.window = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	return (sandbox as unknown as { UCharts: UCharts }).UCharts;
}

const charts = loadCharts();

/** A built chart, shaped like `toLineData`'s return value. */
function built(series: { name: string; data: (number | null)[] }[]): unknown {
	const fmt = (v: number): string => `${v}`;
	return {
		kind: "line",
		data: [
			series.map((_, i) => i),
			...series.map((s) => s.data),
		],
		opts: {
			series: [
				{ label: "x" },
				...series.map((s) => ({
					label: s.name,
					value: (_u: unknown, v: number) => fmt(v),
				})),
			],
		},
	};
}

describe("图表的文本等价物（ucharts.js 的 chartSummaryText）", () => {
	it("说出每条系列的名字与最新读数", () => {
		const text = charts.chartSummaryText(
			built([
				{ name: "Delivered per run", data: [10, 20] },
				{ name: "Excluded runs", data: [0, 5] },
			]),
		);
		expect(text).toContain("Delivered per run: 20");
		expect(text).toContain("Excluded runs: 5");
	});

	it("缺读数写破折号，不写成 0（'没测到' ≠ '测到是 0'）", () => {
		const text = charts.chartSummaryText(
			built([{ name: "Operating profit / line", data: [null, null] }]),
		);
		expect(text).toBe("Operating profit / line: —");
		expect(text).not.toContain("0");
	});

	it("一条线只有最后一个点有数时，说的是那个点", () => {
		const text = charts.chartSummaryText(built([{ name: "Cash", data: [null, 1234] }]));
		expect(text).toBe("Cash: 1234");
	});

	it("没有系列时是空串（不编造读数）", () => {
		expect(charts.chartSummaryText({ opts: { series: [] }, data: [] })).toBe("");
		expect(charts.chartSummaryText(undefined)).toBe("");
	});

	it("系列名经过 i18n 运行时翻译（属性不会自己被翻）", () => {
		// 图例是 DOM 文本节点 ⇒ 切语言时 i18n 会就地翻它；
		// `aria-label` 是**属性** ⇒ 没人替我们翻 ⇒ 名字要自己走一遍运行时。
		const sandbox: Record<string, unknown> = { window: {}, console };
		sandbox.window = sandbox;
		vm.createContext(sandbox);
		vm.runInContext(SRC, sandbox);
		(sandbox as unknown as { window: Record<string, unknown> }).window.I18n = {
			t: (s: string) => (s === "Cash at end" ? "期末现金" : s),
		};
		const c = (sandbox as unknown as { UCharts: UCharts }).UCharts;
		const text = c.chartSummaryText(built([{ name: "Cash at end", data: [10] }]));
		expect(text).toBe("期末现金: 10");
	});
});

describe("图表宿主带无障碍身份", () => {
	it("实现里有 role/tabindex/名字/描述这四件事", () => {
		expect(SRC, "图表宿主没有 role=img").toContain('setAttribute("role", "img")');
		expect(SRC, "图表宿主不能用键盘到达").toContain('setAttribute("tabindex", "0")');
		expect(SRC, "图表没有名字").toContain('setAttribute("aria-label"');
		expect(SRC, "图表没有指向等价表格的指针").toContain('setAttribute("aria-describedby"');
		expect(SRC, "图表没有指向标题的指针").toContain('setAttribute("aria-labelledby"');
	});

	it("空状态也带名字（读屏要知道**为什么**是空的）", () => {
		expect(SRC, "空状态没有 aria-label").toMatch(
			/function showEmpty[\s\S]{0,900}aria-label/,
		);
	});
});

describe("每一张图都接到自己的标题与等价表格", () => {
	/** 页面脚本 → 它所属的页面（一个脚本只服务一个页面）。 */
	const PAGES: Record<string, string> = {
		"evolution.js": "sessions.html",
		"sessions.js": "sessions.html",
		"live.js": "live.html",
	};

	function script(name: string): string {
		return readFileSync(join(PUBLIC_DIR, "assets/js", name), "utf8");
	}
	function page(name: string): string {
		return readFileSync(join(PUBLIC_DIR, "pages", name), "utf8");
	}

	for (const [file, pageFile] of Object.entries(PAGES)) {
		it(`${file} 的每一张图都给了 labelledBy`, () => {
			const src = script(file);
			const draws = [...src.matchAll(/C\.(line|stackedBars|stackedArea)\(/g)].length;
			expect(draws, `${file} 里没有画图`).toBeGreaterThan(0);
			const labelled = [...src.matchAll(/labelledBy:\s*"([^"]+)"/g)].map((m) => m[1]);
			expect(
				labelled.length,
				`${file} 画了 ${draws} 张图，但只给了 ${labelled.length} 个 labelledBy`,
			).toBeGreaterThanOrEqual(draws);
		});

		it(`${file} 指向的 id 在 ${pageFile} 里真的存在（写错 id ⇒ 指针指向空气）`, () => {
			const src = script(file);
			const html = page(pageFile);
			const ids = [...src.matchAll(/(?:labelledBy|describedBy):\s*"([^"]+)"/g)].map((m) => m[1]);
			const missing = ids.filter((id) => !html.includes(`id="${id}"`));
			expect(missing, `${file} 指向了不存在的 id：${missing.join(" | ")}`).toEqual([]);
		});
	}
});
