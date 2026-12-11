/**
 * Test helper — the dashboard's bar helpers, shared by the page tests.
 *
 * 职责: 让每个页面的测试 stub 都拿到**同一份**条形几何（与
 *   `src/web/public/assets/js/common.js` 的 `window.UI` 一致）⇒
 *   页面测试不必各自重写一遍「缺读数没有条 / 真实零是空轨道 / 跨零分两侧」。
 *
 * 为什么不是各 stub 各写一份：条形的规则现在**只有一份实现**（common.js）
 *   ⇒ 页面测试里的 stub 也只该有一份 ⇒ 否则一个 stub 写错，页面测试就
 *   测的是「stub 的规则」而不是「页面的规则」。
 *
 * 事实来源: `src/web/public/assets/js/common.js`（`barDescriptor` /
 *   `barWidth` / `barSignedWidth` / `barFillClass`）。
 */

export interface BarDescriptor {
	value: number;
	ratio: number;
	sign: number;
	nonZero: boolean;
}

/** The four helpers, faithful to common.js. */
export function barHelpers(): {
	barDescriptor(value: unknown, max: unknown): BarDescriptor | null;
	barWidth(bar: BarDescriptor | null): number;
	barSignedWidth(bar: BarDescriptor | null, side: number): number;
	barFillClass(bar: BarDescriptor | null): string;
} {
	return {
		barDescriptor(value: unknown, max: unknown): BarDescriptor | null {
			if (value === null || value === undefined) return null;
			const n = Number(value);
			if (!Number.isFinite(n)) return null;
			const scale = Number(max);
			const denom = Number.isFinite(scale) && scale > 0 ? scale : 0;
			return {
				value: n,
				ratio: denom > 0 ? Math.abs(n) / denom : 0,
				sign: n < 0 ? -1 : 1,
				nonZero: n !== 0,
			};
		},
		barWidth(bar: BarDescriptor | null): number {
			return bar ? bar.ratio * 100 : 0;
		},
		barSignedWidth(bar: BarDescriptor | null, side: number): number {
			if (!bar) return 0;
			if (bar.sign !== side) return 0;
			return bar.ratio * 50;
		},
		barFillClass(bar: BarDescriptor | null): string {
			if (!bar) return "bar-fill";
			return bar.nonZero ? "bar-fill" : "bar-fill is-zero";
		},
	};
}
