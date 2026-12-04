/**
 * Unit tests — the Dashboard must be able to show **a whole experiment**.
 *
 * 背景（2026-12-03 真机，seed 11 的第一对）：实验 runner 给**每一对**一个自己的
 * data dir（`pair-1-seed11/`，D137：剂量不能跨对）⇒ 一个实验的度量行**散在那些子目录里**
 * ⇒ 而 Dashboard 的 evolution hook 只读**一个** data dir ⇒ 指着实验根目录时，
 * 页面读到的是 **0 局、0 对** ⇒ **「配对面板」在一整批实验上永远是空的**。
 *
 * 契约：
 *   ① 一个 data dir 的台账 = **它自己 + 它下面每一对目录**（实验布局的单一事实源）；
 *   ② 因此 Dashboard 能看见整个实验（逐局表 + 配对报告 + 归一化趋势）；
 *   ③ 目录布局的名字规则只有**一份**（runner 与服务端共用 ⇒ 不会各写一份而漂移）。
 */

import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evolutionHooks } from "../../src/evolution/web-view.js";
import { pairDirName, pairDirs, ledgerDirs } from "../../src/evolution/pair-layout.js";
import { planPairs } from "../../scripts/lib/pair-plan.js";

/** A metric row with the fields the view reads. */
function row(id: string, seed: number, arm: "control" | "treatment", perDay: number) {
	return {
		id,
		mode: "agent",
		status: "completed",
		startedAt: 1,
		durationMs: 1000,
		appVersion: "test",
		llmKind: "real",
		llmModel: "test-model",
		constructionDone: true,
		money: 1000,
		income: 100,
		netCashFlow: null,
		netCashFlowVerified: null,
		profitPerDay: null,
		operatingProfit: perDay * 400,
		operatingProfitPerDay: perDay,
		operatingProfitPerDecision: null,
		deliveredPerDecision: null,
		operatingProfitComplete: null,
		delivered: null,
		deliveredRun: 100,
		deliveredRunComplete: null,
		deliveredByCargo: null,
		lines: 1,
		gsErrors: 0,
		toolBudgetBlocks: 0,
		worldFrozenMs: null,
		simulatedDays: 400,
		horizonDays: 400,
		reachedHorizon: true,
		scenario: "prebuilt",
		scenarioReason: "ready",
		deliveredAtReady: null,
		vehicles: 1,
		stations: 2,
		decisions: 3,
		toolCalls: 10,
		toolFailures: 0,
		totalTokens: 1000,
		costTotal: 0,
		seed,
		arm,
		memory: arm === "treatment" ? { lessonsInjected: 2, strategiesInjected: 0, routeFactsInjected: 0 } : { lessonsInjected: 0, strategiesInjected: 0, routeFactsInjected: 0 },
	};
}

describe("实验布局的台账目录", () => {
	it("每一对目录的名字规则只有一份（runner 与服务端共用）", () => {
		expect(pairDirName(1, 11)).toBe("pair-1-seed11");
		expect(pairDirName(2, 33)).toBe("pair-2-seed33");
		// The runner's plan must use the same rule.
		const plan = planPairs({ root: "/tmp/x", n: 2, seeds: [11, 33], vary: "memory", armOrder: "ctl-first" });
		expect(plan.pairs[0]!.dir).toBe("/tmp/x/pair-1-seed11");
		expect(plan.pairs[1]!.dir).toBe("/tmp/x/pair-2-seed33");
	});

	it("一个 data dir 的台账 = 它自己 + 它下面每一对目录", () => {
		const root = mkdtempSync(join(tmpdir(), "pair-layout-"));
		try {
			mkdirSync(join(root, pairDirName(1, 11)), { recursive: true });
			mkdirSync(join(root, pairDirName(2, 33)), { recursive: true });
			mkdirSync(join(root, "not-a-pair"), { recursive: true });
			const dirs = ledgerDirs(root);
			expect(dirs).toContain(root);
			expect(dirs.filter((d) => d !== root).length).toBe(2);
			expect(pairDirs(root).length).toBe(2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Dashboard 要看得见整个实验", () => {
	it("指着实验根目录 ⇒ 逐局表与配对报告都有内容（不是 0 局 0 对）", () => {
		const root = mkdtempSync(join(tmpdir(), "exp-view-"));
		try {
			const pair = join(root, pairDirName(1, 11));
			mkdirSync(join(pair, "evolution"), { recursive: true });
			writeFileSync(
				join(pair, "evolution", "metrics.jsonl"),
				[
					JSON.stringify(row("ctl-11", 11, "control", 10)),
					JSON.stringify(row("trt-11", 11, "treatment", 18)),
				].join("\n") + "\n",
			);
			const hooks = evolutionHooks(root);
			const metrics = hooks.metrics() as Array<{ id: string }>;
			expect(metrics.length).toBe(2);
			const paired = hooks.paired() as { pairs: Array<{ seed: number }> };
			expect(paired.pairs.length).toBe(1);
			expect(paired.pairs[0]!.seed).toBe(11);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("实验还在跑时**后来才出现**的一对目录，页面也要看得见", () => {
		// 真机 2026-12-04：第三对跑完时，页面还是只有一对 ⇒ 目录清单被算了一次，
		// 而实验的目录是**后来才出现**的 ⇒ 每次请求都得重算。
		const root = mkdtempSync(join(tmpdir(), "exp-view-"));
		try {
			const pair = join(root, pairDirName(1, 11));
			mkdirSync(join(pair, "evolution"), { recursive: true });
			writeFileSync(
				join(pair, "evolution", "metrics.jsonl"),
				[
					JSON.stringify(row("ctl-11", 11, "control", 10)),
					JSON.stringify(row("trt-11", 11, "treatment", 18)),
				].join("\n") + "\n",
			);
			const hooks = evolutionHooks(root);
			expect((hooks.paired() as { pairs: unknown[] }).pairs.length).toBe(1);

			// The second pair shows up while the page is open.
			const pair2 = join(root, pairDirName(2, 33));
			mkdirSync(join(pair2, "evolution"), { recursive: true });
			writeFileSync(
				join(pair2, "evolution", "metrics.jsonl"),
				[
					JSON.stringify(row("ctl-33", 33, "control", 12)),
					JSON.stringify(row("trt-33", 33, "treatment", 20)),
				].join("\n") + "\n",
			);
			const paired = hooks.paired() as { pairs: Array<{ seed: number }> };
			expect(paired.pairs.length).toBe(2);
			expect(paired.pairs.map((p) => p.seed)).toEqual([11, 33]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("没有配对目录时，行为不变（只读它自己）", () => {
		const root = mkdtempSync(join(tmpdir(), "exp-view-"));
		try {
			mkdirSync(join(root, "evolution"), { recursive: true });
			writeFileSync(
				join(root, "evolution", "metrics.jsonl"),
				JSON.stringify(row("ctl-7", 7, "control", 10)) + "\n",
			);
			const hooks = evolutionHooks(root);
			expect((hooks.metrics() as unknown[]).length).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
