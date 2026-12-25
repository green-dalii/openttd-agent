/**
 * Unit tests — Phase 0b (#122): MDP feedback loop, reflection toolResult retry,
 * GS execution invariants, Admin framing, metering accuracy, and paired stats.
 *
 * 事实来源: docs/CODESIGN-AUDIT-2026-12-25.md §2.1–§2.3, Issue #122。
 */

import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDecisionLoop, type DecisionLoopCtx } from "../../src/agent/decision-loop.js";
import { extractPlanFromMessages } from "../../src/agent/loop.js";
import { createTools } from "../../src/agent/tools/index.js";
import { buildReflectionPrompt } from "../../src/evolution/reflect.js";
import { validateLesson } from "../../src/evolution/lessons.js";
import { runReflection } from "../../src/evolution/reflection-run.js";
import { requiredPairedSampleSize, mannWhitneyTwoSided } from "../../src/evolution/metrics.js";
import { pairedArmComparison } from "../../src/evolution/paired-arms.js";
import { normalizeRun } from "../../src/evolution/normalized.js";
import { FrameStreamParser } from "../../src/game/admin-protocol.js";
import { parseCompanyEconomy } from "../../src/game/payload-parsers.js";
import { createDeliveryMeter } from "../../src/game/delivery-meter.js";
import { createOperatingProfitLedger } from "../../src/game/operating-profit.js";
import { createProfitMeter } from "../../src/game/profit-meter.js";
import { WorldState } from "../../src/game/world-state.js";
import { rawToYmd, ymdToRaw } from "../../src/game/calendar.js";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { GameMetric } from "../../src/types.js";

describe("Phase 0b: MDP decision loop & tools", () => {
	it("preserves decision #1 actions inside decision #2 sinceLastDecision.actions", async () => {
		const seenContexts: unknown[] = [];
		const pendingActions: { tool: string; ok: boolean; summary: string }[] = [];
		let day = 10;
		let takes = 0;
		const runDecisionFake = vi.fn(async (_agent: unknown, _deps: unknown, o: { tracker?: { actions: { tool: string }[] } }) => {
			seenContexts.push(o.tracker ? { actions: [...o.tracker.actions] } : null);
			if (takes === 1) {
				pendingActions.push({ tool: "build_bus_route", ok: true, summary: "sent bus route 1->2" });
				day = 25;
			}
			return { plan: null };
		});
		let answered = 0;
		const ctx: DecisionLoopCtx = {
			deps: {
				state: {
					snapshot: () => ({
						date: { raw: day, year: 1950, month: 1, day: day },
						companies: new Map(),
						towns: [],
						recent: [],
						totalEvents: 0,
					}),
				},
			} as never,
			agent: {} as never,
			scheduler: {
				take: vi.fn(() => {
					takes++;
					if (takes === 1) return { trigger: "start" };
					if (takes === 2) return { trigger: "interval" };
					return null;
				}),
				count: vi.fn(() => takes),
				request: vi.fn(),
				markAnswered: vi.fn(() => {
					answered++;
				}),
				answeredCount: vi.fn(() => answered),
				budget: vi.fn(() => 12),
				budgetSpent: vi.fn(() => false),
			} as never,
			hub: { getPhase: () => "idle" } as never,
			telemetry: {
				decisionPoint: vi.fn(),
				snapshot: () => ({
					totals: { decisions: takes, toolCalls: 1, toolFailures: 0 },
					usage: { total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costTotal: 0 } },
				}),
			} as never,
			audit: { write: vi.fn() } as never,
			session: {
				appendAudit: vi.fn(),
				update: vi.fn(),
				addCheckpoint: vi.fn(),
				current: () => ({
					checkpoints: [],
					totals: { events: 0, decisions: 0, toolCalls: 0, toolFailures: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costTotal: 0 } },
					startedAt: Date.now(),
				}),
			} as never,
			getWeb: () => null,
			pendingActions,
			opts: { decisionTickMs: 1 },
			isStopRequested: () => takes >= 2,
			requestStop: () => {},
			executorFact: () => undefined,
			measurementWindow: () => ({ scoredFromGameDay: null, windowOpened: true }),
			routeActions: () => [],
			publishStage: vi.fn(),
			runDecision: runDecisionFake as never,
			now: () => Date.now(),
			gameDay: () => day,
			routesForContext: () => [],
		};

		await createDecisionLoop(ctx).run();
		expect(seenContexts.length).toBe(2);
		const second = seenContexts[1] as { actions: { tool: string }[] };
		expect(second.actions).toHaveLength(1);
		expect(second.actions[0]!.tool).toBe("build_bus_route");
	});

	it("extractPlanFromMessages does NOT cross a user prompt boundary into an older decision", () => {
		const msgs = [
			{ role: "user", content: "Decision 1" },
			{ role: "assistant", content: JSON.stringify({ goal: "old goal", wait_until: { game_days: 90 } }) },
			{ role: "user", content: "Decision 2" },
			{ role: "assistant", content: "No JSON plan this turn (budget exhausted)." },
		];
		expect(extractPlanFromMessages(msgs)).toBeNull();
	});

	it("set_route_vehicles uses per-route fleet size when job is specified on multi-route companies", async () => {
		const gsSent: string[] = [];
		const tools = createTools({
			state: {
				snapshot: () => ({
					companies: new Map([[0, { info: { name: "Co" }, stats: { vehicles: 7, stations: 4 } }]]),
					towns: [],
					date: null,
					recent: [],
					totalEvents: 0,
				}),
			} as never,
			sink: {
				rcon: () => {},
				gameScript: (json: string) => gsSent.push(json),
			},
			routeStats: () => [
				{ job: 101, vehicles: 3, profit: 100, waiting: 10, gameDate: 1 },
				{ job: 102, vehicles: 4, profit: 200, waiting: 20, gameDate: 1 },
			],
		});
		const tool = tools.find((t) => t.name === "set_route_vehicles")!;
		const res = await tool.execute("tc1", { job: 101, count: 5 });
		const details = res.details as { ok: boolean; summary: string; data: { direction: string; vehiclesBefore: number } };
		expect(details.ok).toBe(true);
		expect(details.data.vehiclesBefore).toBe(3);
		expect(details.data.direction).toBe("grow");
		expect(details.summary).toContain("grow: currently 3");
		expect(gsSent).toHaveLength(1);
	});
});

