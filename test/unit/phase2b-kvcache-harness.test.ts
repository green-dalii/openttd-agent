/**
 * Phase 2b TDD (#125 — Append-Only KV Cache & Single-Backend Convergence):
 *   1. Append-only prefix-cache context: prior messages stay byte-identical across
 *      decisions while under budget; reminders (scoreHistory + lessons) freeze once
 *      at episode start as a single prefix message (no per-turn disk I/O or stacked
 *      consecutive user reminders); checkpoint compaction runs only on overflow.
 *   2. AgentHarness parity gaps closed:
 *      - `toHarnessTools` forwards `context.abortSignal` into `AgentTool.execute`
 *      - `harnessEventToAgentEvents` translates `retry_end` and `Telemetry` clears
 *        provider backoff on `retry_end(success=true)`
 *      - `createHarnessRuntime` forwards `cacheRetention` & `thinkingBudgets`, and
 *        cancels `canceller` on `close()`
 *      - `harnessEnabled()` defaults to `true` (opt-out with `AGENT_HARNESS=0`)
 *   3. `pairedArmComparison` no longer voids memory A/B pairs on `payloadShapeHash`
 *      when treatment intentionally carries injected memory.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { TSchema } from "typebox";
import { pruningTransformContext } from "../../src/agent/context.js";
import { toHarnessTools } from "../../src/agent/harness-tools.js";
import { harnessEventToAgentEvents } from "../../src/agent/harness-events.js";
import { createHarnessRuntime, harnessEnabled } from "../../src/agent/harness-runtime.js";
import { laneDecisionAgent } from "../../src/agent/decision-agent.js";
import { Telemetry } from "../../src/agent/telemetry.js";
import { pairedArmComparison } from "../../src/evolution/paired-arms.js";
import type { ActionResult } from "../../src/agent/types.js";
import type { GameMetric } from "../../src/types.js";

function decisionPrompt(trigger: string, towns: unknown[]): AgentMessage {
	return {
		role: "user",
		content:
			`Decision point (trigger: ${trigger}).\n` +
			`Facts, nothing else is implied by their order:\n` +
			`${JSON.stringify({ trigger, now: { date: "1950-02-01", companies: [] }, towns })}\n\n` +
			`After using any tools you need, state your decision as JSON with these keys:\n{...}`,
	} as unknown as AgentMessage;
}

describe("Phase 2b.1: Append-only KV-cache friendly context (#125)", () => {
	it("preserves byte-identical prefix across decisions when within budget (no per-turn history rewrite)", async () => {
		let scoreCalls = 0;
		let lessonCalls = 0;
		const transform = pruningTransformContext({
			keepRecent: 40,
			maxContextTokens: 50_000,
			scoreHistoryProvider: () => {
				scoreCalls++;
				return "Earlier runs: mean +20/day";
			},
			lessonsProvider: () => {
				lessonCalls++;
				return ["Recorded: coal route earned +35/day"];
			},
		});

		const d1 = decisionPrompt("start", [{ id: 1, name: "Aiden", population: 1200 }]);
		const a1 = { role: "assistant", content: "observing" } as unknown as AgentMessage;
		const t1 = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "observe",
			content: [{ type: "text", text: `date=1950-01-15 ${"x".repeat(2000)}` }],
			isError: false,
			timestamp: 1,
		} as unknown as AgentMessage;

		const turn1 = await transform([d1, a1, t1]);
		// Single merged opening reminder message + 3 transcript messages
		expect(turn1).toHaveLength(4);
		expect(String((turn1[0] as { content: string }).content)).toContain("Earlier runs");
		expect(String((turn1[0] as { content: string }).content)).toContain("coal route earned +35/day");

		const d2 = decisionPrompt("phase_change", [{ id: 1, name: "Aiden", population: 1250 }]);
		const turn2 = await transform([d1, a1, t1, d2]);

		// Append-only invariant: entire prefix [0..3] from turn 1 is byte-identical in turn 2!
		expect(turn2.slice(0, 4)).toEqual(turn1);
		// Providers evaluated once and frozen for the episode (no per-turn disk reads)
		expect(scoreCalls).toBe(1);
		expect(lessonCalls).toBe(1);
	});

	it("performs checkpoint compaction when exceeding maxContextTokens", async () => {
		const transform = pruningTransformContext({
			keepRecent: 40,
			maxContextTokens: 400,
		});
		const d1 = decisionPrompt("start", [{ id: 1, name: "Aiden", population: 1200 }]);
		const a1 = { role: "assistant", content: "planning" } as unknown as AgentMessage;
		const t1 = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "observe",
			content: [{ type: "text", text: `OLD-WORLD-DUMP ${"x".repeat(4000)}` }],
			isError: false,
			timestamp: 1,
		} as unknown as AgentMessage;
		const d2 = decisionPrompt("phase_change", [{ id: 1, name: "Aiden", population: 1300 }]);
		const out = await transform([d1, a1, t1, d2]);
		expect(JSON.stringify(out)).not.toContain("OLD-WORLD-DUMP");
		expect(JSON.stringify(out)).toContain("phase_change");
	});

	it("runner.ts precomputes opening scoreHistory once instead of calling readMetrics inside scoreHistoryProvider", () => {
		const runnerSrc = readFileSync("src/agent/runner.ts", "utf8");
		// scoreHistoryProvider should return a frozen string computed once before createAgent/createHarnessRuntime
		const idx = runnerSrc.indexOf("scoreHistoryProvider:");
		const slice = runnerSrc.slice(idx, idx + 220);
		expect(slice).not.toContain("readMetrics(");
	});
});

describe("Phase 2b.2: AgentHarness parity & default convergence (#125)", () => {
	it("toHarnessTools forwards context.abortSignal to AgentTool.execute", async () => {
		let receivedSignal: AbortSignal | undefined;
		const tool: AgentTool<TSchema, ActionResult> = {
			name: "probe",
			label: "Probe",
			description: "probe",
			parameters: { type: "object", properties: {} } as TSchema,
			execute: async (_id, _params, signal) => {
				receivedSignal = signal;
				return { content: [{ type: "text", text: "ok" }], details: { ok: true, summary: "ok" } };
			},
		};
		const [ht] = toHarnessTools([tool]);
		const ac = new AbortController();
		await ht!.execute(
			"c1",
			{} as never,
			(() => {}) as never,
			undefined,
			{} as never,
			{ abortSignal: ac.signal, value: () => undefined, toString: () => "ctx" } as never,
		);
		expect(receivedSignal).toBe(ac.signal);
	});

	it("translates retry_end events and Telemetry clears provider retry state on success", () => {
		const okEvents = harnessEventToAgentEvents({
			type: "retry_end",
			attempt: 2,
			success: true,
		});
		expect(okEvents).toEqual([{ type: "retry_end", attempt: 2, success: true, finalError: undefined }]);

		const tel = new Telemetry();
		tel.noteProviderFailure(1, 6, 15_000, "429 rate limit");
		expect(tel.snapshot().providerRetry).not.toBeNull();
		tel.ingestAgentEvent(okEvents[0] as never);
		expect(tel.snapshot().providerRetry).toBeNull();

		const failEvents = harnessEventToAgentEvents({
			type: "retry_end",
			attempt: 3,
			success: false,
			finalError: "503 unavailable",
		});
		tel.ingestAgentEvent(failEvents[0] as never);
		expect(tel.snapshot().totals.faults).toBe(1);
	});

	it("createHarnessRuntime forwards cacheRetention & thinkingBudgets and aborts canceller on close()", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "p2b-hr-"));
		try {
			const faux = createFauxCore({});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("observe", {})]),
				fauxAssistantMessage([fauxText("done")]),
			]);
			let seenOptions: Record<string, unknown> | undefined;
			const tool: AgentTool<TSchema, ActionResult> = {
				name: "observe",
				label: "Observe",
				description: "observe",
				parameters: { type: "object", properties: {} } as TSchema,
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: { ok: true, summary: "ok" } }),
			};
			const rt = await createHarnessRuntime({
				dataDir: dir,
				sessionId: "s-p2b",
				models: {
					streamSimple: (m: never, c: never, o: Record<string, unknown>) => {
						seenOptions = o;
						return faux.streamSimple(m, c, o as never);
					},
					getModel: () => faux.getModel(),
				} as unknown as Models,
				model: faux.getModel(),
				systemPrompt: "sys",
				tools: [tool],
				maxToolCallsPerDecision: 5,
				thinkingLevel: "low",
				thinkingBudgets: { low: 1024 },
				cacheRetention: "long",
			});
			await laneDecisionAgent(rt.lane, rt.context).prompt("go");
			expect(seenOptions?.cacheRetention).toBe("long");
			expect(seenOptions?.thinkingBudgets).toEqual({ low: 1024 });
			expect(rt.context.abortSignal?.aborted).toBe(false);
			await rt.close();
			expect(rt.context.abortSignal?.aborted).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("harnessEnabled defaults to true and opts out with AGENT_HARNESS=0", () => {
		expect(harnessEnabled({})).toBe(true);
		expect(harnessEnabled({ AGENT_HARNESS: "1" })).toBe(true);
		expect(harnessEnabled({ AGENT_HARNESS: "0" })).toBe(false);
		expect(harnessEnabled({ AGENT_HARNESS: "false" })).toBe(false);
	});
});

describe("Phase 2b.3: pairedArmComparison does not void memory A/B pairs on payloadShapeHash (#125)", () => {
	it("pairs control and treatment arms under harness even though treatment first payload includes memory", () => {
		const mk = (id: string, arm: "control" | "treatment", op: number, payloadShapeHash: string): GameMetric =>
			({
				id,
				seed: 11,
				mode: "agent",
				arm,
				status: "completed",
				startedAt: arm === "control" ? 1 : 2,
				durationMs: 1000,
				appVersion: "test",
				llmKind: "real",
				llmModel: "m1",
				constructionDone: true,
				money: 1000,
				income: 100,
				operatingProfit: op * 300,
				operatingProfitPerDay: op,
				operatingProfitComplete: true,
				delivered: 100,
				deliveredRun: 100,
				deliveredRunComplete: true,
				lines: 1,
				gsErrors: 0,
				toolBudgetBlocks: 0,
				worldFrozenMs: null,
				simulatedDays: 300,
				horizonDays: 300,
				reachedHorizon: true,
				scenario: "freeform",
				stations: 2,
				vehicles: 3,
				decisions: 4,
				toolCalls: 8,
				toolFailures: 0,
				totalTokens: 1000,
				costTotal: 0.1,
				costKnown: true,
				memory: {
					lessonsInjected: arm === "treatment" ? 3 : 0,
					strategiesInjected: 0,
					routeFactsInjected: arm === "treatment" ? 2 : 0,
				},
				manifest: {
					backend: "harness",
					scaffoldHash: "same-scaffold",
					observationShapeHash: "same-obs",
					payloadShapeHash,
					cadenceDays: 0,
					decisionBudget: 12,
				},
			}) as unknown as GameMetric;

		const report = pairedArmComparison([
			mk("ctl-11", "control", 20, "hash-without-memory"),
			mk("trt-11", "treatment", 35, "hash-with-memory"),
		]);
		expect(report.exclusions).toEqual([]);
		expect(report.pairs).toHaveLength(1);
		expect(report.pairs[0]!.diff).toBe(15);
	});
});
