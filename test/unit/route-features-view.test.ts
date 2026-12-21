/**
 * Evolution view carries the route feature groups (Issue #107 P2 step 1b):
 * server computes, page displays. Facts from every ledger dir are unioned
 * and deduped by the ledger's own fact key (a dose fact restored into many
 * arms is ONE observation, not many) — the same key `saveRouteFacts` uses
 * for idempotent appends.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { dedupeRouteFacts } from "../../src/evolution/route-facts.js";
import type { RouteFact } from "../../src/evolution/route-facts.js";
import { evolutionViewForDirs } from "../../src/evolution/web-view.js";

function fact(over: Partial<RouteFact>): RouteFact {
	return { kind: "freight", cargo: "COAL", decision: 1, completed: true, savedAt: 1, vehicles: 3, waiting: 10, profit: 100, ...over };
}

function writeFacts(dir: string, facts: RouteFact[]): void {
	mkdirSync(join(dir, "evolution"), { recursive: true });
	writeFileSync(join(dir, "evolution", "route-facts.jsonl"), facts.map((f) => JSON.stringify(f)).join("\n") + "\n");
}

describe("dedupeRouteFacts: 同 factKey 只留一条，不同利润读数是两次观测", () => {
	it("同键同读数 → 1；同键异利润 → 2（新信息不静默丢弃）", () => {
		const a = fact({ profit: 100 });
		const b = fact({ profit: 100, savedAt: 2 });
		const c = fact({ profit: 250, savedAt: 3 });
		expect(dedupeRouteFacts([a, b]).length).toBe(1);
		expect(dedupeRouteFacts([a, c]).length).toBe(2);
	});
});

describe("evolutionViewForDirs.routeFeatures", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "routefeat-view-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("两目录的同一剂量事实只计一次，自有事实全计", () => {
		const dose = fact({ profit: 372, fromIndustry: 41, toIndustry: 44 });
		const ownA = fact({ profit: 500, fromIndustry: 1, toIndustry: 2 });
		const ownB = fact({ profit: -50, fromIndustry: 3, toIndustry: 4 });
		writeFacts(join(root, "a"), [dose, ownA]);
		writeFacts(join(root, "b"), [{ ...dose, savedAt: 9 }, ownB]);
		const view = evolutionViewForDirs([join(root, "a"), join(root, "b")]);
		const coal = view.routeFeatures.find((g) => g.key === "freight:COAL")!;
		expect(coal).toBeDefined();
		expect(coal.facts).toBe(3);
		expect(coal.measured).toBe(3);
	});

	it("没有 route-facts 的目录给空组（不造数据、不报错）", () => {
		const view = evolutionViewForDirs([join(root, "nothing")]);
		expect(view.routeFeatures).toEqual([]);
	});
});