describe("Phase 0b: reflection toolResult closure, economic prompt, and speculation guard", () => {
	it("runReflection forwards toolResult messages back to the LLM on turn 2 after a validation rejection", async () => {
		const faux = createFauxCore({});
		const seenRoles: string[][] = [];
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("record_lesson", {
					text: "Always prefer short routes", // imperative -> rejected!
					outcome: { metric: "delivered", before: 0, after: 10 },
					evidence: ["seed 1"],
				}),
			]),
			fauxAssistantMessage("Done."),
		]);
		const wrappedStream: typeof faux.streamSimple = (model, context, opts) => {
			seenRoles.push(context.messages.map((m) => m.role));
			return faux.streamSimple(model, context, opts);
		};
		const dir = mkdtempSync(path.join(tmpdir(), "ottd-p0b-"));
		try {
			await runReflection({
				dataDir: dir,
				facts: {
					sessionId: "s1",
					seed: 1,
					summary: {
						money: 100000,
						delivered: 50,
						simulatedDays: 100,
						vehicleCount: 3,
						stationCount: 2,
						constructionDone: true,
						decisions: 2,
						toolCalls: 4,
						toolFailures: 0,
						durationMs: 10_000,
					},
					evidence: [],
				},
				streamFn: wrappedStream as never,
				model: faux.getModel() as never,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		expect(seenRoles.length).toBeGreaterThanOrEqual(2);
		expect(seenRoles[1]).toContain("toolResult");
	});

	it("buildReflectionPrompt renders operatingProfit, netCashFlow, and per-decision metrics", () => {
		const prompt = buildReflectionPrompt({
			sessionId: "s1",
			seed: 7,
			summary: {
				money: 120000,
				delivered: 400,
				simulatedDays: 200,
				operatingProfit: 6400,
				operatingProfitPerDay: 32,
				operatingProfitPerDecision: 1600,
				netCashFlow: -25000,
				profitPerDay: -125,
				deliveredPerDecision: 100,
				vehicleCount: 4,
				stationCount: 2,
				constructionDone: true,
				decisions: 4,
				toolCalls: 12,
				toolFailures: 0,
				durationMs: 20_000,
			},
			evidence: [],
		});
		expect(prompt.user).toContain("operating profit: 6400");
		expect(prompt.user).toContain("32.00/game day");
		expect(prompt.user).toContain("1600.00/decision");
		expect(prompt.user).toContain("net cash flow: -25000");
	});

	it("validateLesson rejects speculative wording via isSpeculative", () => {
		const verdict = validateLesson(
			{
				text: "Delivery probably dropped because trucks were slow",
				outcome: { metric: "operatingProfit", before: 0, after: 100 },
				evidence: ["route 101 earned 100"],
			},
			{ sessionId: "s1", seed: 1, now: 1 },
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) expect(verdict.reason).toMatch(/speculat/i);
	});
});

