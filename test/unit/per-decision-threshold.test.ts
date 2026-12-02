/**
 * Unit tests — D154b: the per-decision promotion threshold.
 *
 * 背景：闸的度量有两个（`/日` 公司口径、`/决策` 质量口径，D137）⇒ 每个度量必须
 * 有**自己的**阈值：每决策读数比每日的读数大一到两个数量级（真机：+2,755/决策
 * vs +20.66/日）⇒ 拿日阈值去比决策读数，闸会**对什么都打开**。
 *
 * 阈值怎么来的（D154b 真机标定，制度 = 视界 400 游戏日 / 动作预算 3 / 节拍 30 日）：
 * 同一个业务目标换算到“每个动作”的单位 ⇒ `5000/300 每游戏日 × 400 日 ÷ 3 动作`
 * = **2,222/决策**。⚠ 它**绑在制度上**（换预算或视界就要重新标定）。
 *
 * 事实来源: `SPEC.md` §10.126（D155）、`docs/EVOLUTION.md` §2.2。
 */

import { describe, expect, it } from "vitest";
import {
	evaluatePromotion,
	MIN_STRATEGY_PROFIT_PER_DAY,
	MIN_STRATEGY_PROFIT_PER_DECISION,
	type StrategyCard,
} from "../../src/evolution/strategies.js";

function card(over: Partial<StrategyCard> = {}): StrategyCard {
	return {
		id: "build_freight_route:{cargo=COAL}",
		name: "build_freight_route",
		action: "build_freight_route",
		params: { cargo: "COAL" },
		evidence: ["money +18000 in 1951"],
		sourceSessionIds: ["s1", "s2"],
		profitPerDayPerRun: [10, 12],
		operatingProfitPerDayPerRun: [20, 24],
		operatingProfitSessionIds: ["s1", "s2"],
		operatingProfitPerDecisionPerRun: [2, 3],
		operatingProfitPerDecisionSessionIds: ["s1", "s2"],
		...over,
	} as unknown as StrategyCard;
}

describe("D154b 每决策阈值", () => {
	it("两个度量各带各的阈值（数字差一到两个数量级）", () => {
		expect(MIN_STRATEGY_PROFIT_PER_DAY).toBeCloseTo(16.67, 2);
		expect(MIN_STRATEGY_PROFIT_PER_DECISION).toBe(2222);
		expect(MIN_STRATEGY_PROFIT_PER_DECISION).toBeGreaterThan(MIN_STRATEGY_PROFIT_PER_DAY * 100);
	});

	it("默认阈值**跟着口径走**（拿日阈值比决策读数 ⇒ 闸会对什么都打开）", () => {
		// 一张卡：每日的读数很高（100/日），但每决策的读数很低（100/决策 ⇒ 只有
		// 100 英镑的利润摊到 3 个动作上）⇒ 按**每决策**口径，它不该过闸。
		const c = card({
			operatingProfitPerDayPerRun: [100, 100],
			operatingProfitPerDecisionPerRun: [100, 100],
		});
		const perDay = evaluatePromotion(c);
		const perDecision = evaluatePromotion(c, { measure: "per-decision" });
		expect(perDay.promoted).toBe(true);
		expect(perDecision.promoted).toBe(false);
		expect(perDecision.value).toBeCloseTo(100, 0);
	});

	it("每决策口径下，真机那一局的读数（2,755/决策）过阈", () => {
		// D154b 真机（seed 11、400 日、预算 3、节拍 30）：运营利润 +8,265 ⇒
		// 每决策 +2,755 ⇒ 过 2,222 ⇒ 闸在每决策口径下**可达**。
		const c = card({
			operatingProfitPerDayPerRun: [20.66, 20.66],
			operatingProfitPerDecisionPerRun: [2755, 2755],
		});
		const r = evaluatePromotion(c, { measure: "per-decision" });
		expect(r.promoted).toBe(true);
		expect(r.value).toBeCloseTo(2755, 0);
		expect(r.reason).toContain("decision");
	});

	it("两个口径都被报出来（闸只用一个口径裁决，另一个也要看得见）", () => {
		const c = card();
		const r = evaluatePromotion(c, { measure: "per-decision" });
		expect(r.measure).toBe("per-decision");
		expect(r.valuePerDay).toBeCloseTo(22, 2);
		expect(r.valuePerDecision).toBeCloseTo(2.5, 2);
	});
});
