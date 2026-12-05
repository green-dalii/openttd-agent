/**
 * Unit tests — the **one** verdict shape the dashboard shows.
 *
 * 背景（2026-12-04 真机审计，D165–D167）：
 *   - 判决原来有两种写法：服务端的一段**英文散文**（页面照抄 ⇒ 中文界面漏英文）
 *     与页面自己拼的**中文**（配对面板）⇒ 两种判决**长得不一样**；
 *   - 「没测到 / 失败 / 被排除 / 真实 0」四种读数**长得一样**（都是一个数）
 *     ⇒ 读者分不出「测到 0」与「没测到」（D60 的视觉版）。
 *
 * ⇒ 这里锁住三件事：**闭集的 id**、**四态**、**卡片的结构**。
 */

import { describe, expect, it } from "vitest";
import {
	MEASUREMENT_STATES,
	VERDICT_IDS,
	armsVerdictCard,
	growthVerdictCard,
	pairedVerdictCard,
	verdictCard,
	type VerdictId,
} from "../../src/evolution/verdict.js";

describe("判决卡（verdict card）", () => {
	it("id 是闭集（页面按 id 翻 ⇒ 新增一个 id 必须先有词条）", () => {
		expect(VERDICT_IDS.length).toBeGreaterThan(0);
		for (const id of VERDICT_IDS) expect(id).toMatch(/^[a-z]+\.[a-z_]+$/);
		// 闭集：同一个 id 不能出现两次。
		expect(new Set(VERDICT_IDS).size).toBe(VERDICT_IDS.length);
	});

	it("读数只有四态（没测到 / 失败 / 被排除 / 真实零），没有第五种", () => {
		expect([...MEASUREMENT_STATES]).toEqual(["measured", "not_measured", "failed", "excluded"]);
	});

	it("缺读数就是 null（不是 0），状态说清是哪一种", () => {
		const card = verdictCard({ id: "paired.not_determinable", text: "x", value: null });
		expect(card.value).toBeNull();
		expect(card.state).toBe("not_measured");
	});

	it("配对判决：检出 ⇒ measured；样本不够 ⇒ 不可判定，且带上所需对数", () => {
		const detected = pairedVerdictCard({
			pairs: 3,
			verdict: "detected",
			measure: { id: "operatingProfitPerDay", label: "Operating profit / game day", unit: "per game day" },
			meanDiff: 12.5,
			ci: [3.1, 21.9],
			pairedCv: 0.14,
			requiredN: 8,
			declaredEffect: 0.2,
		});
		expect(detected.id).toBe("paired.detected");
		expect(detected.state).toBe("measured");
		expect(detected.value).toBe(12.5);
		expect(detected.ci).toEqual([3.1, 21.9]);
		expect(detected.requiredN).toBe(8);

		const notYet = pairedVerdictCard({
			pairs: 2,
			verdict: "not determinable",
			measure: { id: "operatingProfitPerDay", label: "Operating profit / game day", unit: "per game day" },
			meanDiff: -25.08,
			ci: null,
			pairedCv: 0.14,
			requiredN: 8,
			declaredEffect: 0.2,
		});
		expect(notYet.id).toBe("paired.not_determinable");
		// 差值是**测到的**（只是样本不够下结论）⇒ 状态是 measured，不是 not_measured。
		expect(notYet.state).toBe("measured");
		expect(notYet.value).toBe(-25.08);
		expect(notYet.ci).toBeNull();
	});

	it("一对都没有 ⇒ 不是「不可判定」，是「没有可比对象」", () => {
		const card = pairedVerdictCard({
			pairs: 0,
			verdict: "not determinable",
			measure: { id: "operatingProfitPerDay", label: "x", unit: "per game day" },
			meanDiff: null,
			ci: null,
			pairedCv: null,
			requiredN: null,
			declaredEffect: 0.2,
		});
		expect(card.id).toBe("paired.no_pairs");
		expect(card.state).toBe("not_measured");
		expect(card.value).toBeNull();
	});

	it("两臂判决：样本不够 ⇒ 说清差几局；两臂不可比 ⇒ 另一个 id", () => {
		const notEnough = armsVerdictCard({
			conclusive: false,
			confounded: false,
			withCount: 2,
			withoutCount: 5,
			requiredPerArm: 5,
			delta: null,
			measure: { id: "money", label: "Money", unit: "mean money" },
		});
		expect(notEnough.id).toBe("arms.not_enough_runs");
		expect(notEnough.reasons.map((r) => r.id)).toContain("arms.short_arm");
		// 样本不够 ⇒ **差值不是结果**（SPEC §5.3）⇒ 不摆数字，状态说「没测到」。
		expect(notEnough.value).toBeNull();
		expect(notEnough.state).toBe("not_measured");

		const confounded = armsVerdictCard({
			conclusive: false,
			confounded: true,
			withCount: 5,
			withoutCount: 5,
			requiredPerArm: 5,
			delta: 120,
			measure: { id: "money", label: "Money", unit: "mean money" },
		});
		expect(confounded.id).toBe("arms.confounded");
		expect(confounded.state).toBe("excluded");
		// 不可比 ⇒ 差值不是收益（没建成的局「不花钱」所以钱更高）⇒ 不摆数字。
		expect(confounded.value).toBeNull();
	});

	it("成长判决：斜率区间不含 0 ⇒ 上升/下降；含 0 ⇒ 不可判定（带所需局数）", () => {
		const rising = growthVerdictCard({
			verdict: "rising",
			slope: 2.5,
			ci: [0.4, 4.6],
			cv: 0.3,
			requiredN: 12,
			declaredEffect: 0.4,
		});
		expect(rising.id).toBe("growth.rising");
		expect(rising.state).toBe("measured");

		const flat = growthVerdictCard({
			verdict: "not determinable",
			slope: -2.04,
			ci: [-4.05, 0.83],
			cv: 0.7,
			requiredN: 50,
			declaredEffect: 0.4,
		});
		expect(flat.id).toBe("growth.not_determinable");
		expect(flat.ci).toEqual([-4.05, 0.83]);
		expect(flat.requiredN).toBe(50);
	});

	it("卡片的每一项都有确定的形状（页面只照抄，不重算）", () => {
		const card: VerdictId extends never ? never : ReturnType<typeof verdictCard> = verdictCard({
			id: "paired.detected",
			text: "fallback",
		});
		expect(card.reasons).toEqual([]);
		expect(card.measure).toBeNull();
		expect(card.value).toBeNull();
		expect(card.ci).toBeNull();
		expect(card.requiredN).toBeNull();
		expect(card.declaredEffect).toBeNull();
	});
});
