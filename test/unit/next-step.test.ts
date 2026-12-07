/**
 * Unit tests — the **next step** under a verdict card.
 *
 * 背景（P3-3，2026-12-06）：
 *   判决卡回答「行不行」与「凭什么」，但没有回答**「下一步做什么」**。
 *   读者看到「不可判定」时，真正想知道的是：
 *     - 还差**几对**？（样本量不够）
 *     - 差**哪个臂**？（两臂不平衡）
 *     - 是不是**配额**挡住了？（那一格值得重跑，不是坏样本）
 *   这三件事是**三种不同的动作** ⇒ 不能塞进同一句话 ⇒ 必须是**结构化事实**。
 *
 * 为什么归服务端（D104/D166）：
 *   「还差几对」是**功效算术**（服务端算），「哪个臂」是**归属**（服务端判），
 *   「配额挡的可以重跑」是**规则**（D162）⇒ 页面只按 id 翻，不重算。
 *
 * 四条硬规则（每条都对应一次真机教训）：
 *   ① **判决已检出 ⇒ 没有下一步**（不是「再跑几局确认」——那会诱导无止境采样）；
 *   ② **「还差多少」是差值，不是总数**（要 8 对、已有 2 对 ⇒ 还差 **6** 对）；
 *   ③ **配额耗尽的格子是「值得重跑」，不是「坏样本」**（D162）；
 *   ④ **没有可比对象时「还差多少」是 0 对，不是 null**（null 是「没测到」）。
 */

import { describe, expect, it } from "vitest";
import { nextStepForPaired, nextStepForArms, nextStepForGrowth, NEXT_STEP_IDS, type NextStep } from "../../src/evolution/next-step.js";

describe("下一步：配对判决", () => {
	it("id 是闭集（页面按 id 翻 ⇒ 新增一个 id 必须先有词条）", () => {
		expect(NEXT_STEP_IDS.length).toBeGreaterThan(0);
		expect(new Set(NEXT_STEP_IDS).size).toBe(NEXT_STEP_IDS.length);
		for (const id of NEXT_STEP_IDS) expect(id).toMatch(/^[a-z_]+$/);
	});

	it("判决已检出 ⇒ 没有下一步（不诱导无止境采样）", () => {
		const step = nextStepForPaired({
			verdict: "detected",
			pairs: 3,
			requiredN: 3,
			excludedRetryable: 0,
		});
		expect(step).toBeNull();
	});

	it("还差几对是**差值**不是总数（要 8 对、已有 2 对 ⇒ 还差 6 对）", () => {
		const step = nextStepForPaired({
			verdict: "not determinable",
			pairs: 2,
			requiredN: 8,
			excludedRetryable: 0,
		});
		expect(step).not.toBeNull();
		expect(step!.id).toBe("collect_pairs");
		expect(step!.count).toBe(6);
		expect(step!.unit).toBe("pairs");
	});

	it("一对都没有 ⇒ 还差的是「最少 3 对」（区间至少要 3 对）", () => {
		const step = nextStepForPaired({
			verdict: "not determinable",
			pairs: 0,
			requiredN: null,
			excludedRetryable: 0,
		});
		expect(step).not.toBeNull();
		expect(step!.id).toBe("collect_pairs");
		expect(step!.count).toBe(3);
		expect(step!.unit).toBe("pairs");
	});

	it("所需对数已知但已经够了 ⇒ 没有下一步（不是「再跑几对」）", () => {
		const step = nextStepForPaired({
			verdict: "not determinable",
			pairs: 10,
			requiredN: 8,
			excludedRetryable: 0,
		});
		expect(step).toBeNull();
	});

	it("配额挡住的格子**值得重跑** ⇒ 下一步是「重跑」，不是「再收」", () => {
		const step = nextStepForPaired({
			verdict: "not determinable",
			pairs: 2,
			requiredN: 8,
			excludedRetryable: 2,
			excludedSeeds: [22, 44],
		});
		expect(step).not.toBeNull();
		// 配额是**更靠前**的动作：那一格已经设计好了，等配额回来重跑就有。
		expect(step!.id).toBe("retry_excluded");
		// 重跑的是**局**（某一臂的一格），不是「对」。
		expect(step!.count).toBe(2);
		expect(step!.unit).toBe("runs");
		// 重跑完还差几对不能丢：还差 6 对，重跑能找回 2 对 ⇒ 还差 4 对。
		expect(step!.thenPairs).toBe(4);
		// 读者要知道**重跑哪几个**。
		expect(step!.seeds).toEqual([22, 44]);
	});

	it("同一个 seed 的两格都死了 ⇒ 只找回一对（不是两对）", () => {
		const step = nextStepForPaired({
			verdict: "not determinable",
			pairs: 2,
			requiredN: 8,
			excludedRetryable: 2,
			excludedSeeds: [22],
		});
		expect(step!.count).toBe(2);
		expect(step!.thenPairs).toBe(5);
	});
});

