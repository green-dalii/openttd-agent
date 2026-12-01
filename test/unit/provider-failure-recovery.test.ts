/**
 * Unit tests — the agent must SURVIVE a provider that says no (D148).
 *
 * 背景（2026-12-01 真机 e2e，session `20261201-094616-seed1924958961-756a`）：
 * MiniMax 限流 ⇒ 11 次模型调用失败（`stopReason: "error"`）⇒ 三件事同时坏了：
 *   1. **失败吃掉了动作预算**：12 次预算里 7 次是限流 ⇒ 有效动作只有 5 次
 *      ⇒ 两臂的动作量不再可比（预算本该是固定的实验变量）；
 *   2. **失败没有原因**：audit 里只有 `stopReason`，没有 provider 的原话；
 *      telemetry 的 `faults` 是 0 ⇒ 页面上"一切正常"，用户只看到 agent 不动了；
 *   3. **失败之后不恢复**：provider 恢复后 agent 也不再问；而且预算用完后
 *      这一局**永远不结束**（没有视界时）⇒ 页面显示"42 分钟没有动作"。
 *
 * ⇒ 规则：**失败也是数据，而且失败不是动作**。
 *   - 失败**不**消耗动作预算（预算数的是模型的**答案**）；
 *   - 失败**要**留下 provider 的原话（audit / telemetry / 页面）；
 *   - 连续失败要有上限（provider 一直坏 ⇒ 这一局结束并说明原因）；
 *   - 预算用完 ⇒ 这一局要么按视界结束，要么**明确结束**（不能挂着）。
 */

import { describe, expect, it, vi } from "vitest";
import { createDecisionLoop, type DecisionLoopCtx } from "../../src/agent/decision-loop.js";
import { DecisionScheduler } from "../../src/agent/scheduler.js";

function makeCtx(opts: {
	scheduler: DecisionScheduler;
	runDecision: (trigger: string) => Promise<{ plan: null; failure?: { message: string } }>;
	episode?: DecisionLoopCtx["opts"]["episode"];
	telemetry?: Partial<DecisionLoopCtx["telemetry"]>;
	auditWrites?: { type?: string; message?: string }[];
}): DecisionLoopCtx & { auditFake: { write: ReturnType<typeof vi.fn> } } {
	const auditFake = { write: vi.fn((r: { type?: string; message?: string }) => opts.auditWrites?.push(r)) };
	const ctx: DecisionLoopCtx = {
		deps: {
			state: {
				snapshot: () => ({
					date: { year: 1950, month: 3, day: 14 },
					companies: new Map(),
					towns: [],
					recent: [],
					totalEvents: 0,
				}),
			},
		} as never,
		agent: {} as never,
		scheduler: opts.scheduler as never,
		hub: { getPhase: () => undefined } as never,
		telemetry: {
			decisionPoint: vi.fn(),
			snapshot: () => ({
				totals: { decisions: 1, toolCalls: 0, toolFailures: 0 },
				usage: { total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costTotal: 0 } },
			}),
			...opts.telemetry,
		} as never,
		audit: auditFake as never,
		session: {
			appendAudit: vi.fn(),
			update: vi.fn(),
			addCheckpoint: vi.fn(),
			current: () => ({
				checkpoints: [{ note: "seed" }],
				totals: { events: 0, decisions: 0, toolCalls: 0, toolFailures: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costTotal: 0 } },
				startedAt: Date.now(),
			}),
		} as never,
		getWeb: () => null,
		pendingActions: [],
		opts: {
			decisionTickMs: 1,
			// The backoff is real in production (15s → 300s); a unit test must not
			// sleep for it.
			failureBackoffMs: () => 0,
			...(opts.episode ? { episode: opts.episode } : {}),
		},
		isStopRequested: () => false,
		requestStop: () => {},
		executorFact: () => undefined,
		measurementWindow: () => ({ scoredFromGameDay: null, windowOpened: true }),
		routeActions: () => [],
		publishStage: vi.fn(),
		runDecision: vi.fn(async (_a: unknown, _d: unknown, req: { trigger: string }) => opts.runDecision(req.trigger)) as never,
		now: () => Date.now(),
		gameDay: () => 10,
		routesForContext: () => [],
	} as unknown as DecisionLoopCtx;
	return Object.assign(ctx, { auditFake });
}

describe("a provider that says no", () => {
	it("a failed call does not consume the action budget", async () => {
		const scheduler = new DecisionScheduler({ maxDecisions: 2, minGapMs: 0, intervalGameDays: 0 });
		// The first decision is triggered explicitly (like the runner does).
		scheduler.request("start");
		let calls = 0;
		const ctx = makeCtx({
			scheduler,
			// The first call fails (rate limited), the second answers.
			runDecision: async () => {
				calls++;
				return calls === 1 ? { plan: null, failure: { message: "429 rate limit exceeded" } } : { plan: null };
			},
		});
		// Stop after two decisions.
		let spins = 0;
		ctx.isStopRequested = () => spins++ > 4;
		await createDecisionLoop(ctx).run();

		expect(calls).toBeGreaterThanOrEqual(2);
		// The failure did NOT eat the budget: one answer so far, budget 2.
		expect(scheduler.answeredCount()).toBe(1);
	});

	it("the failure is recorded with the provider's own words", async () => {
		const scheduler = new DecisionScheduler({ maxDecisions: 12, minGapMs: 0, intervalGameDays: 0 });
		// The first decision is triggered explicitly (like the runner does).
		scheduler.request("start");
		const writes: { type?: string; message?: string }[] = [];
		let spins = 0;
		const ctx = makeCtx({
			scheduler,
			auditWrites: writes,
			runDecision: async () => ({ plan: null, failure: { message: "429 rate limit exceeded" } }),
		});
		ctx.isStopRequested = () => spins++ > 1;
		await createDecisionLoop(ctx).run();

		const note = writes.find((w) => w.message?.includes("429 rate limit exceeded"));
		expect(note).toBeTruthy();
	});

	it("a provider that keeps failing ends the run (and says why)", async () => {
		const scheduler = new DecisionScheduler({ maxDecisions: 12, minGapMs: 0, intervalGameDays: 0 });
		// The first decision is triggered explicitly (like the runner does).
		scheduler.request("start");
		let calls = 0;
		const ctx = makeCtx({
			scheduler,
			runDecision: async () => {
				calls++;
				return { plan: null, failure: { message: "429 rate limit exceeded" } };
			},
		});
		// No stop request: the loop must end by itself.
		await createDecisionLoop(ctx).run();

		expect(calls).toBeGreaterThan(0);
		// It gave up instead of retrying forever.
		expect(calls).toBeLessThanOrEqual(12);
	});

	it("the action budget spent ends the run when there is no horizon", async () => {
		const scheduler = new DecisionScheduler({ maxDecisions: 1, minGapMs: 0, intervalGameDays: 0 });
		// The first decision is triggered explicitly (like the runner does).
		scheduler.request("start");
		let calls = 0;
		const ctx = makeCtx({
			scheduler,
			runDecision: async () => {
				calls++;
				return { plan: null };
			},
		});
		await createDecisionLoop(ctx).run();

		// One answer, then the budget is spent -> the run ends by itself.
		expect(calls).toBe(1);
	});
});
