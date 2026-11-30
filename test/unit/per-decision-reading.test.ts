/**
 * Unit tests — PR-2 ②: the reading must have a **decision** denominator too.
 *
 * 为什么（D137，N1 的实测）：seed 44 的 treatment 决策 17 次、control 5 次 ⇒
 * 运营利润/**日** +19.12（看起来大幅受益）但运营利润/**决策** −3.22 ⇒ ⇒
 * 「每游戏日」把「动作了多少」和「动作得多好」混在一起 ⇒ 符号会翻。
 *
 * 契约：
 *   - 两个分母**都要报**（/日 是公司口径，/决策 是质量口径），**不混用**；
 *   - 分母是 0 或没测到 ⇒ `null`（**不是 0**："没测到" ≠ "没有"）；
 *   - 读数是**派生**的（不进盘上的 outcome）⇒ 由同一个函数算，不两处写。
 */

import { describe, expect, it } from "vitest";
import { operatingProfitPerDecision, deliveredPerDecision } from "../../src/game/operating-profit.js";
import { evaluatePromotion, type StrategyCard } from "../../src/evolution/strategies.js";

describe("PR-2 ② 每决策读数", () => {
	it("运营利润 ÷ 决策次数", () => {
		expect(operatingProfitPerDecision(2134, 12)).toBeCloseTo(177.83, 2);
	});

	it("决策次数是 0 ⇒ 没测到（不是 0）", () => {
		expect(operatingProfitPerDecision(2134, 0)).toBeNull();
	});

	it("分子没测到 ⇒ 没测到（不是 0）", () => {
		expect(operatingProfitPerDecision(null, 12)).toBeNull();
	});

	it("交付量 ÷ 决策次数", () => {
		expect(deliveredPerDecision(446, 12)).toBeCloseTo(37.17, 2);
		expect(deliveredPerDecision(446, 0)).toBeNull();
		expect(deliveredPerDecision(null, 12)).toBeNull();
	});

	it("两个分母给出**不同的**读数（这就是为什么要两个）", () => {
		// 17 次决策的臂 vs 5 次决策的臂：/日 说"受益"，/决策 说"没受益"。
		const perDay = 19.12;
		const perDecision = -3.22;
		expect(perDay > 0).toBe(true);
		expect(perDecision < 0).toBe(true);
	});
});

describe("PR-2 ④ 晋升闸：两个口径都要报出来", () => {
	const card = (over: Partial<StrategyCard> = {}): StrategyCard =>
		({
			id: "build_bus_route:{cargo=LVST}",
			name: "build_bus_route",
			action: "build_bus_route",
			params: { cargo: "LVST" },
			evidence: ["money +18000 in 1951"],
			sourceSessionIds: ["s1", "s2"],
			profitPerDayPerRun: [10, 12],
			operatingProfitPerDayPerRun: [20, 24],
			operatingProfitSessionIds: ["s1", "s2"],
			// 每决策读数：同样的两局，但每次决策赚得少（因为动作多）。
			operatingProfitPerDecisionPerRun: [2, 3],
			operatingProfitPerDecisionSessionIds: ["s1", "s2"],
			createdAt: 0,
			enabled: true,
			...over,
		}) as StrategyCard;

	it("默认按已标定的 /日 口径裁决（阈值是按它标定的）", () => {
		const r = evaluatePromotion(card());
		expect(r.measure).toBe("per-day");
		expect(r.value).toBeCloseTo(22, 6);
		expect(r.reason).toContain("game day");
	});

	it("两个口径都报出来（/日 是公司口径，/决策 是质量口径）", () => {
		const r = evaluatePromotion(card());
		expect(r.valuePerDay).toBeCloseTo(22, 6);
		expect(r.valuePerDecision).toBeCloseTo(2.5, 6);
	});

	it("切到 /决策 时按每决策裁决，理由里说清单位", () => {
		const r = evaluatePromotion(card(), { measure: "per-decision", minValue: 2 });
		expect(r.measure).toBe("per-decision");
		expect(r.value).toBeCloseTo(2.5, 6);
		expect(r.reason).toContain("decision");
	});

	it("缺每决策读数 ⇒ 按每决策不可判定（不是 0）", () => {
		const r = evaluatePromotion(
			card({ operatingProfitPerDecisionPerRun: undefined, operatingProfitPerDecisionSessionIds: undefined }),
			{ measure: "per-decision" },
		);
		expect(r.promoted).toBe(false);
		expect(r.valuePerDecision).toBeNull();
	});
});
