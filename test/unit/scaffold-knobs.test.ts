/**
 * Unit tests — the scaffold knobs (thinking level, tool budget, context budget).
 *
 * 职责: 锁定「非法值直接报错」与「旋钮进 manifest」这两条契约。
 * 为什么: 旋钮静默回退 ⇒ "我们扫了 X 档"变成谎话（AGENTS §2 铁律 4）。
 */

import { describe, expect, it } from "vitest";
import { resolveScaffoldKnobs } from "../../src/agent/scaffold-knobs.js";

describe("scaffold knobs", () => {
	it("默认：thinking off、工具预算 24、上下文预算 0（关）", () => {
		const knobs = resolveScaffoldKnobs({});
		expect(knobs.thinkingLevel).toBe("off");
		expect(knobs.toolBudget).toBe(24);
		expect(knobs.contextBudgetTokens).toBe(0);
	});

	it("上下文预算从环境读入", () => {
		expect(resolveScaffoldKnobs({ LLM_CONTEXT_BUDGET_TOKENS: "24000" }).contextBudgetTokens).toBe(
			24_000,
		);
	});

	it("非法的上下文预算直接报错（不静默回退）", () => {
		expect(() => resolveScaffoldKnobs({ LLM_CONTEXT_BUDGET_TOKENS: "abc" })).toThrow();
		expect(() => resolveScaffoldKnobs({ LLM_CONTEXT_BUDGET_TOKENS: "-1" })).toThrow();
		expect(() => resolveScaffoldKnobs({ LLM_CONTEXT_BUDGET_TOKENS: "1.5" })).toThrow();
	});
});
