/**
 * Unit tests — the dashboard's bar geometry has one implementation.
 *
 * 职责: 锁定「条形」的三条视觉规则的**唯一实现**（`common.js` 的
 *   `barDescriptor` / `barWidth` / `barSignedWidth` / `barFillClass`）。
 *
 * 为什么（2026-12-11 全面审计）：条的几何在**三处**各写了一遍 ——
 *   `live-view.js` 的 5 组（线路 / 城镇 / 货物 / 产业 / 本公司交付）、
 *   `evolution-view.js` 的跨局表、`compare-view.js` 的四轴 ⇒
 *   「缺读数没有条 / 真实零是空轨道 / 跨零的量分两侧」这三条规则
 *   **每一处都自己写了一遍** ⇒ 将来改一条规则要改三处 ⇒ 必然漂移。
 *   ⇒ 现在它们共用一份实现，各页只保留**自己的尺子**与**自己的文案**。
 *
 * 这三条规则为什么重要（它们是「读者会不会误读数字」的分界）：
 *   ① **缺读数没有条** —— 没测到的东西画成 0 长的条 ⇒ 读者读成「真的是 0」；
 *   ② **真实零是空轨道**（CSS 的 `min-width` 最小点被关掉）—— 2px 的绿点
 *      会让读者以为「运了一点」（2026-12-09 真机截图）；
 *   ③ **跨零的量分两侧** —— 亏损向左、盈利向右 ⇒ 一根条就能看出正负。
 *
 * 事实来源: `src/web/public/assets/js/common.js` 的 `window.UI` 条形助手。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const SRC = readFileSync(join(PUBLIC_DIR, "assets/js/common.js"), "utf8");

interface BarDescriptor {
	value: number;
	ratio: number;
	sign: number;
	nonZero: boolean;
}

interface BarUi {
	barDescriptor(value: unknown, max: unknown): BarDescriptor | null;
	barWidth(bar: BarDescriptor | null): number;
	barSignedWidth(bar: BarDescriptor | null, side: number): number;
	barFillClass(bar: BarDescriptor | null): string;
}

function loadUi(): BarUi {
	const sandbox: Record<string, unknown> = { window: {}, console };
	sandbox.window = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	return (sandbox as unknown as { UI: BarUi }).UI;
}

const ui = loadUi();

describe("条形几何只有一份实现（common.js）", () => {
	it("缺读数没有条（null ⇒ null）", () => {
		expect(ui.barDescriptor(null, 100)).toBeNull();
		expect(ui.barDescriptor(undefined, 100)).toBeNull();
		expect(ui.barDescriptor(Number.NaN, 100)).toBeNull();
		expect(ui.barDescriptor("nonsense", 100)).toBeNull();
	});

	it("真实零有描述子，但比例是 0 且不是 nonZero", () => {
		const bar = ui.barDescriptor(0, 100)!;
		expect(bar).not.toBeNull();
		expect(bar.value).toBe(0);
		expect(bar.ratio).toBe(0);
		expect(bar.nonZero).toBe(false);
	});

	it("尺子为 0 时比例是 0（不除以零）", () => {
		const bar = ui.barDescriptor(7, 0)!;
		expect(bar.ratio).toBe(0);
		expect(bar.value).toBe(7);
	});

	it("负值取绝对值做长度，符号单独记", () => {
		const bar = ui.barDescriptor(-25, 100)!;
		expect(bar.ratio).toBeCloseTo(0.25);
		expect(bar.sign).toBe(-1);
		expect(bar.nonZero).toBe(true);
	});

	it("宽度：普通条是百分数，缺读数是 0", () => {
		expect(ui.barWidth(ui.barDescriptor(25, 100))).toBeCloseTo(25);
		expect(ui.barWidth(null)).toBe(0);
	});

	it("跨零：正侧与负侧各占一半，且只有一侧有宽度", () => {
		const positive = ui.barDescriptor(25, 100)!;
		const negative = ui.barDescriptor(-25, 100)!;
		expect(ui.barSignedWidth(positive, 1)).toBeCloseTo(12.5);
		expect(ui.barSignedWidth(positive, -1)).toBe(0);
		expect(ui.barSignedWidth(negative, -1)).toBeCloseTo(12.5);
		expect(ui.barSignedWidth(negative, 1)).toBe(0);
		expect(ui.barSignedWidth(null, 1)).toBe(0);
	});

	it("填充类：缺读数没有条、真实零是空轨道、其它是实心", () => {
		expect(ui.barFillClass(null)).toBe("bar-fill");
		expect(ui.barFillClass(ui.barDescriptor(0, 100))).toBe("bar-fill is-zero");
		expect(ui.barFillClass(ui.barDescriptor(3, 100))).toBe("bar-fill");
	});
});

describe("各页的条形都走这一份实现（不许再自己写一遍规则）", () => {
	const pages = ["live-view.js", "evolution-view.js", "compare-view.js"];

	it("live-view.js 的五组条形不再自带宽度/填充类的算式", () => {
		const src = readFileSync(join(PUBLIC_DIR, "assets/js/live-view.js"), "utf8");
		// The rule "a real zero paints no dot" must not be written out again.
		const own = [...src.matchAll(/nonZero\s*\?\s*"bar-fill"\s*:\s*"bar-fill is-zero"/g)];
		expect(own.length, `live-view.js 仍有 ${own.length} 处自己实现填充类`).toBe(0);
		// And the width must not be a bare `ratio * 100` in the page.
		const widths = [...src.matchAll(/\.ratio\s*\*\s*100/g)];
		expect(widths.length, `live-view.js 仍有 ${widths.length} 处自己算宽度`).toBe(0);
	});

	it("evolution-view.js 与 compare-view.js 也不再自己写填充类的算式", () => {
		for (const page of pages.slice(1)) {
			const src = readFileSync(join(PUBLIC_DIR, "assets/js", page), "utf8");
			const own = [...src.matchAll(/nonZero\s*\?\s*"bar-fill"\s*:\s*"bar-fill is-zero"/g)];
			expect(own.length, `${page} 仍有 ${own.length} 处自己实现填充类`).toBe(0);
		}
	});
});
