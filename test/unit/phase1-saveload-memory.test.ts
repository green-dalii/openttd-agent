import { readBridgeGs } from "./helpers/bridge-gs-src.js";
/**
 * Phase 1 TDD (#123, linked to #107):
 *   1. BridgeV1 / ExecCore Save() / Load() for true counterfactual forks
 *   2. WorldState({ fromSavegame }) profit-meter baseline
 *   3. World-independent structured route features (distanceBand + population/production tier)
 *   4. Full-corpus on-demand recall() covering allLessons + routeFeatures
 *   5. Strategy library operatingProfitPerDay acceptance + autoPromoted experiment opt-in
 *   6. Atomic & content-hashed immutable dose snapshots
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorldState } from "../../src/game/world-state.js";
import { RouteLedger } from "../../src/agent/route-ledger.js";
import { makeSignalHub } from "../../src/agent/signal-hub.js";
import {
	distanceBandOf,
	formatRouteFactsForInjection,
	routeFactsFromLedger,
	saveRouteFacts,
	type RouteFact,
} from "../../src/evolution/route-facts.js";
import {
	routeFeatureKey,
	routeFeatureProviderFor,
} from "../../src/evolution/route-features.js";
import {
	loadMemory,
	recallLessons,
	recallMemory,
	renderRecallHit,
} from "../../src/evolution/memory.js";
import { appendLessons } from "../../src/evolution/store.js";
import { lessonId, type Lesson } from "../../src/evolution/lessons.js";
import {
	mergeStrategySamples,
	MIN_STRATEGY_PROFIT_PER_DAY,
	selectStrategies,
} from "../../src/evolution/strategies.js";
import { createReflectionTools } from "../../src/evolution/reflect-tools.js";
import {
	saveImmutableDoseSnapshot,
	snapshotDigest,
	snapshotMemoryLedger,
	verifyDoseSnapshot,
} from "../../scripts/lib/memory-snapshot.js";

const NOW = 1_700_000_000_000;

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "phase1-test-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function makeLesson(i: number, overrides: Partial<Lesson> = {}): Lesson {
	const text = overrides.text ?? `observed route trial ${i} delivered ${100 + i} units`;
	return {
		id: lessonId(text),
		text,
		outcome: { metric: "operatingProfitPerDay", before: 0, after: 10 + i },
		confidence: 0.5 + (i % 4) * 0.1,
		evidence: [`trial-${i} built on day ${20 + i}`, `route-${i} earned ${10 + i}/day`],
		sourceSessionId: `s${i}`,
		sourceSeed: i,
		createdAt: NOW - (100 - i) * 1000,
		...overrides,
	};
}

describe("Phase 1.1: BridgeV1 / ExecCore Save() & Load() (#123)", () => {
	const nut = readBridgeGs();

	it("BridgeV1 implements Save(), Load(version, data), and hydrates in Start()", () => {
		expect(nut).toMatch(/function Save\(\)/);
		expect(nut).toMatch(/function Load\(version,\s*data\)/);
		expect(nut).toContain("_loaded = null");
		expect(nut).toMatch(/function ApplyLoadedState\(\)/);
		expect(nut).toMatch(/function Start\(\)[\s\S]{0,400}?ApplyLoadedState\(\)/);
	});

	it("ExecCore implements ExportState() and ImportState(st) preserving routes, queue, and retiredJobs", () => {
		expect(nut).toMatch(/function ExportState\(\)/);
		expect(nut).toMatch(/function ImportState\(st\)/);
		const exportBody = nut.slice(nut.indexOf("function ExportState()"), nut.indexOf("function ImportState("));
		expect(exportBody).toContain("_doneJobs");
		expect(exportBody).toContain("_retiredJobs");
		expect(exportBody).toContain("_routes");
		expect(exportBody).toContain("_queue");
		expect(exportBody).toContain("_fleetReqs");
		expect(exportBody).toContain("_retireReqs");
	});

	it("BuildBusRoute and BuildFreightRoute acks include Manhattan tile distance", () => {
		const busFn = nut.slice(nut.indexOf("function BuildBusRoute("), nut.indexOf("function FreightRadius("));
		const freightFn = nut.slice(nut.indexOf("function BuildFreightRoute("), nut.indexOf("function FindDepotSite("));
		expect(busFn).toContain("DistanceManhattan");
		expect(freightFn).toContain("DistanceManhattan");
	});
});

describe("Phase 1.2: WorldState({ fromSavegame }) baselines profit meter (#123)", () => {
	it("treats first observation after savegame load as baseline 0 netCashFlow", () => {
		const ws = new WorldState({ fromSavegame: true });
		ws.ingest({ seq: 1, kind: "date", ts: 1, payload: { raw: 712_250, year: 1950, month: 3, day: 1 } });
		ws.ingest({
			seq: 2,
			kind: "company_economy",
			ts: 2,
			payload: { id: 0, money: 140_000n, loan: 300_000n, income: -40_000n, deliveredCargo: 50 },
		});
		expect(ws.snapshot().companies.get(0)?.profit?.netCashFlow).toBe(0);

		ws.ingest({
			seq: 3,
			kind: "company_economy",
			ts: 3,
			payload: { id: 0, money: 152_000n, loan: 300_000n, income: -28_000n, deliveredCargo: 75 },
		});
		expect(ws.snapshot().companies.get(0)?.profit?.netCashFlow).toBe(12_000);
	});
});

describe("Phase 1.3: World-independent structured route features (#123 / #107)", () => {
	it("classifies distance bands deterministically", () => {
		expect(distanceBandOf(12)).toBe("short");
		expect(distanceBandOf(30)).toBe("short");
		expect(distanceBandOf(31)).toBe("medium");
		expect(distanceBandOf(75)).toBe("medium");
		expect(distanceBandOf(76)).toBe("long");
	});

	it("captures distanceTiles & populationTier from GS ack into ledger -> routeFacts -> featureKey", () => {
		const world = new WorldState();
		const ledger = new RouteLedger();
		const hub = makeSignalHub({
			world,
			getWeb: () => null,
			getSession: () => null,
			routeLedger: ledger,
			getDecisionCount: () => 1,
			onPhaseChange: () => {},
			onNotableEvent: () => {},
		});
		hub.onEvent({
			seq: 1,
			kind: "gamescript",
			ts: 1,
			payload: {
				kind: "ack",
				cmd: "build_bus_route",
				job: 100,
				townA: 9,
				townB: 12,
				popA: 900,
				popB: 700,
				distance: 42,
			},
		});
		const facts = routeFactsFromLedger(ledger.all());
		expect(facts).toHaveLength(1);
		expect(facts[0]).toMatchObject({
			kind: "passenger",
			distanceTiles: 42,
			distanceBand: "medium",
			populationTier: "medium",
		});
		expect(routeFeatureKey({ ...facts[0]!, savedAt: NOW })).toBe("passenger:medium");
	});

	it("preserves legacy keys when distanceBand is absent and never includes map IDs", () => {
		const legacy: RouteFact = {
			kind: "freight",
			cargo: "COAL",
			fromIndustry: 4,
			toIndustry: 9,
			decision: 1,
			completed: true,
			savedAt: NOW,
		};
		const banded: RouteFact = { ...legacy, distanceTiles: 22, distanceBand: "short" };
		expect(routeFeatureKey(legacy)).toBe("freight:COAL");
		expect(routeFeatureKey(banded)).toBe("freight:COAL:short");
		expect(routeFeatureKey(banded)).not.toMatch(/\d/);
	});

	it("routeFeatureProviderFor injects world-independent summaries with zero raw map IDs", () => {
		saveRouteFacts(dir, [
			{
				kind: "passenger",
				from: 9,
				to: 12,
				decision: 1,
				completed: true,
				distanceTiles: 25,
				distanceBand: "short",
				vehicles: 3,
				waiting: 40,
				profit: 1200,
			},
			{
				kind: "freight",
				cargo: "COAL",
				fromIndustry: 14,
				toIndustry: 27,
				decision: 2,
				completed: true,
				distanceTiles: 60,
				distanceBand: "medium",
				vehicles: 4,
				waiting: 80,
				profit: 3400,
				delivered: 210,
			},
		]);
		expect(routeFeatureProviderFor(dir, false)()).toEqual([]);
		const lines = routeFeatureProviderFor(dir, true)();
		expect(lines).toHaveLength(2);
		const joined = lines.join("\n");
		expect(joined).toContain("passenger:short");
		expect(joined).toContain("freight:COAL:medium");
		expect(joined).not.toMatch(/towns\s+9->12|industry\s+14->27/);
	});

	it("formatRouteFactsForInjection uses 'cargo waiting' for freight routes", () => {
		const lines = formatRouteFactsForInjection([
			{
				kind: "freight",
				cargo: "COAL",
				fromIndustry: 2,
				toIndustry: 8,
				decision: 1,
				completed: true,
				vehicles: 4,
				waiting: 55,
				profit: 900,
				savedAt: NOW,
			},
		]);
		expect(lines[0]).toContain("55 cargo waiting");
		expect(lines[0]).not.toContain("passengers waiting");
	});
});

describe("Phase 1.4: Full-corpus on-demand recall() (#123)", () => {
	it("retains full lesson corpus in allLessons while capping opening injection", () => {
		const lessons = Array.from({ length: 15 }, (_, i) =>
			makeLesson(
				i,
				i === 0
					? {
							text: "unique anthracite depot stalled in 1951",
							evidence: ["cobalt-marker built on day 20", "route-0 earned 10/day"],
							confidence: 0.1,
						}
					: {},
			),
		);
		appendLessons(dir, lessons);
		saveRouteFacts(dir, [
			{
				kind: "freight",
				cargo: "COAL",
				fromIndustry: 1,
				toIndustry: 5,
				decision: 1,
				completed: true,
				distanceTiles: 45,
				distanceBand: "medium",
				vehicles: 3,
				waiting: 20,
				profit: 1800,
			},
		]);

		const mem = loadMemory(dir, { now: NOW, limit: 3, inject: true });
		expect(mem.lessons).toHaveLength(3);
		expect(mem.allLessons).toHaveLength(15);
		expect(mem.routeFeatures).toHaveLength(1);

		// Low-confidence lesson excluded from opening top-3 is STILL searchable via recall()!
		const hits = recallLessons(mem, { query: "anthracite depot" });
		expect(hits).toHaveLength(1);
		expect(hits[0]!.text).toContain("anthracite");

		// Evidence array is searchable and cleanly formatted
		const evHits = recallLessons(mem, { query: "cobalt-marker" });
		expect(evHits).toHaveLength(1);
		expect(renderRecallHit(evHits[0]!)).toContain("cobalt-marker built on day 20; route-0 earned 10/day");

		// recallMemory searches both lessons and routeFeatures
		const combined = recallMemory(mem, { query: "COAL medium" });
		expect(combined.some((h) => h.id === "feat:freight:COAL:medium")).toBe(true);

		// Control arm (--no-memory) loads nothing into allLessons or routeFeatures
		const off = loadMemory(dir, { now: NOW, inject: false });
		expect(off.allLessons).toEqual([]);
		expect(off.routeFeatures).toEqual([]);
	});

	it("runner.ts wires world-independent feature injection, recallMemory, and allLessons overflow hint", () => {
		const runnerSrc = readFileSync("src/agent/runner.ts", "utf8");
		expect(runnerSrc).toContain("routeFeatureProviderFor");
		expect(runnerSrc).toContain("recallMemory");
		expect(runnerSrc).toContain("memory.allLessons");
		expect(runnerSrc).toContain("fromSavegame: Boolean(cfg.savegame)");
	});
});

describe("Phase 1.5: Strategy library & reflection tool contract (#123)", () => {
	it("accepts StrategySample with finite operatingProfitPerDay even when profitPerDay is omitted", () => {
		const cards = mergeStrategySamples(
			[
				{
					action: "build_freight_route",
					params: { cargo: "COAL" },
					operatingProfitPerDay: MIN_STRATEGY_PROFIT_PER_DAY + 25,
					evidence: ["coal route earned +42/day"],
					sessionId: "s1",
					createdAt: NOW,
				},
				{
					action: "build_freight_route",
					params: { cargo: "COAL" },
					operatingProfitPerDay: MIN_STRATEGY_PROFIT_PER_DAY + 35,
					evidence: ["coal route earned +52/day"],
					sessionId: "s2",
					createdAt: NOW + 1000,
				},
			],
			[],
			NOW,
		);
		expect(cards).toHaveLength(1);
		expect(cards[0]!.operatingProfitPerDayPerRun).toHaveLength(2);
		expect(selectStrategies(cards)).toEqual([]);
		expect(selectStrategies(cards, { autoPromoted: true })).toHaveLength(1);
	});

	it("record_strategy description does not claim model must provide a measured value", () => {
		const tools = createReflectionTools(
			{ lessons: [], strategies: [], rejections: [] },
			{ sessionId: "s1", seed: 1, now: NOW },
		);
		const rec = tools.find((t) => t.name === "record_strategy")!;
		expect(rec.description).not.toMatch(/measured `value`/i);
	});
});

describe("Phase 1.6: Immutable content-hashed dose snapshots (#123)", () => {
	it("saves, hashes, verifies, and detects tampering on memory dose snapshots", () => {
		appendLessons(dir, [makeLesson(1)]);
		const snap = snapshotMemoryLedger(dir);
		const digest = snapshotDigest(snap);
		expect(digest).toMatch(/^[a-f0-9]{64}$/);

		const doseDir = path.join(dir, "doses", "dose-1");
		const saved = saveImmutableDoseSnapshot(doseDir, snap);
		expect(saved.digest).toBe(digest);
		expect(verifyDoseSnapshot(doseDir, digest).ok).toBe(true);

		// Tamper with a file inside the saved dose snapshot
		writeFileSync(path.join(doseDir, "lessons.jsonl"), "tampered\n", "utf8");
		const check = verifyDoseSnapshot(doseDir, digest);
		expect(check.ok).toBe(false);
		expect(check.actualDigest).not.toBe(digest);
	});
});
