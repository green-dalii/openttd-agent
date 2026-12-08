/**
 * The Compare payload (server side) — B4/B5.
 *
 * 职责: 锁定 `buildCompareView` 的**搬运**性质与**缺失**语义。
 * 为什么值得单测:
 *   1. **它不重算**：四轴来自 `buildScorecard`，配对判定来自 `pairedComparison`，
 *      排除原因来自 `metricExclusion`；本模块只搬运（页面也不许重算）。
 *   2. **缺失 ≠ 0**：没价目表的模型 `costPerRun` 是 `null`（"没测到"），不是 $0。
 *   3. **结局词表是服务端的**（B5）：十类成因按服务端给的 `code/label/hint` 出现在
 *      载荷里，页面照抄即可，不必自己再写一份词表。
 *
 * 禁止: 在此断言页面的 DOM 结构。
 */

import { describe, expect, it } from "vitest";
import { buildCompareView } from "../../src/evolution/compare-view.js";
import type { GameMetric } from "../../src/evolution/metrics.js";

/** One metric row; the fields the compare view reads. */
function row(over: Partial<GameMetric> = {}): GameMetric {
	return {
		id: "run-1",
		seed: 7,
		mode: "agent",
		status: "completed",
		startedAt: 1,
		durationMs: 1000,
		appVersion: "test",
		llmKind: "real",
		llmModel: "model-a",
		constructionDone: true,
		money: 1000,
		income: 100,
		delivered: 50,
		deliveredRun: 50,
		deliveredRunComplete: true,
		gsErrors: 0,
		toolBudgetBlocks: 0,
		worldFrozenMs: null,
		simulatedDays: 10,
		horizonDays: 10,
		reachedHorizon: true,
		scenario: "freeform",
		stations: 2,
		vehicles: 3,
		decisions: 4,
		toolCalls: 8,
		toolFailures: 1,
		totalTokens: 1000,
		costTotal: 0.5,
		costKnown: true,
		manifest: { servedModel: "model-a", backend: "agent" },
		...over,
	} as unknown as GameMetric;
}

describe("buildCompareView", () => {
	it("groups the runs by the model that served them", () => {
		const payload = buildCompareView([
			row({ id: "r1" }),
			row({ id: "r2", llmModel: "model-b", manifest: { servedModel: "model-b", backend: "agent" } as never }),
		]);
		expect(payload.models.map((m) => m.model).sort()).toEqual(["model-a", "model-b"]);
		expect(payload.runs.length).toBe(2);
	});

	it("lists the excluded runs with a reason (never silently drops them)", () => {
		const payload = buildCompareView([
			row({ id: "r1" }),
			// 没跑到视界才是「被人停掉」（2026-12-08）。
			row({ id: "r2", blockedByPause: true, pausedBy: "agent", reachedHorizon: false }),
		]);
		expect(payload.exclusions.length).toBeGreaterThan(0);
		expect(payload.exclusions[0]!.reason).toMatch(/paused/i);
		expect(payload.exclusions[0]!.count).toBe(1);
	});

	it("reports an unpriced model's cost as missing, not as zero", () => {
		const payload = buildCompareView([row({ costKnown: false, costTotal: 0 })]);
		expect(payload.models[0]!.efficiency.costPerRun).toBeNull();
	});

	it("carries the outcome classes with the server's own names", () => {
		const payload = buildCompareView([
			row({ id: "r1", deliveredRun: 50 }),
			row({ id: "r2", deliveredRun: 0, constructionDone: true }),
			row({ id: "r3", deliveredRun: 0, constructionDone: false }),
			row({ id: "r4", deliveredRun: 0, toolCalls: 3, toolFailures: 3 }),
			// 没跑到视界才是「被人停掉/世界冻住」（2026-12-08）。
			row({ id: "r5", blockedByPause: true, reachedHorizon: false }),
			row({ id: "r6", worldFrozen: true, reachedHorizon: false }),
			row({ id: "r7", reachedHorizon: false }),
			row({ id: "r8", reachedHorizon: false, totalTokens: 120, manifest: { servedModel: "model-a", backend: "agent", tokenLimit: 100 } as never }),
			row({ id: "r9", reachedHorizon: false, costTotal: 2, costKnown: true, manifest: { servedModel: "model-a", backend: "agent", costLimit: 1 } as never }),
			row({ id: "r10", deliveredRun: null }),
		]);
		const dist = payload.models[0]!.stability.outcomeDistribution;
		const codes = dist.map((d) => d.code).sort();
		expect(codes).toEqual([
			"cost_cap",
			"delivered",
			"delivered_nothing",
			"no_construction",
			"paused_by_agent",
			"refused",
			"token_cap",
			"unknown",
			"wall_clock_cap",
			"world_frozen",
		]);
		// Every class carries a name and an explanation: the page shows them verbatim.
		for (const d of dist) {
			expect(d.label.trim().length).toBeGreaterThan(0);
			expect(d.hint.trim().length).toBeGreaterThan(0);
		}
	});

	it("filters by model, seed and backend (the same set the axes describe)", () => {
		const rows = [
			row({ id: "r1", seed: 7 }),
			row({ id: "r2", seed: 8 }),
			row({ id: "r3", seed: 7, manifest: { servedModel: "model-a", backend: "harness" } as never }),
		];
		expect(buildCompareView(rows, { seed: 7 }).runs.map((r) => r.id)).toEqual(["r1", "r3"]);
		expect(buildCompareView(rows, { backend: "harness" }).runs.map((r) => r.id)).toEqual(["r3"]);
		expect(buildCompareView(rows, { models: ["model-a"] }).runs.length).toBe(3);
		expect(buildCompareView(rows, { models: ["nope"] }).runs.length).toBe(0);
	});
});

