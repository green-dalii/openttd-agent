/**
 * Phase 2a TDD (#124 — RL Environment Co-Design):
 *   1. Decouple GS implicit heuristics: remove forced max-loan in ExecCore.Tick,
 *      expose explicit `set_loan`, add optional `engine`/`initial_vehicles`/`order_mode`
 *      to build tools, and add `cancel_job`.
 *   2. Close online credit assignment & observation asymmetries:
 *      - `freightAttribution` in `decision-context` & `inspect_route`
 *      - `loop.ts` keeps `cargo` block when catalog/industrySites/links exist
 *      - `capabilities()` `TOOL_WIRING` gates all `gameScriptAwait`-dependent tools
 *      - `score` block exposes `operatingProfit` / `operatingProfitPerGameDay` and
 *        subtracts `deliveredAtReady` in `prebuilt` mode
 *   3. Objective alignment: `SYSTEM_PROMPT` states aligned economic objective
 *      (operatingProfitPerGameDay primary + deliveredRun companion) and removes
 *      stale company-name phase and forced-loan falsehoods while obeying J1–J4.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgent, SYSTEM_PROMPT } from "../../src/agent/runtime.js";
import { createTools } from "../../src/agent/tools/index.js";
import { ACTION_EFFECTS, TOOL_WIRING } from "../../src/agent/tools/catalog.js";
import { STRATEGY_ACTIONS } from "../../src/evolution/strategies.js";
import { joinRoutesWithLedger, formatRouteStats } from "../../src/agent/route-stats.js";
import { projectScore } from "../../src/agent/score.js";
import { runDecision } from "../../src/agent/loop.js";
import { agentDecisionAgent } from "../../src/agent/decision-agent.js";
import { emptyTracker } from "../../src/agent/decision-context.js";
import type { AgentDeps, CommandSink, StateReader } from "../../src/agent/types.js";
import type { WorldSnapshot } from "../../src/game/world-state.js";

function fakeState(overrides: Partial<WorldSnapshot> = {}): StateReader {
	return {
		snapshot: () => ({
			date: { raw: 712_250, year: 1950, month: 3, day: 1 },
			companies: new Map(),
			recent: [],
			totalEvents: 0,
			towns: [],
			townsTotal: null,
			industries: [],
			industriesTotal: null,
			industrySites: [],
			cargoCatalog: [],
			freightLinks: [],
			cargoTotals: [],
			engines: [],
			companyCargo: null,
			...overrides,
		}),
	};
}

function fakeDeps(over: Partial<AgentDeps> = {}): {
	deps: AgentDeps;
	sent: string[];
} {
	const sent: string[] = [];
	const sink: CommandSink = {
		gameScript: (j) => sent.push(j),
		rcon: () => {},
	};
	return {
		deps: { sink, state: fakeState(), ...over },
		sent,
	};
}

describe("Phase 2a.1: Decouple GS implicit heuristics (#124)", () => {
	const nut = readFileSync("src/game/squirrel/bridge-gs/main.nut", "utf8");

	it("ExecCore.Tick no longer forces max-loan automatically when starting a job", () => {
		const tickStart = nut.indexOf("function Tick()");
		const tickEnd = nut.indexOf("function FindNextJob()", tickStart);
		const tickBody = nut.slice(tickStart, tickEnd);
		expect(tickBody).not.toContain("GSCompany.SetLoanAmount(maxLoan)");
	});

	it("BridgeV1 dispatches set_loan and cancel_job, and ExecCore honors engine / initial_vehicles / order_mode", () => {
		expect(nut).toMatch(/cmd == "set_loan"/);
		expect(nut).toMatch(/cmd == "cancel_job"/);
		expect(nut).toMatch(/function SetLoan\(/);
		expect(nut).toMatch(/function CancelJob\(/);
		expect(nut).toContain("OF_FULL_LOAD_ANY");
		expect(nut).toContain("_reqEngine");
		expect(nut).toContain("_reqVehicles");
		expect(nut).toContain("_reqOrderMode");
	});

	it("set_loan tool sends cmd set_loan and reports GS confirmation", async () => {
		const gameScriptAwait = vi.fn().mockResolvedValue({
			ok: true,
			data: { company: 0, loan: 100_000, money: 200_000, maxLoan: 300_000, loanInterval: 10_000 },
		});
		const { deps } = fakeDeps({
			sink: { gameScript: () => {}, rcon: () => {}, gameScriptAwait },
		});
		const tool = createTools(deps).find((t) => t.name === "set_loan")!;
		expect(tool).toBeDefined();
		expect(tool.executionMode).toBe("sequential");
		expect(ACTION_EFFECTS.set_loan).toBe("write");
		expect(STRATEGY_ACTIONS).toContain("set_loan");

		const res = await tool.execute("t1", { amount: 100_000 });
		expect(JSON.parse(String(gameScriptAwait.mock.calls[0]![0]))).toMatchObject({
			cmd: "set_loan",
			company: 0,
			amount: 100_000,
		});
		expect(res.details.ok).toBe(true);
		expect(res.details.summary).toContain("100000");
	});

	it("cancel_job tool sends cmd cancel_job and reports GS result", async () => {
		const gameScriptAwait = vi.fn().mockResolvedValue({
			ok: true,
			data: { job: 102, status: "cancelled_queued" },
		});
		const { deps } = fakeDeps({
			sink: { gameScript: () => {}, rcon: () => {}, gameScriptAwait },
		});
		const tool = createTools(deps).find((t) => t.name === "cancel_job")!;
		expect(tool).toBeDefined();
		expect(tool.executionMode).toBe("sequential");
		expect(ACTION_EFFECTS.cancel_job).toBe("write");
		expect(STRATEGY_ACTIONS).toContain("cancel_job");

		const res = await tool.execute("t2", { job: 102 });
		expect(JSON.parse(String(gameScriptAwait.mock.calls[0]![0]))).toMatchObject({
			cmd: "cancel_job",
			company: 0,
			job: 102,
		});
		expect(res.details.ok).toBe(true);
		expect(res.details.summary).toContain("cancelled_queued");
	});

	it("build_bus_route and build_freight_route forward optional engine, initial_vehicles, order_mode", async () => {
		const { deps, sent } = fakeDeps();
		const tools = createTools(deps);
		const bus = tools.find((t) => t.name === "build_bus_route")!;
		const freight = tools.find((t) => t.name === "build_freight_route")!;

		await bus.execute("b1", {
			from_town: 1,
			to_town: 2,
			engine: 116,
			initial_vehicles: 4,
			order_mode: "full_load_any",
		});
		await freight.execute("f1", {
			cargo: "COAL",
			from_industry: 10,
			to_industry: 20,
			engine: 123,
			initial_vehicles: 5,
			order_mode: "full_load_any",
		});

		expect(JSON.parse(sent[0]!)).toMatchObject({
			cmd: "build_bus_route",
			townA: 1,
			townB: 2,
			engine: 116,
			initial_vehicles: 4,
			order_mode: "full_load_any",
		});
		expect(JSON.parse(sent[1]!)).toMatchObject({
			cmd: "build_freight_route",
			cargo: "COAL",
			from_industry: 10,
			to_industry: 20,
			engine: 123,
			initial_vehicles: 5,
			order_mode: "full_load_any",
		});
	});
});

describe("Phase 2a.2: Online credit assignment & observation asymmetries (#124)", () => {
	it("inspect_route and joinRoutesWithLedger surface freight endpoints and attributed deliveries", async () => {
		const stats = [
			{ job: 1000, vehicles: 2, profit: 1400, waiting: 35, gameDate: 712_300, cargoCarried: "COAL" },
		];
		const ledger = [
			{ order: { kind: "freight" as const, job: 1000, fromIndustry: 16, toIndustry: 52, cargo: "COAL" } },
		];
		const deliveredByJob = new Map<number, { amount: number | null; reason: string | null }>([
			[1000, { amount: 240, reason: null }],
		]);

		const joined = joinRoutesWithLedger(stats, ledger, deliveredByJob);
		expect(joined[0]).toMatchObject({
			job: 1000,
			fromIndustry: 16,
			toIndustry: 52,
			cargoCarried: "COAL",
			delivered: 240,
		});
		expect(formatRouteStats(joined[0]!)).toContain("COAL");
		expect(formatRouteStats(joined[0]!)).toContain("delivered 240");

		const { deps } = fakeDeps({
			routeStats: () => stats,
			freightAttribution: () => ({
				routes: [
					{
						job: 1000,
						cargo: "COAL",
						toIndustry: 52,
						amount: 240,
						reason: null,
						derived: true,
						basis: "unique_line_to_industry",
					},
				],
				unattributed: [],
			}),
		});
		const inspect = createTools(deps).find((t) => t.name === "inspect_route")!;
		expect(inspect.description).not.toMatch(/bus line/i);
		const res = await inspect.execute("i1", { job: 1000 });
		expect(res.details.ok).toBe(true);
		expect(res.details.summary).toContain("delivered 240");
	});

	it("loop.ts retains cargo block when cargoCatalog/industrySites/freightLinks are populated even if totals/industries are empty", async () => {
		const { deps } = fakeDeps({
			state: fakeState({
				cargoCatalog: [{ label: "COAL", freight: true, producers: [16], consumers: [52] }],
				industrySites: [
					{ id: 16, name: "Mine", x: 10, y: 10 },
					{ id: 52, name: "Plant", x: 30, y: 20 },
				],
				freightLinks: [{ cargo: "COAL", producer: 16 }],
			}),
		});
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage("ok")]);
		const { agent } = createAgent({ deps, streamFn: faux.streamSimple, model: faux.getModel() });
		await runDecision(agentDecisionAgent(agent), deps, { trigger: "start", tracker: emptyTracker() });
		const userMsg = agent.state.messages.find((m) => m.role === "user")!;
		const text =
			typeof userMsg.content === "string"
				? userMsg.content
				: Array.isArray(userMsg.content)
					? userMsg.content.map((b) => (b && typeof b === "object" && "text" in b ? String(b.text) : "")).join("")
					: JSON.stringify(userMsg.content);
		expect(text).toContain('"catalog"');
		expect(text).toContain("COAL");
		expect(text).toContain("industrySites");
	});

	it("capabilities() TOOL_WIRING gates all gameScriptAwait-dependent L2 query tools", () => {
		for (const toolName of ["inspect_vehicle", "inspect_town", "diagnose_route", "get_industries", "get_cargo"]) {
			expect(TOOL_WIRING[toolName], `${toolName} should be wired to gs_answer gate`).toBe("gs_answer");
		}
	});
});

describe("Phase 2a.3: Objective alignment in score block & SYSTEM_PROMPT (#124)", () => {
	it("projectScore includes operatingProfit, operatingProfitPerGameDay, and prebuilt deliveredAtReady offset", () => {
		const s = projectScore({
			deliveredTotal: 250,
			deliveredAtReady: 100,
			operatingProfit: 1200,
			elapsedGameDays: 60,
			horizonDays: 300,
			scoredFromGameDay: 10,
			windowOpened: true,
		});
		expect(s.delivered).toBe(150);
		expect(s.deliveredPerGameDay).toBe(2.5);
		expect(s.operatingProfit).toBe(1200);
		expect(s.operatingProfitPerGameDay).toBe(20);
	});

	it("SYSTEM_PROMPT removes stale company-name phase and forced max-loan statements and aligns economic objective", () => {
		expect(SYSTEM_PROMPT).not.toMatch(/carried in the company name/i);
		expect(SYSTEM_PROMPT).not.toMatch(/first raises the company's loan to/i);
		expect(SYSTEM_PROMPT).toMatch(/operating profit per game day/i);
		expect(SYSTEM_PROMPT).toMatch(/set_loan/i);
	});
});