describe("Phase 0b: Bridge GS execution invariants & Admin framing", () => {
	const nut = readFileSync(path.join(process.cwd(), "src/game/squirrel/bridge-gs/main.nut"), "utf8");

	it("TryBuildStation giveup transitions _stage to done (no permanent deadlock)", () => {
		const idx = nut.indexOf("st\" + slot.label + \"_giveup");
		expect(idx).toBeGreaterThan(-1);
		const snippet = nut.slice(idx, idx + 120);
		expect(snippet).toContain('this._stage = "done"');
	});

	it("FindNextJob picks FIFO submission order rather than smallest job id", () => {
		const idx = nut.indexOf("function FindNextJob()");
		expect(idx).toBeGreaterThan(-1);
		const snippet = nut.slice(idx, idx + 320);
		expect(snippet).not.toContain("q.job < best.job");
	});

	it("Trim compares integer ASCII byte codes rather than Squirrel strings", () => {
		const idx = nut.indexOf("function Trim(s)");
		expect(idx).toBeGreaterThan(-1);
		const snippet = nut.slice(idx, idx + 300);
		expect(snippet).not.toContain('s[0] == " "');
		expect(snippet).toContain("32");
	});

	it("FrameStreamParser throws and resets on corrupt frame size < 3 instead of wedging", () => {
		const p = new FrameStreamParser();
		expect(() => p.push(new Uint8Array([0, 0, 5, 6]))).toThrow(/invalid frame size/i);
	});
});