/**
 * 2026-11-01 评估结论：观测面**不进** `scaffoldHash`（它在跑之前算不出来，
 * 且会让哈希随 seed 变化、毁掉预览）。
 *
 * 2026-11-02 修正：跨局比较**不能**用 `payloadShapeHash` 当触发器 —— 它含世界
 * （城镇名、产业清单），**每个 seed 都不同** ⇒ 拿它比较会把"同代码、不同世界"
 * 误报成"不是同一个问题"（假警报比没警报更坏）。触发器改为两枚**跨 seed 稳定**
 * 的指纹：`scaffoldHash`（提示词 + 工具）与 `observationShapeHash`（观测面的
 * **结构**）；payload 形状只作记录。
 */
describe("Compare: did the compared runs answer the same question?", () => {
	function run(
		id: string,
		model: string,
		scaffold: string | null,
		observation: string | null,
		payloadShape: string | null = null,
		policy: string | null = null,
	) {
		return {
			id,
			seed: 7,
			llmModel: model,
			status: "completed",
			deliveredRun: 100,
			simulatedDays: 300,
			manifest: {
				backend: "native",
				...(scaffold ? { scaffoldHash: scaffold } : {}),
				...(observation ? { observationShapeHash: observation } : {}),
				...(payloadShape ? { payloadShapeHash: payloadShape } : {}),
				...(policy ? { observationPolicy: policy } : {}),
			},
		} as never;
	}

	it("reports no difference when every run shares both fingerprints", () => {
		const view = buildCompareView([
			run("a", "m1", "aaaa1111", "bbbb2222"),
			run("b", "m2", "aaaa1111", "bbbb2222"),
		]);
		expect(view.surface.differs).toBe(false);
		expect(view.surface.observationShapeHashes).toEqual(["bbbb2222"]);
	});

	it("puts a different observation surface into another group (never compares them)", () => {
		// 2026-11-02（用户决定 (b)）：不同观测面的局**不再被放在一起比**——它们
		// 各自成组，页面只比选中的那一组。
		const view = buildCompareView([
			run("a", "m1", "aaaa1111", "bbbb2222"),
			run("b", "m2", "aaaa1111", "cccc3333"),
		]);
		expect(view.groups).toHaveLength(2);
		expect(view.surface.differs).toBe(false); // 选中的组内部是同一个问题
		expect(view.surface.observationShapeHashes).toHaveLength(1);
		// 另一组的局必须被披露，不能静默消失。
		expect(view.runsOutsideGroup).toBe(1);
	});

	it("a payload shape that differs is NOT a difference (it contains the world)", () => {
		// Same code, different seed ⇒ the real payloads differ (different town
		// names) ⇒ the question is still the same question.
		const view = buildCompareView([
			run("a", "m1", "aaaa1111", "bbbb2222", "dddd4444"),
			run("b", "m2", "aaaa1111", "bbbb2222", "eeee5555"),
		]);
		expect(view.surface.differs).toBe(false);
		// It is still reported, for the record.
		expect(view.surface.payloadShapeHashes).toEqual(["dddd4444", "eeee5555"]);
	});

	it("puts a different observation POLICY into another group (a different slice of the world)", () => {
		// Same scaffold, same fact structure - but one run saw all 26 towns and
		// the other only the ten biggest. That is a different question.
		const view = buildCompareView([
			run("a", "m1", "aaaa1111", "bbbb2222", null, "towns=all"),
			run("b", "m2", "aaaa1111", "bbbb2222", null, "towns=top10"),
		]);
		expect(view.groups).toHaveLength(2);
		const policies = view.groups.map((g) => g.observationPolicy).sort();
		expect(policies).toEqual(["towns=all", "towns=top10"]);
	});

	it("ignores runs that recorded no hash (not measured is not a difference)", () => {
		const view = buildCompareView([
			run("a", "m1", "aaaa1111", "bbbb2222"),
			run("b", "m2", null, null),
		]);
		expect(view.surface.differs).toBe(false);
		expect(view.surface.scaffoldHashes).toEqual(["aaaa1111"]);
	});
});

