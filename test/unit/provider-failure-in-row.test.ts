/**
 * Unit tests — D155: the readings must not count the provider's failures.
 *
 * 真机 2026-12-02（seed 11、节拍 30 日、预算 6、视界 400 日）：一局里 provider
 * 连续 6 次 429 ⇒ 那一局以「provider 故障」收场。三个读数缺陷同时暴露：
 *
 *   ① **每决策读数的分母**用的是「发起过的决策数」（8）而不是「动作数」（2）
 *      ⇒ provider 的失败把读数**稀释**了（运营利润/决策 1,965 而不是 7,861）
 *      ⇒ 与 D148「失败不是动作」矛盾；
 *   ② **度量行丢了 `providerFailed`** ⇒ 这一局在账本里读起来是
 *      「交付了 2,719 单位」的好局，而它的动作其实被外部截断了；
 *   ③ **排除原因**只说「没到视界」⇒ 把两种不同的原因压成了一个。
 *
 * 契约：失败不是动作；结局由事实推导，不由分数推导；不同的原因要分开报。
 */

import { describe, expect, it } from "vitest";
import { toGameMetric, metricExclusion } from "../../src/evolution/metrics.js";
import { armStats } from "../../src/evolution/metrics.js";
import { classifyOutcome } from "../../src/evolution/outcome.js";
import { decisionDenominator } from "../../src/agent/reflect-run.js";
import { operatingProfitPerDecision } from "../../src/game/operating-profit.js";
import { SessionStore } from "../../src/agent/session-store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "../../src/agent/session-store.js";

function meta(over: Partial<SessionMeta["outcome"]> = {}, totals: Partial<SessionMeta["totals"]> = {}): SessionMeta {
	return {
		id: "s1",
		mode: "agent",
		status: "completed",
		startedAt: 1,
		endedAt: 2,
		seed: 11,
		appVersion: "0.6.0",
		llm: { providerId: "minimax-cn", model: "MiniMax-M3.1-Flash", kind: "real" },
		outcome: {
			constructionDone: true,
			deliveredRun: 2719,
			simulatedDays: 333,
			horizonDays: 400,
			reachedHorizon: false,
			...over,
		},
		totals: { decisions: 8, toolCalls: 75, toolFailures: 15, ...totals },
	} as unknown as SessionMeta;
}

describe("D155 ① 度量行必须带结局的两条事实", () => {
	it("provider 故障结束的局，账本里说得出", () => {
		const m = toGameMetric(meta({ providerFailed: true }));
		expect(m.providerFailed).toBe(true);
		// The class must come from the ending, not from the score.
		expect(classifyOutcome(m)).toBe("provider_failed");
	});

	it("动作预算用完的局，账本里也说得", () => {
		const m = toGameMetric(meta({ actionBudgetSpent: true }));
		expect(m.actionBudgetSpent).toBe(true);
		expect(classifyOutcome(m)).toBe("action_budget_spent");
	});

	it("没有这两条事实的局，老样子（不假装知道）", () => {
		const m = toGameMetric(meta());
		expect(m.providerFailed).toBeUndefined();
		expect(m.actionBudgetSpent).toBeUndefined();
	});
});

describe("D155 ② provider 故障的局要具名排除", () => {
	it("不与「没到视界」压成同一个原因", () => {
		const m = toGameMetric(meta({ providerFailed: true }));
		expect(metricExclusion(m)).toMatchObject({ id: "provider_failed" });

		// 两种 provider 故障是**两种收场**（2026-12-03）：配额用完（会恢复 ⇒ 这一格
		// 值得重跑）vs 其它（重试没有意义）⇒ 排除原因要能分开说。
		const quota = meta({ providerFailed: true, providerFailureKind: "rate_limited" });
		expect(metricExclusion(toGameMetric(quota))).toMatchObject({ id: "provider_quota_exhausted" });
		const other = meta({ providerFailed: true, providerFailureKind: "other" });
		expect(metricExclusion(toGameMetric(other))).toMatchObject({ id: "provider_failed" });
	});

	it("老局（没有这个事实）仍按旧口径读", () => {
		const m = toGameMetric(meta());
		expect(metricExclusion(m)).toMatchObject({ id: "horizon_not_reached" });
	});
});

