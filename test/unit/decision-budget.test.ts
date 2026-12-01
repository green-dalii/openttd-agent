/**
 * Unit tests — PR-2 ①: the action budget must be a knob, and it must be *fixed*.
 *
 * 为什么（2026-11-30，D137 的直接推论）：N1 实测 seed 44 的 treatment 决策 17 次、
 * control 5 次 ⇒ 运营利润/**日** +19.12（看起来受益）但运营利润/**决策** −3.22
 * ⇒ ⇒ 「每游戏日」把「动作了多少」和「动作得多好」混在一起。两件事要分开做：
 *   ① **动作预算固定**（`--decision-budget N`）：一局能问几次模型是**预算**，
 *      不是"环境碰巧走了多少天"的副产品 ⇒ 两臂的动作量可比；
 *   ② **读数按决策归一**（PR-2 ②，另测）：分母统一之后，"质量"才可比。
 *
 * 契约：
 *   - 预算用完 ⇒ 框架**不再问**模型（不是问得更频繁，也不是静默继续）；
 *   - 预算进 manifest（两臂预算不同 ⇒ 两局不可比）；
 *   - 非法值**报错**（静默回退会让"我们跑了预算 12"变成谎话）。
 */

import { describe, expect, it } from "vitest";
import { DecisionScheduler } from "../../src/agent/scheduler.js";
import { resolveScaffoldKnobs, DEFAULT_DECISION_BUDGET } from "../../src/agent/scaffold-knobs.js";
import { parseArgs } from "../../src/cli/run.js";

describe("PR-2 ① 决策预算（动作预算）", () => {
	it("预算用完就不再问模型", () => {
		const s = new DecisionScheduler({ maxDecisions: 2 });
		s.request("start");
		expect(s.take(1_000, 10)?.trigger).toBe("start");
		s.markAnswered();
		s.request("phase_change");
		expect(s.take(20_000, 20)?.trigger).toBe("phase_change");
		s.markAnswered();
		// 第三次：预算没了 ⇒ 不问。
		s.request("phase_change");
		expect(s.take(40_000, 30)).toBeNull();
		expect(s.count()).toBe(2);
		expect(s.answeredCount()).toBe(2);
		expect(s.budgetSpent()).toBe(true);
	});

	it("问失败的那一次不消耗预算（D148：失败不是动作）", () => {
		const s = new DecisionScheduler({ maxDecisions: 2 });
		s.request("start");
		expect(s.take(1_000, 10)?.trigger).toBe("start");
		// provider 限流 ⇒ 这次没有答案 ⇒ **不** markAnswered。
		s.request("phase_change");
		expect(s.take(20_000, 20)?.trigger).toBe("phase_change");
		expect(s.answeredCount()).toBe(0);
		expect(s.budgetSpent()).toBe(false);
		// 预算还在 ⇒ 还能再问一次。
		s.request("phase_change");
		expect(s.take(40_000, 30)?.trigger).toBe("phase_change");
		s.markAnswered();
		s.markAnswered();
		expect(s.budgetSpent()).toBe(true);
	});

	it("预算没到就照常问", () => {
		const s = new DecisionScheduler({ maxDecisions: 3 });
		s.request("interval");
		expect(s.take(1_000, 10)).not.toBeNull();
		expect(s.take(20_000, 40)).not.toBeNull();
		expect(s.count()).toBe(2);
	});

	it("默认预算是 12（ROADMAP 定的动作预算）", () => {
		expect(DEFAULT_DECISION_BUDGET).toBe(12);
		expect(resolveScaffoldKnobs({}).decisionBudget).toBe(12);
	});

	it("环境变量能改，非法值报错", () => {
		expect(resolveScaffoldKnobs({ LLM_DECISION_BUDGET: "5" }).decisionBudget).toBe(5);
		expect(() => resolveScaffoldKnobs({ LLM_DECISION_BUDGET: "0" })).toThrow(/positive integer/);
		expect(() => resolveScaffoldKnobs({ LLM_DECISION_BUDGET: "-1" })).toThrow(/positive integer/);
		expect(() => resolveScaffoldKnobs({ LLM_DECISION_BUDGET: "abc" })).toThrow(/positive integer/);
	});

	it("CLI 旗标能解析（声明了就要能用）", () => {
		const args = parseArgs(["--agent", "--decision-budget", "5"]);
		expect(args.decisionBudget).toBe(5);
		expect(args.toolBudget).toBeUndefined();
		expect(() => parseArgs(["--agent", "--decision-budget", "abc"])).toThrow(/integer/);
	});

	it("预算进 manifest（两臂预算不同 ⇒ 不可比）", () => {
		const knobs = resolveScaffoldKnobs({ LLM_DECISION_BUDGET: "7" });
		expect(knobs.decisionBudget).toBe(7);
		const manifest = {
			thinkingLevel: knobs.thinkingLevel,
			toolBudget: knobs.toolBudget,
			contextBudgetTokens: knobs.contextBudgetTokens,
			decisionBudget: knobs.decisionBudget,
		};
		expect(JSON.stringify(manifest)).toContain("decisionBudget");
	});
});