describe("buildCompareView：配对判定按轴给（Issue #87）", () => {
	it("两个模型被选中时，载荷带上每个可配对指标的判定", () => {
		const rows = [1, 2, 3].flatMap((seed) => [
			row({ id: `a${seed}`, llmModel: "model-a", manifest: { servedModel: "model-a", backend: "agent" } as never, seed, deliveredRun: 200, simulatedDays: 100 }),
			row({ id: `b${seed}`, llmModel: "model-b", manifest: { servedModel: "model-b", backend: "agent" } as never, seed, deliveredRun: 100, simulatedDays: 100 }),
		]);
		const payload = buildCompareView(rows, { models: ["model-a", "model-b"] });
		expect(Array.isArray(payload.comparisons)).toBe(true);
		const ids = payload.comparisons.map((c) => c.metricId);
		expect(ids).toContain("ability.deliveredPerGameDay");
		expect(ids).toContain("efficiency.deliveredPerMillionTokens");
		expect(ids).toContain("stability.toolFailureRate");
		for (const c of payload.comparisons) {
			expect(c.axisLabel.length).toBeGreaterThan(0);
			expect(c.unit.length).toBeGreaterThan(0);
			// 「谁更好」要么是模型名（服务端说的），要么是 null（不可判定 / 无好坏方向）。
			expect(c.betterModel === null || typeof c.betterModel === "string").toBe(true);
		}
		// 能力轴：A 交付更多 ⇒ A 更好（方向由服务端给出）。
		const ability = payload.comparisons.find((c) => c.metricId === "ability.deliveredPerGameDay");
		expect(ability?.betterWhen).toBe("higher");
		expect(ability?.betterModel).toBe("model-a");
		// 站点数不带好坏方向。
		const stations = payload.comparisons.find((c) => c.metricId === "ability.stations");
		expect(stations?.betterWhen).toBeNull();
		expect(stations?.betterModel).toBeNull();
	});

	it("没选两个模型时没有配对判定（不猜）", () => {
		const payload = buildCompareView([row({ id: "r1" })]);
		expect(payload.comparisons).toEqual([]);
		expect(payload.comparison).toBeNull();
	});
});

/* ==========================================================================
 * 逐局的归一化读数（阶段 D）：Compare 页的"每条线 / 每辆车"要能看到**每一局**，
 * 不只是模型均值（均值背后的每一局是什么，是读者要自己核对的事）。
 *
 * 派生在**服务端**做（`normalizeRun` 是唯一口径）⇒ 页面不重算。
 * ====================================================================== */
describe("compare payload: 逐局的归一化读数", () => {
	it("每一局带着它自己的每线 / 每车读数", () => {
		const view = buildCompareView([
			row({ id: "run-1", lines: 4, deliveredRun: 400, vehicles: 8, operatingProfit: 1200 }),
		]);
		const run = view.runs[0]!;
		expect(run.lines).toBe(4);
		expect(run.deliveredPerLine).toBeCloseTo(100, 6);
		expect(run.operatingProfitPerLine).toBeCloseTo(300, 6);
		expect(run.deliveredPerVehicle).toBeCloseTo(50, 6);
		expect(run.operatingProfitPerVehicle).toBeCloseTo(150, 6);
	});

	it("没建线的局在这四条轴上不可比（null），不是 0", () => {
		const view = buildCompareView([row({ id: "run-1", lines: 0, deliveredRun: 0, vehicles: 0 })]);
		const run = view.runs[0]!;
		expect(run.lines).toBe(0);
		expect(run.deliveredPerLine).toBeNull();
		expect(run.deliveredPerVehicle).toBeNull();
	});

	it("老局没有 lines 读数 ⇒ 每线读数不可判定（null），不折零", () => {
		const view = buildCompareView([row({ id: "old", deliveredRun: 50, vehicles: 3 })]);
		const run = view.runs[0]!;
		expect(run.lines).toBeNull();
		expect(run.deliveredPerLine).toBeNull();
		expect(run.deliveredPerVehicle).toBeCloseTo(50 / 3, 6);
	});
});
