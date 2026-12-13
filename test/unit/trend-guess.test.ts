/**
 * Unit tests — 一个点不是趋势（**唯一一份实现**）。
 *
 * 职责: 锁住「点数少于两个 ⇒ 图上看不出方向」这条规则，以及**各页不许自己写一遍**。
 *
 * 为什么（2026-12-13 审计）：训练图已经有这条提示（"too few comparable runs to
 * show a trend"），但**跨局图**（现金 / 运营利润 / 能力）没有 ⇒ 只有一个局时，
 * 读者会把那个点读成「在涨 / 在跌」⇒ 那是**编造的趋势**（D61：可比局 < 2 时
 * 不可判定）。
 *
 * 为什么规则要**只有一份**：两处各写一遍「点数 < 2」，迟早一处说 2、一处说 3
 * ⇒ 同一条规则给出两个答案（与「条形几何只有一份实现」是同一个道理）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const COMMON = readFileSync(join(PUBLIC_DIR, "assets/js/common.js"), "utf8");

interface Ui {
	tooFewToTrend(count: unknown): boolean;
}

function loadUi(): Ui {
	const sandbox: Record<string, unknown> = { window: {}, console };
	sandbox.window = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(COMMON, sandbox);
	return (sandbox as unknown as { UI: Ui }).UI;
}

const ui = loadUi();

describe("一个点不是趋势（common.js::tooFewToTrend）", () => {
	it("零个点、一个点 ⇒ 看不出趋势", () => {
		expect(ui.tooFewToTrend(0)).toBe(true);
		expect(ui.tooFewToTrend(1)).toBe(true);
	});

	it("两个点及以上 ⇒ 有方向可看", () => {
		expect(ui.tooFewToTrend(2)).toBe(false);
		expect(ui.tooFewToTrend(16)).toBe(false);
	});

	it("读不到点数 ⇒ 不装作有趋势（保守）", () => {
		expect(ui.tooFewToTrend(undefined)).toBe(true);
		expect(ui.tooFewToTrend(null)).toBe(true);
		expect(ui.tooFewToTrend(Number.NaN)).toBe(true);
	});
});

describe("各页不许自己写一遍「点数 < 2」", () => {
	const pages = ["sessions-view.js", "evolution-view.js"];

	it("训练图与跨局图都走共享实现", () => {
		for (const page of pages) {
			const src = readFileSync(join(PUBLIC_DIR, "assets/js", page), "utf8");
			expect(src, `${page} 没有用共享的 tooFewToTrend`).toContain("tooFewToTrend");
			// The rule itself must not be written out again in the page.
			const own = [...src.matchAll(/comparable\s*<\s*2/g)];
			expect(own.length, `${page} 自己写了「点数 < 2」`).toBe(0);
		}
	});

	it("跨局图有这条提示（页面上确实说了）", () => {
		const html = readFileSync(join(PUBLIC_DIR, "pages/sessions.html"), "utf8");
		expect(html).toContain("acrossGamesTooFewToTrend()");
		expect(html).toContain("too few runs to show a trend");
	});
});
