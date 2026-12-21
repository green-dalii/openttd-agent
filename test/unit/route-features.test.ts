/**
 * Route feature layer (Issue #107 P2, step 1): world-independent features
 * aggregated over the existing route ledger facts, with a deterministic
 * integrator. No town/industry ids may enter a key; missing readings are
 * counted, never folded to zero; immature groups (too few measured facts)
 * are named as such instead of being ranked.
 *
 * Fixture provenance: first 10 lines of a real route-facts.jsonl from the
 * fork collection (seed 2005, arm B, 2026-12-17) — copied verbatim, not
 * hand-written (AGENTS.md §5 fixture rule).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { RouteFact } from "../../src/evolution/route-facts.js";
import {
	routeFeatureKey,
	summarizeRouteFeatures,
	formatRouteFeatureSummary,
	ROUTE_FEATURE_MATURE_MIN_MEASURED,
} from "../../src/evolution/route-features.js";

function loadFixture(): RouteFact[] {
	const raw = readFileSync(new URL("../fixtures/route-facts-fork2005.jsonl", import.meta.url), "utf8");
	return raw
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as RouteFact);
}

describe("route features: world-independent keys", () => {
	it("key 由 kind(+cargo) 决定，两端 id 不同不换键", () => {
		const facts = loadFixture();
		const coal = facts.filter((f) => f.cargo === "COAL");
		expect(coal.length).toBeGreaterThan(1);
		const keys = new Set(coal.map(routeFeatureKey));
		expect(keys.size).toBe(1);
		expect([...keys][0]).toBe("freight:COAL");
		const pax = facts.find((f) => f.kind === "passenger")!;
		expect(routeFeatureKey(pax)).toBe("passenger");
	});

	it("键里绝不含城镇/产业 id（世界依赖）", () => {
		for (const f of loadFixture()) {
			expect(routeFeatureKey(f)).not.toMatch(/\d/);
		}
	});
});

describe("route features: integrator over the real fixture", () => {
	const groups = summarizeRouteFeatures(loadFixture());
	const byKey = new Map(groups.map((g) => [g.key, g]));

	it("COAL 组：6 条事实、6 条有利润读数、均值利润手算一致", () => {
		const g = byKey.get("freight:COAL")!;
		expect(g.facts).toBe(6);
		expect(g.measured).toBe(6);
		expect(g.meanProfit).toBeCloseTo(385.3333, 3);
		expect(g.completedRate).toBeCloseTo(5 / 6, 3);
	});

	it("交付量：测到的与归不出来的分开数，归不出不折成 0", () => {
		const g = byKey.get("freight:COAL")!;
		expect(g.deliveredMeasured).toBe(1);
		expect(g.deliveredUnattributed).toBe(5);
		expect(g.meanDelivered).not.toBe(0);
	});

	it("样本太少的组标 mature:false 且不给排名依据（无 CI）", () => {
		const grai = byKey.get("freight:GRAI")!;
		expect(grai.measured).toBe(1);
		expect(grai.mature).toBe(false);
		expect(grai.meanProfitCi95).toBeNull();
		expect(ROUTE_FEATURE_MATURE_MIN_MEASURED).toBeGreaterThan(1);
	});

	it("成熟组有 bootstrap CI 且包含均值", () => {
		const coal = byKey.get("freight:COAL")!;
		expect(coal.mature).toBe(true);
		expect(coal.meanProfitCi95).not.toBeNull();
		const [lo, hi] = coal.meanProfitCi95!;
		expect(lo).toBeLessThanOrEqual(coal.meanProfit!);
		expect(hi).toBeGreaterThanOrEqual(coal.meanProfit!);
	});

	it("没测到利润的事实只计 facts 不计 measured（缺失不折零）", () => {
		const sparse: RouteFact[] = [
			{ kind: "passenger", decision: 0, completed: true, savedAt: 1 },
			{ kind: "passenger", decision: 1, completed: false, savedAt: 2, profit: 10, vehicles: 2, waiting: 0 },
		];
		const [g] = summarizeRouteFeatures(sparse);
		expect(g!.facts).toBe(2);
		expect(g!.measured).toBe(1);
		expect(g!.meanProfit).toBe(10);
	});

	it("空输入给空组（不造数据）", () => {
		expect(summarizeRouteFeatures([])).toEqual([]);
	});
});

describe("route features: 注入句仍是事实句（无建议词）", () => {
	it("format 输出不含 prefer/should/建议类词，且数字与组汇总一致", () => {
		const text = formatRouteFeatureSummary(summarizeRouteFeatures(loadFixture())).join("\n");
		expect(text).not.toMatch(/prefer|should|recommend|建议|应该优先/i);
		expect(text).toContain("freight:COAL");
		expect(text).toContain("6 measured");
	});
});
