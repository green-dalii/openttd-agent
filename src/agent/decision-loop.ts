/**
 * Decision loop — the "framework owns WHEN, LLM owns WHAT" cadence
 * (REFACTOR Phase B-4b; 1:1 move from runner.ts's while body).
 *
 * 职责: 决策触发的消费（scheduler.take）、每次决策的因果窗口
 *   （preState 快照 → runDecision → wait 解析 → pendingActions 记账 →
 *   tracker 重建 → checkpoint）、以及 wait_until/wait_condition 的状态机。
 * 禁止: 进程生命周期（runner）、信号消费（signal-hub）、局终结算
 *   （reflect-run）。publishStage 等展示回调由 runner 注入。
 *
 * 行为不变守则与 B-1..B-3 相同：1:1 搬迁 + gate 全绿 + 真机跑。
 */
import type { DecisionAgent } from "./decision-agent.js";
import { runDecision, type DecisionPlan } from "./loop.js";
import type { DecisionScheduler } from "./scheduler.js";
import type { Telemetry } from "./telemetry.js";
import type { AuditLog } from "./audit.js";
import type { SessionStore } from "./session-store.js";
import type { WebServer } from "../web/server.js";
import type { SignalHub } from "./signal-hub.js";
import type { AgentDeps } from "./types.js";
import {
	emptyTracker,
	recordAction,
	recordEvent,
	recordPhase,
	type DecisionTracker,
} from "./decision-context.js";
import { buildStageSummary } from "./session-store.js";
import { isRateLimited } from "./provider-failure.js";
import { totalsFromTelemetry, formatGameDate, baselineOf, sleep } from "./runner-helpers.js";
import {
	shouldBreakOnDeadline,
	shouldBreakOnCap,
	waitUntilExpired,
	waitConditionMatches,
	emptyTrackerAfter,
} from "./loop-control.js";
import { auditState } from "./world-facts.js";
import type { ExecutorFact, RouteContextFact } from "./decision-context.js";
import { projectScore, type ScoreFact } from "./score.js";
import type { FreezeController } from "./freeze.js";
import type { Episode } from "./episode.js";
import { budgetStop, type BudgetStop } from "../util/budget.js";
import type { RunLimits } from "../types.js";

/* eslint-disable no-console -- intentional runtime logging */

export interface DecisionLoopCtx {
	deps: AgentDeps;
	agent: DecisionAgent;
	scheduler: DecisionScheduler;
	hub: SignalHub;
	telemetry: Telemetry;
	audit: AuditLog;
	session: SessionStore;
	getWeb(): WebServer | null;
	/** Shared with the runner: drained by reflect-run at finalize. */
	pendingActions: { tool: string; ok: boolean; summary: string; job?: number }[];
	opts: {
		decisionTickMs?: number;
		maxDecisions?: number;
		seconds?: number;
		/**
		 * The episode clock (G1, SPEC §10.68): the run ends on SIMULATED time,
		 * with the wall clock only as a safety cap. When absent, the loop falls
		 * back to the legacy wall-clock deadline.
		 */
		episode?: Episode;
		/**
		 * Spend caps (P4): enforced at DECISION BOUNDARIES. One decision may
		 * overshoot by its own usage (measured 3-9k tokens) - stated, not hidden.
		 */
		limits?: RunLimits;
		/** Whether the model has a price table; a cost cap cannot fire without one. */
		costKnown?: boolean;
		/**
		 * Backoff before the next attempt after a provider failure (ms).
		 *
		 * 可注入是为了**测试**：真机的退避是 15s→300s，测试里必须是 0，
		 * 否则一个用例要跑几分钟（测试不该睡 15 秒）。
		 */
		failureBackoffMs?: (consecutiveFailures: number) => number;
		/** How many consecutive provider failures end the run (default 6). */
		maxConsecutiveFailures?: number;
	};
	isStopRequested(): boolean;
	/** Ask the run to stop (used by the horizon watcher, G1). */
	requestStop(): void;
	publishStage(phase?: string): void;
	runDecision: typeof runDecision;
	/** Injectable clock/day for tests. */
	now(): number;
	gameDay(): number;
	/** Route facts (hub economics joined with ledger pairs) for the context. */
	routesForContext(): RouteContextFact[];
	/** Construction facts (G2) - never advice, only what the executor reports. */
	executorFact(): ExecutorFact | undefined;
	/**
	 * The run's measurement window (S1/G4): where the scored part of the run
	 * starts. The runner knows it (it owns the prebuilt scenario), the decision
	 * loop does not - so the runner supplies it.
	 */
	measurementWindow(): { scoredFromGameDay: number | null; windowOpened: boolean; deliveredAtReady?: number | null };
	/** Optional live operating-profit reading for the score block (#124). */
	operatingProfit?: () => number | null;
	/**
	 * Run-level `job -> command` pairs (D3a/S4): which command ordered each
	 * job, so an executor phase can be joined back to the decision that
	 * caused it. The GS assigns the job id, so the source of truth is the
	 * ack, not the tool's own receipt.
	 */
	routeActions(): { job: number; command: string }[];
	/** Optional verified freeze (SPEC §10.59); absent = never pause. */
	freeze?: FreezeController;
}