describe("D155 ③ 每决策读数的分母是**动作数**", () => {
	const snap = (action: { budget: number | null; answers: number; failures: number } | undefined, decisions: number) =>
		({
			action,
			totals: { decisions },
		}) as unknown as Parameters<typeof decisionDenominator>[0];

	it("provider 的失败不进分母（失败不是动作）", () => {
		// 真机 2026-12-02：2 个答案 + 6 次 429 失败 ⇒ 分母是 2。
		expect(decisionDenominator(snap({ budget: 6, answers: 2, failures: 6 }, 8))).toBe(2);
	});

	it("老局没有 action 计数 ⇒ 回退到发起过的决策数（不假装更精确）", () => {
		expect(decisionDenominator(snap(undefined, 8))).toBe(8);
	});

	it("一个答案都没有 ⇒ 分母是 0（没有动作 ⇒ 每决策读数是「没测到」，不是除以尝试次数）", () => {
		expect(decisionDenominator(snap({ budget: 6, answers: 0, failures: 8 }, 8))).toBe(0);
		// ⇒ 读数函数拿到 0 ⇒ null（"没测到"），不是 profit/8。
		expect(operatingProfitPerDecision(1000, decisionDenominator(snap({ budget: 6, answers: 0, failures: 8 }, 8)))).toBeNull();
	});
});

describe("D155 ④ 读数的分母与读数同在一行", () => {
	it("度量行带着每决策读数的分母", () => {
		const m = toGameMetric(
			meta({ providerFailed: true }, { actionAnswers: 2, actionFailures: 6 }),
		);
		expect(m.decisions).toBe(8); // 发起过的决策
		expect(m.actionAnswers).toBe(2); // 模型真的回答了几次（= 动作）
		expect(m.actionFailures).toBe(6);
	});

	it("老局没有这个分母 ⇒ 未测量（不是 0）", () => {
		const m = toGameMetric(meta());
		expect(m.actionAnswers).toBeNull();
	});
});

describe("D155 ⑤ 成本口径也用动作数当分母", () => {
	it("失败不吃 token ⇒ 它也不该进「每次决策花多少 token」的分母", () => {
		const rows = [
			toGameMetric(
				meta({}, { decisions: 8, actionAnswers: 2, actionFailures: 6 }),
			),
			toGameMetric(meta({}, { decisions: 4, actionAnswers: 4, actionFailures: 0 })),
		];
		rows[0]!.totalTokens = 600000;
		rows[1]!.totalTokens = 400000;
		const stats = armStats(rows);
		// 300k per answer, not 75k per started decision.
		expect(stats.tokensPerDecision).toBeCloseTo((300000 + 100000) / 2, 0);
	});

	it("老局没有答案数 ⇒ 旧口径（不假装更精确）", () => {
		const rows = [toGameMetric(meta({}, { decisions: 4 }))];
		rows[0]!.totalTokens = 400000;
		expect(armStats(rows).tokensPerDecision).toBeCloseTo(100000, 0);
	});
});

describe("D155 ⑥ 结局在 finalize 时**累加**，不是被覆盖", () => {
	it("跑的时候记下的 provider 故障不会被 finalize 抹掉", () => {
		// 真机 2026-12-02：6 次连续 429 结束的一局，账本里没有 providerFailed
		// ⇒ 结局由**分数**推导（读起来是"交付了 2,188 单位"的好局）。
		const dir = mkdtempSync(join(tmpdir(), "d155-session-"));
		const store = new SessionStore(dir, { id: "s1", seed: 11, mode: "agent" } as never);
		store.update({ outcome: { providerFailed: true } });
		store.finalize({
			status: "aborted",
			outcome: { constructionDone: true, deliveredRun: 2188, vehicles: undefined },
		});
		const meta = store.current();
		expect(meta.outcome?.providerFailed).toBe(true);
		expect(meta.outcome?.deliveredRun).toBe(2188);
		// An undefined value never erases a recorded fact.
		expect(meta.outcome?.vehicles).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
	});

	it("finalize 写的已定义的值照样赢", () => {
		const dir = mkdtempSync(join(tmpdir(), "d155-session-"));
		const store = new SessionStore(dir, { id: "s2", seed: 11, mode: "agent" } as never);
		store.update({ outcome: { deliveredRun: 1 } });
		store.finalize({ outcome: { deliveredRun: 2 } });
		expect(store.current().outcome?.deliveredRun).toBe(2);
		rmSync(dir, { recursive: true, force: true });
	});
});