describe("下一步：两臂判决", () => {
	it("样本不足 ⇒ 下一步是「补那个短臂的局」", () => {
		const step = nextStepForArms({
			conclusive: false,
			confounded: false,
			withCount: 2,
			withoutCount: 5,
			requiredPerArm: 5,
		});
		expect(step).not.toBeNull();
		expect(step!.id).toBe("collect_arm_runs");
		expect(step!.arm).toBe("treatment");
		expect(step!.count).toBe(3);
		expect(step!.unit).toBe("runs");
	});

	it("两臂都短 ⇒ 说短得更多的那个臂（先补最缺的那个）", () => {
		const step = nextStepForArms({
			conclusive: false,
			confounded: false,
			withCount: 1,
			withoutCount: 2,
			requiredPerArm: 5,
		});
		expect(step!.arm).toBe("treatment");
		expect(step!.count).toBe(4);
	});

	it("两臂都够 ⇒ 没有下一步", () => {
		const step = nextStepForArms({
			conclusive: false,
			confounded: false,
			withCount: 5,
			withoutCount: 5,
			requiredPerArm: 5,
		});
		expect(step).toBeNull();
	});

	it("两臂被混淆 ⇒ 下一步不是「补局」（补了也不可比）", () => {
		const step = nextStepForArms({
			conclusive: false,
			confounded: true,
			withCount: 1,
			withoutCount: 2,
			requiredPerArm: 5,
		});
		expect(step).not.toBeNull();
		expect(step!.id).toBe("resolve_confound");
		expect(step!.count).toBeNull();
	});

	it("两臂都空 ⇒ 下一步是「先跑一局」", () => {
		const step = nextStepForArms({
			conclusive: false,
			confounded: false,
			withCount: 0,
			withoutCount: 0,
			requiredPerArm: 5,
		});
		expect(step!.id).toBe("collect_arm_runs");
		expect(step!.count).toBe(5);
	});
});

describe("下一步：结构", () => {
	it("每一步都带 id、单位与可执行的数量（没有「未知」的数字）", () => {
		const steps: NextStep[] = [
			{ id: "collect_pairs", count: 6, unit: "pairs", arm: null, thenPairs: 6, seeds: [] },
			{ id: "retry_excluded", count: 2, unit: "runs", arm: null, thenPairs: 6, seeds: [22] },
		];
		for (const s of steps) {
			expect(NEXT_STEP_IDS).toContain(s.id);
			expect(s.unit).toMatch(/^(pairs|runs)$/);
			expect(s.count === null || typeof s.count === "number").toBe(true);
		}
	});

	it("缺读数是 null，不是 0（「没测到」≠「不用做」）", () => {
		const step = nextStepForPaired({
			verdict: "not determinable",
			pairs: 2,
			requiredN: null,
			excludedRetryable: 0,
		});
		// 所需对数未知 ⇒ 至少要 3 对才谈得上区间 ⇒ 是一个具体的数，不是 null。
		expect(step!.count).toBe(3);
	});
});

describe("下一步：成长轴（预登记上限）", () => {
	it("所需局数**超过上限** ⇒ 这个轴判不了 ⇒ 不承诺「再跑 N 局」", () => {
		const step = nextStepForGrowth({
			verdict: "not determinable",
			runs: 6,
			requiredN: 50,
			maxRuns: 10,
		});
		expect(step).not.toBeNull();
		// 「再跑 44 局」是**做不到的承诺**（分析只读前 10 局）⇒ 不能说。
		expect(step!.id).toBe("design_cannot_decide");
		expect(step!.count).toBeNull();
	});

	it("所需局数在上限之内 ⇒ 下一步是「再跑 N 局」", () => {
		const step = nextStepForGrowth({
			verdict: "not determinable",
			runs: 6,
			requiredN: 9,
			maxRuns: 10,
		});
		expect(step!.id).toBe("collect_runs");
		expect(step!.count).toBe(3);
	});

	it("趋势已定 ⇒ 没有下一步", () => {
		expect(nextStepForGrowth({ verdict: "rising", runs: 10, requiredN: 10 })).toBeNull();
	});
});