export interface DecisionLoop {
	/** Consume one decision tick; returns true when the loop should exit. */
	run(): Promise<void>;
	/** A phase change arrived (from the signal hub's news gate). */
	handlePhase(phase: string): void;
	/** A fleet/station notable event arrived. */
	handleNotable(summary: string): void;
	/** The model asked to wait (SPEC §4.2 step 5) — record the wake-up. */
	handlePlanWait(w: { game_days?: unknown; condition?: unknown }): void;
}

/**
 * The agent's own score facts at this moment (S1).
 *
 * The delivered figure comes from the world state's cumulative counter - the
 * SAME number the metric row records (`deliveredRun`, SPEC §10.65), so the model
 * and the scorer never disagree about what the run scored.
 *
 * 分母必须是**这一局已经历的游戏日**（episode 的 `simulatedDays`，与度量行同源），
 * 不是绝对游戏日（Issue #104 P0b：旧实现传的是绝对日，于是模型看到的速率与指标
 * 记下来的速率不是同一个数）。
 */
function scoreFactOf(ctx: DecisionLoopCtx, elapsedGameDays: number | null): ScoreFact {
	const snap = ctx.deps.state.snapshot();
	const company = snap.companies.get(0) ?? [...snap.companies.values()][0];
	const win = ctx.measurementWindow();
	return projectScore({
		deliveredTotal: company?.deliveredRun?.total ?? null,
		deliveredAtReady: win.deliveredAtReady ?? null,
		...(ctx.operatingProfit ? { operatingProfit: ctx.operatingProfit() } : {}),
		elapsedGameDays,
		horizonDays: ctx.opts.episode?.plan.horizonDays ?? null,
		scoredFromGameDay: win.scoredFromGameDay,
		windowOpened: win.windowOpened,
	});
}