describe("Phase 0b: Metering & statistics accuracy", () => {
	it("parseCompanyEconomy preserves old_economy[0].delivered_cargo", () => {
		const buf = new Uint8Array(1 + 8 + 8 + 8 + 2 + 12 + 12);
		const dv = new DataView(buf.buffer);
		dv.setUint8(0, 0);
		dv.setBigInt64(1, 50000n, true);
		dv.setBigInt64(9, 100000n, true);
		dv.setBigInt64(17, 1000n, true);
		dv.setUint16(25, 15, true); // cur delivered
		dv.setBigInt64(27, 80000n, true); // old[0].company_value
		dv.setUint16(35, 120, true); // old[0].perf
		dv.setUint16(37, 250, true); // old[0].delivered_cargo
		const parsed = parseCompanyEconomy(buf);
		expect(parsed.deliveredCargo).toBe(15);
		expect(parsed.deliveredLastQuarter).toBe(250);
	});

	it("delivery-meter does not double-count when Q2 reset arrives before date advances", () => {
		const m = createDeliveryMeter();
		m.observe(10, 100);
		// Q2 started on engine before Date packet updated: delivered dropped 100 -> 10
		m.observe(10, 10);
		// Date packet catches up to Q2, next reading is 15
		m.observe(11, 15);
		expect(m.total()).toBe(115); // NOT 125!
	});

	it("WorldState ignores pre-date company_economy in delivery-meter and cleans meters on company_remove", () => {
		const ws = new WorldState();
		ws.ingest({
			seq: 1,
			kind: "company_economy",
			ts: 1,
			payload: { id: 0, money: 1000n, loan: 1000n, income: 0n, deliveredCargo: 0 },
		});
		ws.ingest({ seq: 2, kind: "date", ts: 2, payload: { raw: ymdToRaw(1950, 1, 5), year: 1950, month: 1, day: 5 } });
		ws.ingest({
			seq: 3,
			kind: "company_economy",
			ts: 3,
			payload: { id: 0, money: 1000n, loan: 1000n, income: 0n, deliveredCargo: 42 },
		});
		const snap = ws.snapshot();
		expect(snap.companies.get(0)?.deliveredRun.complete).toBe(true);
		expect(snap.companies.get(0)?.deliveredRun.gaps).toBe(0);
	});

	it("operating-profit keeps Jan 1+ profit on year flip and handles recycled VehicleIDs", () => {
		const d = (yr: number, doy: number) => {
			const cal = yr - 1920;
			for (let i = 0; i < 400 * 366; i++) if (rawToYmd(i).year === cal) return i + (doy - 1);
			throw new Error("bad date");
		};
		const l = createOperatingProfitLedger();
		l.observe({ rawDate: d(1950, 300), vehicles: [] });
		l.observe({ rawDate: d(1950, 350), vehicles: [{ id: 8, profit: 500 }] });
		// Vehicle 8 sold -> retiredProfit = 500
		l.observe({ rawDate: d(1950, 355), vehicles: [] });
		// New vehicle reuses id 8, earns 300, then year flips to 1951 with Jan profit 40, then retires
		l.observe({ rawDate: d(1950, 360), vehicles: [{ id: 8, profit: 300 }] });
		l.observe({ rawDate: d(1951, 2), vehicles: [{ id: 8, profit: 40 }] });
		l.observe({ rawDate: d(1951, 10), vehicles: [] });
		const r = l.reading();
		expect(r.retired).toBe(2);
		expect(r.retiredProfit).toBe(840);
		expect(r.operatingProfit).toBe(840);
	});

	it("profit-meter fromSavegame baselines netCashFlow from initial savegame net assets", () => {
		const pm = createProfitMeter({ fromSavegame: true });
		pm.observe({ rawDate: ymdToRaw(1951, 1, 1), money: 50_000n, loan: 200_000n, income: 0n });
		pm.observe({ rawDate: ymdToRaw(1951, 3, 1), money: 65_000n, loan: 200_000n, income: 15_000n });
		expect(pm.reading().netCashFlow).toBe(15_000);
	});

	it("paired power formula uses one-sample paired factor (8*(cv/e)^2 + 2) instead of 2x unpaired 16", () => {
		expect(requiredPairedSampleSize(0.2, 0.2)).toBe(10);
		const mk = (seed: number, arm: "control" | "treatment", opd: number): GameMetric =>
			({
				id: `${seed}-${arm}`,
				seed,
				mode: "agent",
				status: "completed",
				startedAt: arm === "control" ? 1 : 2,
				durationMs: 1000,
				appVersion: "0.6.0",
				llmKind: "real",
				llmModel: "m",
				constructionDone: true,
				money: 100000,
				income: 100,
				netCashFlow: 0,
				netCashFlowVerified: null,
				profitPerDay: 0,
				operatingProfit: opd * 100,
				operatingProfitPerDay: opd,
				operatingProfitPerDecision: opd * 10,
				deliveredPerDecision: 10,
				operatingProfitComplete: true,
				delivered: 100,
				deliveredRun: 100,
				deliveredByCargo: null,
				deliveredRunComplete: true,
				gsErrors: 0,
				toolBudgetBlocks: 0,
				worldFrozenMs: 0,
				simulatedDays: 100,
				horizonDays: 100,
				reachedHorizon: true,
				scenario: "prebuilt",
				scenarioReason: "ready",
				deliveredAtReady: 0,
				vehicles: 3,
				stations: 2,
				decisions: 3,
				actionAnswers: 3,
				toolCalls: 6,
				toolFailures: 0,
				totalTokens: 1000,
				costTotal: 0,
				peakRequestTokens: 500,
				peakRequestTurn: 1,
				arm,
				memory: { lessonsInjected: arm === "treatment" ? 3 : 0, strategiesInjected: 0, routeFactsInjected: 0 },
			}) as GameMetric;
		const rep = pairedArmComparison([mk(1, "control", 10), mk(1, "treatment", 12), mk(2, "control", 10), mk(2, "treatment", 8)]);
		// diffs = [+2, -2], sd = sqrt(8), baseline = 10 -> pairedCv = sqrt(8)/10 ≈ 0.28284
		// paired requiredN = ceil(8 * (0.28284/0.2)^2) + 2 = ceil(16) + 2 = 18 (old unpaired was 32!)
		expect(rep.requiredN).toBe(18);
	});

	it("mannWhitneyTwoSided applies tie correction on zero-inflated samples", () => {
		// All zeros vs mostly zeros + positive values: tie correction narrows variance -> smaller p
		const a = [0, 0, 0, 0, 0, 0, 0, 0];
		const b = [0, 0, 0, 0, 5, 10, 20, 40];
		const p = mannWhitneyTwoSided(a, b)!;
		expect(p).toBeLessThan(0.04); // without tie correction sd is inflated and p > 0.05
	});

	it("normalizeRun uses actionAnswers (not raw decisions) as the per-decision denominator", () => {
		const n = normalizeRun({
			lines: 2,
			vehicles: 4,
			deliveredRun: 300,
			operatingProfit: 600,
			decisions: 10, // 7 failed provider calls + 3 answers
			actionAnswers: 3,
		} as GameMetric);
		expect(n.decisions).toBe(3);
		expect(n.deliveredPerDecision).toBe(100);
		expect(n.operatingProfitPerDecision).toBe(200);
	});
});
