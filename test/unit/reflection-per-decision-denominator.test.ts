/**
 * Unit tests — the reflection's per-decision readings.
 *
 * 职责: 钉住**反射看到的每决策读数**用的是哪个分母。
 *
 * 为什么这是一个测试（2026-12-11 全面审计发现的 P0）：provider 的失败**不是动作**
 * （D148）⇒ 「每问一次赚多少」的分母必须是**模型的答案数**，不是**发起过的决策数**
 * ⇒ 一局「2 个答案 + 6 次 429」用 8 当分母会把读数从 7,861 砍到 1,965。
 *
 * 为什么它特别要紧：**反射的 facts 会变成 lesson**（`appendLessons`）⇒ lesson 会被
 * **注入后续每一局**的上下文 ⇒ 一个被限流打断的局，会把「每个动作只赚 1,965」
 * 这个**错读数**固化进跨局记忆 ⇒ 污染之后的每一局（D155 同一条纪律）。
 *
 * 事实来源: `src/agent/reflect-run.ts` 的 `decisionDenominator` 与
 * `src/evolution/metrics.ts` 的每决策读数函数。
 */

import { describe, expect, it } from "vitest";
import { decisionDenominator } from "../../src/agent/reflect-run.js";

/** A telemetry snapshot with a known answer count and attempt count. */
function snapshot(answers: number, attempts: number) {
	return {
		totals: { decisions: attempts, toolCalls: 2, toolFailures: 0 },
		action: { budget: 12, answers, failures: attempts - answers },
		usage: { total: { input: 0, output: 0, totalTokens: 0, costTotal: 0 } },
	} as unknown as Parameters<typeof decisionDenominator>[0];
}

describe("每决策读数的分母是模型的答案数，不是发起过的决策数", () => {
	it("有失败的回答：分母是答案数", () => {
		// 真机 2026-12-02：2 个答案 + 6 次 429 ⇒ 用 8 会把读数砍到 1/4。
		expect(decisionDenominator(snapshot(2, 8))).toBe(2);
	});

	it("没有失败：分母 = 决策数（两个口径一致）", () => {
		expect(decisionDenominator(snapshot(3, 3))).toBe(3);
	});

	it("零个答案：分母是 0 ⇒ 读数是「没测到」，不是「除以尝试次数」", () => {
		expect(decisionDenominator(snapshot(0, 8))).toBe(0);
	});

	it("老记录没有 action 计数 ⇒ 回落成发起过的决策数（旧数据的唯一选择）", () => {
		const old = { totals: { decisions: 5 } } as unknown as Parameters<typeof decisionDenominator>[0];
		expect(decisionDenominator(old)).toBe(5);
	});
});

describe("反射的 facts 用的是同一个分母（D155 的纪律不许在最后一层破掉）", () => {
	it("反射 facts 里的每决策读数不能出现「发起过的决策数」", async () => {
		// The reflection facts are assembled inside `runFinalizeAndReflect`. The
		// source-level check below is the honest way to pin it: the **denominator
		// of the per-decision readings** has to come from `decisionDenominator`,
		// not from `totals.decisions`.
		//
		// 注意范围：facts 里**别处**的 `totals.decisions` 是**事实陈述**（「发起过
		// 几次决策」），反射**应该**看见它（D151：拒绝不是失败，两边都要看见）
		// ⇒ 这里只查**每决策读数的分母参数**，不查整块。
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const src = readFileSync(join(process.cwd(), "src/agent/reflect-run.ts"), "utf8");
		const factsBlock = src.slice(src.indexOf("const report = await runReflection("));
		expect(factsBlock.length, "必须找到反射 facts 的组装处").toBeGreaterThan(0);
		const wrong = [
			...factsBlock.matchAll(/operatingProfitPerDecision\([^)]*finalTelemetry\.totals\.decisions/g),
			...factsBlock.matchAll(/deliveredPerDecision\([^)]*finalTelemetry\.totals\.decisions/g),
		];
		expect(
			wrong.length,
			`反射的每决策读数里仍有 ${wrong.length} 处用「发起过的决策数」当分母` +
				"（provider 的失败不是动作，D148/D155）",
		).toBe(0);
	});
});