export function createDecisionLoop(ctx: DecisionLoopCtx): DecisionLoop {
	let tracker: DecisionTracker = emptyTracker();
	let waitUntil: { gameDays: number; from: number } | null = null;
	let waitCondition: string | null = null;
	const deadline =
		ctx.opts.seconds && ctx.opts.seconds > 0 ? ctx.now() + ctx.opts.seconds * 1000 : null;
	const episode = ctx.opts.episode ?? null;
	/**
	 * Simulated days the LAST decision consumed (G1). A decision is tens of
	 * seconds of wall clock = many game days, so the horizon can only be honoured
	 * if we stop ASKING before the end: a question started 5 days before the
	 * horizon finished 20 days past it (measured: horizon 40 -> 60).
	 */
	let lastDecisionDays = 0;
	/**
	 * The margin is an **estimate** of "how many game days one decision takes",
	 * so it must be **capped** (2026-11-16, E2 matrix).
	 *
	 * 事故：prebuilt 场景里模型的第一次决策用了 28 次工具调用（≈140 秒墙钟），
	 * 而**世界在模型思考时照跑** ⇒ 那次决策吃掉 **90+ 个游戏日**；余量取的是
	 * 「上一次决策的耗时」⇒ 余量(≈183 日) ≥ 视界剩余(182 日) ⇒ 循环**再也不提问**，
	 * 整局变成「1 次决策 + 空转到视界结束」⇒ **测的是脚手架，不是模型**
	 * （真机：E2 的 seed 11/33 各只有 1 次决策，违反 AGENTS §5.1 的硬要求）。
	 *
	 * ⇒ 余量**封顶**（一个月 = 决策的周期节拍）：一次慢决策最多只能推迟
	 * 一个月，不能把剩下的视界全部关掉。
	 */
	const MAX_DECISION_MARGIN_DAYS = 30;
	const decisionMarginDays = () => Math.min(Math.max(lastDecisionDays, 1), MAX_DECISION_MARGIN_DAYS);
	const decisionTickMs = ctx.opts.decisionTickMs ?? 1_000;
	const maxDecisions = ctx.opts.maxDecisions ?? 0; // 0 = bounded only by run length

	/**
	 * Consecutive provider failures (D148).
	 *
	 * 限流不是"这一局失败"，而是"现在问不了" ⇒ 框架**退避后重试**（provider
	 * 恢复了就继续干）。但 provider 一直坏时不能无限重试 ⇒ 连续失败到上限就
	 * **结束这一局并说明原因**（而不是挂着让人以为还在跑）。
	 */
	let consecutiveFailures = 0;
	/** The action budget has been announced (once). */
	let budgetAnnounced = false;

	/** Backoff before the next attempt after a provider failure (ms). */
	const failureBackoffMs = (n: number): number =>
		ctx.opts.failureBackoffMs?.(n) ?? Math.min(15_000 * 2 ** Math.max(0, n - 1), 300_000);

	/**
	 * How many consecutive provider failures end the run.
	 *
	 * 6 次退避（15/30/60/120/240/300 秒）覆盖约 13 分钟 ⇒ 真机上 8 分钟的限流
	 * 能等到恢复；再久就是 provider 坏了，这一局没有意义。
	 */
	const MAX_CONSECUTIVE_FAILURES = ctx.opts.maxConsecutiveFailures ?? 6;

	function handlePhase(phase: string): void {
		recordPhase(tracker, phase);
		// One snapshot per construction phase: the "阶段性游戏画面"
		// (a data-rendered diagram, not a screenshot - see stage-view.ts).
		ctx.publishStage(phase);
		// A model-supplied wait condition matching this phase is its wake-up call.
		if (waitConditionMatches(phase, waitCondition)) {
			waitCondition = null;
			ctx.scheduler.request("wait_until");
			return;
		}
		ctx.scheduler.request("phase_change");
	}

	/**
	 * Has this run spent past a cap? Reads the same predicate the result
	 * classification uses, so "why it stopped" cannot drift from "did it stop".
	 */
	function spendStop(): BudgetStop | null {
		const usage = ctx.telemetry.snapshot().usage.total;
		return budgetStop(ctx.opts.limits, usage, ctx.opts.costKnown !== false);
	}

	function describeSpendStop(stop: BudgetStop | null): string {
		if (!stop) return "";
		const u = ctx.telemetry.snapshot().usage.total;
		const limits = ctx.opts.limits;
		return stop === "token_cap"
			? `token cap reached (${u.totalTokens} >= ${limits?.tokens})`
			: `cost cap reached (${u.costTotal} >= ${limits?.cost})`;
	}

	function handleNotable(summary: string): void {
		recordEvent(tracker, summary);
		ctx.scheduler.request("event");
	}

	function handlePlanWait(w: { game_days?: unknown; condition?: unknown }): void {
		const days = Number(w.game_days);
		if (Number.isFinite(days) && days > 0) {
			waitUntil = { gameDays: days, from: ctx.gameDay() };
			waitCondition = null;
		} else if (typeof w.condition === "string" && w.condition.trim()) {
			// A textual condition is matched against the next phase change.
			waitCondition = w.condition.trim().toLowerCase();
			waitUntil = null;
		}
	}

	async function run(): Promise<void> {
		while (!ctx.isStopRequested()) {
			// G1: the episode clock decides. The wall-clock cap is an engineering
			// bound, so when it fires we say plainly that the simulated horizon was
			// NOT reached - a stalled world must not read as a finished episode.
			const spend = spendStop();
			if (spend) {
				// Spending wins over the horizon check: there is no point asking for
				// another decision the budget cannot pay for.
				console.log(`[agent] ${describeSpendStop(spend)} - stopping`);
				break;
			}
			const epState = episode ? episode.check({ gameDay: ctx.gameDay(), nowMs: ctx.now() }) : null;
			if (epState?.stopReason === "horizon") {
				console.log(`[agent] episode horizon reached (${epState.simulatedDays} game days) - stopping`);
				break;
			}
			if (epState?.stopReason === "wall_cap") {
				console.log(
					`[agent] wall-clock cap reached after ${epState.simulatedDays} game days ` +
						`(horizon ${episode?.plan.horizonDays ?? "n/a"} NOT reached) - stopping`,
				);
				break;
			}
			if (
				!episode &&
				shouldBreakOnDeadline({ deadline, seconds: ctx.opts.seconds ?? 0 }, ctx.now(), ctx.isStopRequested())
			) {
				if (ctx.opts.seconds && ctx.opts.seconds > 0) {
					console.log(`[agent] run length reached (${ctx.opts.seconds}s) - stopping`);
				}
				break;
			}
			const nowDay = ctx.gameDay();
			if (waitUntilExpired({ waitUntil }, nowDay)) {
				waitUntil = null;
				ctx.scheduler.request("wait_until");
			}
			// G1: do not start a question we cannot finish inside the horizon. The
			// margin is the measured cost of the previous decision, so it adapts to
			// the model's latency instead of a guessed constant.
			if (epState && epState.daysRemaining !== null && epState.daysRemaining <= decisionMarginDays()) {
				await sleep(decisionTickMs);
				continue;
			}
			const due = ctx.scheduler.take(ctx.now(), nowDay);
			if (!due) {
				// 动作预算用完了：框架不再问模型（D137）。
				//
				// 但"不再问"**不等于"这一局永远挂着"**（真机 2026-12-01：没有视界
				// 时，预算用完后循环空转了 42 分钟，页面上只说"agent 不动了"）⇒
				//   - 有视界：世界继续跑到视界（分数在整段窗口上量，两臂可比），
				//     agent 不再动作这件事**要说出来**；
				//   - 没视界：这一局**就此结束**（否则永远不结束）。
				if (ctx.scheduler.budgetSpent()) {
					if (!budgetAnnounced) {
						budgetAnnounced = true;
						const used = ctx.scheduler.answeredCount();
						const budget = ctx.scheduler.budget();
						console.log(
							`[agent] action budget spent (${used}/${budget} answers) - the agent will not ask the model again`,
						);
						ctx.audit.write({
							type: "note",
							ts: ctx.now(),
							message: `action budget spent (${used}/${budget} answers): the agent will not act again`,
							data: { answers: used, budget },
						});
						ctx.session.appendAudit({
							type: "note",
							ts: ctx.now(),
							message: `action budget spent (${used}/${budget} answers): the agent will not act again`,
							data: { answers: used, budget },
						});
					}
					// The session must say **why** it ended (the outcome class is
					// derived from these facts, so it cannot drift from them).
					ctx.session.update({ outcome: { ...(ctx.session.current().outcome ?? {}), actionBudgetSpent: true } });
					if (!episode) {
						console.log("[agent] action budget spent and no episode horizon - stopping");
						break;
					}
				}
				await sleep(decisionTickMs);
				continue;
			}
			if (shouldBreakOnCap(ctx.scheduler.count(), maxDecisions)) {
				console.log(`[agent] decision cap reached (${maxDecisions})`);
				break;
			}

			// A decision takes tens of seconds of wall clock, which is many simulated
			// days - so the horizon must also be watched WHILE the decision runs,
			// not only between decisions. Without this the episode overshot its
			// horizon by a whole decision (measured: horizon 25 -> 30 simulated
			// days), reintroducing exactly the variable opportunity G1 removes.
			// Same reasoning for spend: a decision can cost thousands of tokens, so
			// the cap must be watched WHILE it runs, not only between decisions.
			const horizonWatch = episode || ctx.opts.limits
				? setInterval(() => {
						const st = spendStop();
						if (st) {
							console.log(`[agent] ${describeSpendStop(st)} - stopping`);
							ctx.requestStop();
							return;
						}
						const ep = episode ? episode.check({ gameDay: ctx.gameDay(), nowMs: ctx.now() }) : null;
						if (ep && ep.stopReason === "horizon") {
							console.log(`[agent] episode horizon reached (${ep && ep.simulatedDays} game days) - stopping`);
							ctx.requestStop();
						}
					}, decisionTickMs)
				: null;

			// Snapshot the window BEFORE acting for audit; the next-decision tracker
			// baseline is anchored to the post-decision snapshot so deltas align with days.
			const preSnap = ctx.deps.state.snapshot();
			const preState = auditState(preSnap);
			const dayBeforeDecision = ctx.gameDay();
			ctx.telemetry.decisionPoint();
			ctx.audit.write({
				type: "decision",
				ts: ctx.now(),
				turn: ctx.scheduler.count(),
				trigger: due.trigger,
				date: String(preState.date ?? "?"),
				state: preState,
			});
			ctx.session.appendAudit({ type: "decision", ts: ctx.now(), turn: ctx.scheduler.count(), trigger: due.trigger, state: preState });

			const history = ctx.session.current().checkpoints.map((c) => c.note);
			// Since 2026-09-12 the framework does NOT pause by default: decision
			// quality is protected by the pre-decision snapshot + `sinceLastDecision`,
			// which reports everything that changed while the model thought.
			//
			// Note (2026-09-17): the reason originally given for abandoning the pause
			// - "rcon pause is one-way" - was measured FALSE (§10.59: pause freezes
			// `getdate`, unpause resumes it; the real culprit was `pause_on_join=true`
			// with no client). Optional freezing is therefore back on the table, but
			// only as the VERIFIED kind implemented in freeze.ts, and only when asked
			// for (it trades wall-clock for a snapshot the model can trust).
			let plan: DecisionPlan | null = null;
			/** Set when the provider refused to answer (D148). */
			let failure: { message: string } | null = null;
			// 已验证的冻结（可选，SPEC §10.59）：把"模型思考 + 工具执行"整段包在
			// pause/unpause 里，使动作落在模型真正见过的世界上。release 在 finally
			// 里（§10.26 的永久冻结就是漏了 finally）；控制器本身还有看门狗。
			const lease = ctx.freeze ? await ctx.freeze.acquire(`decision ${ctx.scheduler.count()}`) : null;
			try {
				const out = await ctx.runDecision(ctx.agent, ctx.deps, {
					trigger: due.trigger,
					tracker,
					gameDay: ctx.gameDay(),
					history,
					...(ctx.hub.getPhase() ? { phase: ctx.hub.getPhase() } : {}),
					// Episode-boundary fact: without it the model cannot budget its own
					// decisions and may sleep past the end of the run (see /tmp/cal1).
					...(deadline !== null
						? { secondsRemaining: Math.max(0, Math.round((deadline - ctx.now()) / 1000)) }
						: {}),
					// The clock in the units the WORK is measured in. Construction is
					// bounded by simulated time (script ticks), so "will this finish in
					// time?" cannot be answered with wall seconds (D18).
					...(epState
						? {
								simulatedDays: epState.simulatedDays,
								...(epState.daysRemaining !== null ? { gameDaysRemaining: epState.daysRemaining } : {}),
							}
						: {}),
					routes: ctx.routesForContext(),
					executor: ctx.executorFact(),
					// The agent's own score (S1): read at decision time, so the
					// number is the same one the metric will record.
					score: scoreFactOf(ctx, epState?.simulatedDays ?? null),
					// D3a/S4: phases are joined back to the actions that caused them.
					jobActions: Object.fromEntries(ctx.routeActions().map((r) => [r.job, r.command])),
				});
				plan = out.plan;
				failure = out.failure ?? null;
				ctx.telemetry.onActivity?.();
			} finally {
				if (horizonWatch) clearInterval(horizonWatch);
				await lease?.release();
			}

			// A provider that refused: this decision produced **no answer** (D148).
			// ⇒ 动作预算不消耗它（预算数的是答案）；
			// ⇒ 原因原样记下（audit + telemetry 已经记了 provider 的原话）；
			// ⇒ 退避后重试（provider 恢复了就继续干）；
			// ⇒ 一直坏 ⇒ 结束这一局并说明原因（而不是空转到天荒地老）。
			if (failure) {
				consecutiveFailures += 1;
				ctx.telemetry.noteActionOutcome?.(false);
				const backoff = failureBackoffMs(consecutiveFailures);
				// 页面要看得见"在退避重试"而不是静默卡住（2026-12-22 事故）。
				ctx.telemetry.noteProviderFailure?.(consecutiveFailures, MAX_CONSECUTIVE_FAILURES, backoff, failure.message);
				console.log(
					`[agent] the model call failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ` +
						`${failure.message} - retrying in ${Math.round(backoff / 1000)}s`,
				);
				ctx.audit.write({
					type: "note",
					ts: ctx.now(),
					message: `the model call failed: ${failure.message}`,
					data: { error: failure.message, consecutiveFailures, backoffMs: backoff },
				});
				// The **session's** audit too: that is the file the dashboard's
				// timeline reads and the one a post-hoc analysis opens. Writing
				// only to the global log made the failure invisible to both
				// (2026-12-01: the session's audit had no trace of the 11 rate
				// limits that stopped the agent).
				ctx.session.appendAudit({
					type: "note",
					ts: ctx.now(),
					message: `the model call failed: ${failure.message}`,
					data: { error: failure.message, consecutiveFailures, backoffMs: backoff },
				});
				// **重新挂上这次触发**：失败的那一轮**没有决策** ⇒ 触发器被消费掉了，
				// 而下一个触发要等 90 个游戏日（默认节拍）⇒ provider 恢复了也没人
				// 去问它（真机 2026-12-01：限流之后 agent 再也没动过）。
				// ⇒ 失败 = "这一轮没问成"，不是"这一轮问完了"。
				ctx.scheduler.request(due.trigger);
				if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
					console.log(
						`[agent] the provider failed ${consecutiveFailures} times in a row (last: ${failure.message}) - stopping`,
					);
					ctx.audit.write({
						type: "note",
						ts: ctx.now(),
						message: `the provider failed ${consecutiveFailures} times in a row: ${failure.message}`,
						data: { error: failure.message, consecutiveFailures },
					});
					ctx.session.appendAudit({
						type: "note",
						ts: ctx.now(),
						message: `the provider failed ${consecutiveFailures} times in a row: ${failure.message}`,
						data: { error: failure.message, consecutiveFailures },
					});
					// This run says **nothing about the model**: its actions were cut
					// short by the provider (D148) ⇒ the outcome must name that.
					//
					// **类别也要记下来**（2026-12-03 真机）：配额用完（会恢复 ⇒ 该等
					// 一等再重跑这一格）与鉴权/请求形状坏了（等也没用 ⇒ 坏样本）
					// 是**两种**收场 ⇒ 退出码要能区分 ⇒ 类别由 provider 的**原话**判定。
					ctx.session.update({
						outcome: {
							...(ctx.session.current().outcome ?? {}),
							providerFailed: true,
							providerFailureKind: isRateLimited(failure.message) ? "rate_limited" : "other",
						},
					});
					break;
				}
				await sleep(backoff);
				continue;
			}
			consecutiveFailures = 0;
			ctx.telemetry.noteProviderRecovered?.();
			// The model answered: this is one action of the budget (D137/D148).
			ctx.scheduler.markAnswered();
			ctx.telemetry.noteActionOutcome?.(true);

			// SPEC §4.2 step 5: honour the model's own wake-up ("或等待条件满足").
			// The framework only parses it; the content is the model's call.
			if (plan && plan.wait_until) {
				handlePlanWait(plan.wait_until as { game_days?: unknown; condition?: unknown });
			}
			ctx.publishStage(plan && plan.goal ? plan.goal : undefined);
			if (plan && plan.goal) {
				ctx.audit.write({ type: "note", ts: ctx.now(), message: `plan: ${plan.goal}`, data: { plan } });
				ctx.session.appendAudit({ type: "plan", ts: ctx.now(), plan });
			}

			// Open a new window anchored at post-decision state/day, then record
			// the actions just executed in this decision so the NEXT decision sees
			// both what it did and what changed in the world afterwards (#122).
			const snap = ctx.deps.state.snapshot();
			const dayAfter = ctx.gameDay();
			lastDecisionDays = Math.max(0, dayAfter - dayBeforeDecision);
			tracker = emptyTrackerAfter(baselineOf(snap, dayAfter));
			for (const a of ctx.pendingActions) {
				recordAction(tracker, a);
			}
			ctx.pendingActions.length = 0;

			ctx.session.update({ totals: totalsFromTelemetry(ctx.session.current().totals, ctx.telemetry.snapshot(), snap.totalEvents) });
			const cp = buildStageSummary(ctx.session.current(), formatGameDate(snap.date), ctx.scheduler.count());
			ctx.session.addCheckpoint(cp);
			ctx.getWeb()?.publishCheckpoint(cp);
			console.log(`[agent] decision ${ctx.scheduler.count()} (${due.trigger}) at ${snap.date ? formatGameDate(snap.date) : "?"}`);
		}
	}

	return { run, handlePhase, handleNotable, handlePlanWait };
}