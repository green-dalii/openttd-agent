/* eslint-disable no-console -- intentional runtime logging */
/**
 * Run-finalize-and-reflect tail (REFACTOR Phase B-2).
 *
 * 职责: 在主决策循环退出后落定 session、跑 reflection、返回退出码。
 *   这部分从 runner.ts 原样搬出，零行为变更；测试零改动绿是
 *   "行为不变"的机械证明。
 * 禁止: 决策逻辑、信号处理、调度——这些在 decision-loop / signal-hub。
 */
import { buildReflectionEvidence } from "../evolution/reflect.js";
import { routeFactsFromLedger, saveRouteFacts } from "../evolution/route-facts.js";

import type { FreightAttributionResult } from "./freight-attribution.js";
import type { Agent } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { runReflection } from "../evolution/reflection-run.js";
import { exitCodeForOutcome } from "./provider-failure.js";
import { buildStageSummary } from "./session-store.js";
import { totalsFromTelemetry, formatGameDate } from "./runner-helpers.js";
import { profitPerGameDay } from "../game/profit-meter.js";
import {
	operatingProfitPerGameDay,
	operatingProfitPerDecision,
	deliveredPerDecision,
	type OperatingProfitReading,
} from "../game/operating-profit.js";
import type { WorldState } from "../game/world-state.js";
import type { SessionStore } from "./session-store.js";
import { projectManifest } from "../util/manifest.js";
import type { Telemetry, TelemetrySnapshot } from "./telemetry.js";
import type { RouteLedger } from "./route-ledger.js";
import type { Config } from "../config.js";
import type { RunManifest, RouteStats} from "../types.js";

/**
 * W2 阈值：世界连续多久不推进就算"冻住"（SPEC §10.102）。
 *
 * 取值依据（可查证，不是拍脑袋）：GS 的 `state` 通道每 200 script tick 报一次
 * 自己的日期，注释记的是"约每 3 游戏日"一次 ⇒ 健康世界里这个值每几秒就会变一次；
 * 45 s 远高于任何健康抖动（一个数量级以上），又远低于本次事故的代价
 * （世界冻了 **1 小时**才被人发现）。真机复现（外部 rcon 暂停世界）测得
 * 健康间隔与冻结时长后再校准；未校准前也不许把它说成"已测最优值"。
 */
export const WORLD_FROZEN_AFTER_MS = 45_000;

export interface FinalizeAndReflectArgs {
	cfg: Config;
	world: WorldState;
	session: SessionStore;
	telemetry: Telemetry;
	executorPhase: string;
	reachedDone: boolean;
	scheduler: { count(): number };
	pendingActions: Array<{ tool: string; ok: boolean; summary: string }>;
	routeLedger: RouteLedger;
	/**
	 * Latest per-route economics from the GS (N2-3). Injected as a function so the
	 * finalize step reads whatever the hub last saw, without owning the hub.
	 */
	getRouteStats: () => RouteStats[];
	/**
	 * 货运 F4（A5）：逐线路的**推导**交付量（`freight-attribution.ts` 的结果）。
	 *
	 * 给了就把“这条线运了多少”写进事实（`null` = 归不出来 + 原因）；没给
	 * （旧调用方）行为不变。
	 */
	getFreightAttribution?: () => FreightAttributionResult;
	/**
	 * 公司级**运营利润**读数（Phase D）。
	 *
	 * 与 `netCashFlow` 是**两个量**：净现金流含基建/购车/利息；运营利润只有
	 * “运货收入 − 运行成本”。晋升闸问的是“这条线赚不赚钱”，那是运营利润。
	 * 给了就写进事实与度量行；没给（旧调用方）行为不变。
	 */
	getOperatingProfit?: () => Promise<OperatingProfitReading>;
	/** Assigned arm, recorded in the metric so it is never inferred (N2-5 fix). */
	arm: "treatment" | "control";
	/**
	 * GS error replies during the run (channel health, SPEC §10.66). Recorded so
	 * a partially broken channel cannot hide inside a comparison.
	 */
	gsErrors: number;
	/** R1: per-decision tool budget refusals (reported so a capped run is visible). */
	toolBudgetBlocks?: number;
	/**
	 * 局结束时的暂停状态（2026-09-25）：agent 把自己按停在世界里收场，是**一类必须能被
	 * 过滤掉的局**，不能混进"完成/中止"的平均里（SPEC §10.101）。
	 */
	/**
	 * Who held the world still, and since when.
	 *
	 * `by` is the attribution the comparison needs: a run a **person** stopped
	 * is not a run that failed to learn (SPEC §10.101).
	 */
	agentPause?: { paused: boolean; at: number; by: "dashboard" | "agent" } | null;
	/**
	 * W2：世界有多久没推进 + harness 当时是不是正按着它（SPEC §10.102）。
	 * `frozenForMs === null` = 从未见过 GS 日期（**不知道**，不是冻住）。
	 */
	worldFrozen?: { frozenForMs: number | null; harnessHeld: boolean } | null;
	/**
	 * EPISODE CLOCK (G1, SPEC §10.68). Recorded so a run that never reached its
	 * simulated horizon cannot be averaged with one that did: the wall-clock cap
	 * makes it a stopper, never a result.
	 */
	/**
	 * S1/G4 scenario. "prebuilt" means the route already existed when the
	 * measurement window opened, so the outcome reflects management decisions.
	 * Runs whose scenario never became ready must not be compared (G4).
	 */
	scenario: "freeform" | "prebuilt";
	/**
	 * D3b/S9: the resolved scaffold knobs. Recorded because a benchmark must be
	 * able to prove two runs used the same scaffold - the requested values are
	 * not evidence.
	 */
	manifest?: Partial<RunManifest>;
	/** OpenTTD build reported by the binary at run start (null = unknown). */
	gameVersion?: string | null;
	/** Why the prebuilt setup ended as it did ("ready" | "timeout" | "order_refused"). */
	scenarioReason?: string | null;
	/** Cargo delivered before the measurement window opened (prebuilt only). */
	deliveredAtReady?: number | null;
	episode: {
		simulatedDays: number;
		/** The horizon this episode was measured against (null = none set). */
		horizonDays: number | null;
		reachedHorizon: boolean;
		stopReason: "horizon" | "wall_cap" | null;
	};
	/** Verified-freeze stats (SPEC §10.60); null when the run never froze. */
	freezeStats?: { confirmed: number; unconfirmed: number; failures: number; watchdogTrips: number; maxHoldMs: number } | null;
	/**
	 * Reflection LLM access (R2b). The reflection pass runs through the same
	 * pi-agent-core Agent with `record_lesson`/`record_strategy` tools, so it needs
	 * the provider stream function and model rather than a plain text completion.
	 */
	reflectLlm: { streamFn: ConstructorParameters<typeof Agent>[0]["streamFn"]; model: Model<string> };
}

/**
 * Persist the run, then run reflection (if any decisions were made), then
 * return the exit code. Mirrors the original in-line runner tail 1:1.
 */
/**
 * The denominator of the per-decision readings: the model's **answers** (the
 * actions), not the decisions it *started*.
 *
 * A provider failure is not an action (D148): it produced no plan, so it must
 * not appear in the denominator - otherwise a run that was cut short by a rate
 * limit reads as if the model had done many bad things.
 *
 * 老局（没有 `action` 计数）⇒ 回退到“发起过的决策数”（旧口径，不假装更精确）。
 */
export function decisionDenominator(t: TelemetrySnapshot): number {
	// No `action` counter (an old record) ⇒ the old denominator.
	if (!t.action) return t.totals.decisions;
	// The answers are known: zero answers means **no action** ⇒ the per-decision
	// reading is "not measured" (the denominator is 0 ⇒ the reading function
	// returns null), never "profit divided by the attempts".
	return t.action.answers;
}

export async function runFinalizeAndReflect(args: FinalizeAndReflectArgs): Promise<number> {
	const {
		cfg,
		world,
		session,
		telemetry,
		executorPhase,
		reachedDone,
		scheduler,
		pendingActions,
		routeLedger,
		getRouteStats,
		getFreightAttribution,
		getOperatingProfit,
		arm,
		freezeStats,
		reflectLlm,
	} = args;
	const snap = world.snapshot();
	const c0 = snap.companies.get(0);
	// 公司级运营利润读数（Phase D）：问一次拿**最终**读数（账本在 runner 里）。
	const operatingProfit = getOperatingProfit ? await getOperatingProfit() : null;
	console.log(
		`[agent] RESULT: constructionDone=${reachedDone} phase="${executorPhase}" vehicles=${c0?.stats?.vehicles ?? "?"} stations=${c0?.stats?.stations ?? "?"} money=${c0?.economy ? c0.economy.money.toString() : "?"}`,
	);

	const finalTelemetry = telemetry.snapshot();
	// 每决策读数的分母（**动作数**）与分子（整局交付量）。
	//
	// 分母是**模型的答案数**（= 动作数），不是“发起过的决策数”：provider 的
	// 失败**不是动作**（D148）⇒ 把它算进分母会把一局的每决策读数**稀释**掉
	// （真机 2026-12-02：一局 2 个答案 + 6 次 429 失败 ⇒ 用 8 当分母，
	// 运营利润/决策被砍到 1,965；用 2 才是 7,861 —— 后者才是“每个动作赚多少”）。
	const decisions = decisionDenominator(finalTelemetry);
	const deliveredRunTotal = c0?.deliveredRun?.total ?? null;
	session.saveTelemetry(finalTelemetry);
	session.update({ totals: totalsFromTelemetry(session.current().totals, finalTelemetry, snap.totalEvents) });
	session.addCheckpoint(
		buildStageSummary(session.current(), formatGameDate(snap.date), Math.max(1, scheduler.count())),
	);
	console.log(
		`[agent] tokens: in=${finalTelemetry.usage.total.input} out=${finalTelemetry.usage.total.output} ` +
			`reasoning=${finalTelemetry.usage.total.reasoning} total=${finalTelemetry.usage.total.totalTokens} ` +
			`cost=$${finalTelemetry.usage.total.costTotal.toFixed(4)}`,
	);
	console.log(
		`[agent] tools: ${finalTelemetry.totals.toolCalls} calls, ${finalTelemetry.totals.toolFailures} failed` +
			`${finalTelemetry.totals.budgetBlocks ? `, ${finalTelemetry.totals.budgetBlocks} refused` : ""}`,
	);
	session.finalize({
		status: reachedDone ? "completed" : "aborted",
		// Provenance: which build produced this world.
		gameVersion: args.gameVersion ?? null,
		arm,
		freeze: freezeStats ?? null,
		// D3b/S9: the run manifest. Served model comes from telemetry (what the
		// provider actually answered with); the knobs come from the resolved
		// options - requested values are not evidence.
		// One projection (manifest.ts): a field added there cannot be dropped here.
		manifest: projectManifest({
			...args.manifest,
			// Served model is the one the provider ANSWERED with - only telemetry knows.
			servedModel: finalTelemetry.brain?.servedModel ?? null,
		}),
		outcome: {
			constructionDone: reachedDone,
			phase: executorPhase || undefined,
			vehicles: c0?.stats?.vehicles ?? undefined,
			stations: c0?.stats?.stations ?? undefined,
			money: c0?.economy ? c0.economy.money.toString() : undefined,
			// N2-4: the flow metric. Money is spending-dominated (building costs),
			// so "did the lines earn" needs income, and a missing reading stays
			// missing rather than becoming 0.
			income: c0?.economy && Number.isFinite(Number(c0.economy.income)) ? Number(c0.economy.income) : undefined,
			// Issue #104 P0b: `income` 是**当年迄今净现金流**（年边界归零），
			// 不是"这一局的收益"。本局的收益读数是**净现金流** `money − loan`
			// （引擎创建公司时二者相等 ⇒ 自创建以来的净现金流，跨 1 月 1 日成立），
			// 速率的分母是**这一局实际经过的游戏日**（`simulatedDays`）。
			netCashFlow: c0?.profit?.netCashFlow ?? undefined,
			// 是否**真的**与引擎自报的整年值核对过（跨过年边界且对得上）。
			netCashFlowVerified: c0?.profit?.reconciled ?? undefined,
			profitPerDay: profitPerGameDay(c0?.profit?.netCashFlow ?? null, args.episode.simulatedDays) ?? undefined,
			// 公司级**运营利润**（Phase D）：与净现金流是**两个量**（不含基建/购车/
			// 利息）。没测到就不写（不是 0）；不完整时明说“是下界”。
			...(operatingProfit ? { operatingProfit: operatingProfit.operatingProfit ?? undefined } : {}),
			...(operatingProfit
				? {
						operatingProfitPerDay:
							operatingProfitPerGameDay(operatingProfit.operatingProfit, args.episode.simulatedDays) ?? undefined,
						operatingProfitComplete: operatingProfit.complete,
					}
				: {}),
			// **每决策**读数（质量口径，D137）：`/日` 的分母是"环境走了多少天"
			// ⇒ 它把「动作了多少」混进来 ⇒ 两臂的 `/日` 差可以是「问得多」而不是
			// 「做得好」⇒ ⇒ 问「策略好不好」要读**每决策**（`/日` 继续当公司口径）。
			...(operatingProfitPerDecision(operatingProfit?.operatingProfit ?? null, decisions) !== null
				? { operatingProfitPerDecision: operatingProfitPerDecision(operatingProfit?.operatingProfit ?? null, decisions)! }
				: {}),
			...(deliveredPerDecision(deliveredRunTotal, decisions) !== null
				? { deliveredPerDecision: deliveredPerDecision(deliveredRunTotal, decisions)! }
				: {}),
			// N2-4b: the least confounded outcome - cargo actually moved. `income`
			// is net of expenses, so every construction run is negative by
			// construction; delivered cargo is not.
			delivered:
				c0?.economy && c0.economy.deliveredCargo !== undefined
					? Number(c0.economy.deliveredCargo)
					: undefined,
			// SPEC §10.65: the raw counter resets every quarter, so the number
			// above measures a random partial quarter. This is the integrated
			// "delivered during the run" figure, and it is what comparisons use.
			deliveredRun: c0?.deliveredRun && c0.deliveredRun.total !== null ? c0.deliveredRun.total : undefined,
			deliveredRunComplete: c0?.deliveredRun ? c0.deliveredRun.complete : undefined,
			// 按货种的拆分（monitor 口径）：客运（PASS）单独一项 —— admin 的
			// 单个计数器把两者加在一起，分不开（SPEC §10.65）。没上报就是没有。
			deliveredByCargo:
				snap.companyCargo && Array.isArray(snap.companyCargo.byCargo) && snap.companyCargo.byCargo.length
					? snap.companyCargo.byCargo
					: undefined,
			gsErrors: args.gsErrors,
			// 暂停收场：记成 outcome 的两个独立事实（是否被暂停结束 / 谁按的），
			// 缺省是 undefined（"不是这个原因"），不是 false（"确实没暂停过"）——
			// 区分"没发生"与"没记录"。
			blockedByPause: args.agentPause?.paused ? true : undefined,
			// **谁按的**：页面按钮（"dashboard"）与 agent 自己（"agent"）是两种事
			// —— 前者是「人停掉的局」，后者是「模型自己选择停」。
			pausedBy: args.agentPause?.paused ? args.agentPause.by : undefined,
			pausedAt: args.agentPause?.paused ? args.agentPause.at : undefined,
			// W2（SPEC §10.102）：世界不推进且**没有人按住它** → 这局测的不是
			// agent 的能力，实验统计必须能把它与"agent 自己停了"（上面三个字段）
			// 区分开。只写 true；`worldFrozenMs` 始终记下（它是证据，boolean 是结论）。
			worldFrozenMs: args.worldFrozen?.frozenForMs ?? undefined,
			worldFrozen:
				args.worldFrozen &&
				args.worldFrozen.frozenForMs !== null &&
				args.worldFrozen.frozenForMs > WORLD_FROZEN_AFTER_MS &&
				!args.worldFrozen.harnessHeld
					? true
					: undefined,
			toolBudgetBlocks: args.toolBudgetBlocks,
			// 线路数（归一化的分母）：GS 登记的线路 = 模型下单、GS 接受的那几条。
			// 0 是真的读数（模型什么都没建）⇒ 归一化时它变成"不可比"，不是 0。
			lines: args.getRouteStats().length,
			scenario: args.scenario,
			scenarioReason: args.scenarioReason ?? null,
			deliveredAtReady: args.deliveredAtReady ?? null,
			simulatedDays: args.episode.simulatedDays,
			horizonDays: args.episode.horizonDays,
			reachedHorizon: args.episode.reachedHorizon,
			totalEvents: snap.totalEvents,
		},
	});

	// C-2 (SPEC 10.43): a run that never ordered a route has no learnable
	// strategy - its "lessons" are noise injected as experience. Reflection and
	// fact-persisting both require at least one order (C-1 saves facts only for
	// real orders; lie-flat runs leave no route-facts.jsonl).
	const orderedRoutes = routeLedger.all().length;
	if (finalTelemetry.totals.decisions > 0 && orderedRoutes > 0) {
		// C-1: persist route facts deterministically - the ledger already holds
		// the precise data; an LLM summarization pass would prose-ify it away.
		// N2-3: attach the route's RESULT (vehicles/waiting/profit) to the fact.
		// The ledger knows which job was ordered; the hub knows what that job's
		// line ended up doing. Joining them is what turns "I ordered 9->12" into
		// "9->12 ended with 6 vehicles, 146 waiting, -308 profit".
		const statsByJob = new Map(getRouteStats().map((r) => [r.job, r]));
		// 货运 F4（A5）：把**推导的**逐线路交付量一起写进事实（归不出来 ⇒ null + 原因）。
		const deliveredByJob = new Map<number, { amount: number | null; reason: string | null }>();
		for (const r of getFreightAttribution?.().routes ?? []) {
			deliveredByJob.set(r.job, { amount: r.amount, reason: r.reason });
		}
		saveRouteFacts(
			cfg.dataDir,
			routeFactsFromLedger(routeLedger.all(), statsByJob, deliveredByJob),
		);
		try {
			const report = await runReflection({
				streamFn: reflectLlm.streamFn,
				model: reflectLlm.model,
				dataDir: cfg.dataDir,
				facts: {
					sessionId: session.id,
					seed: cfg.seed,
					summary: {
						money: c0?.economy ? Number(c0.economy.money) : 0,
						// The outcome the run is actually judged by (SPEC §10.65) plus
						// the simulated length; without them reflection reasons about
						// spending, not about throughput.
						delivered: c0?.deliveredRun?.total ?? null,
						simulatedDays: args.episode.simulatedDays,
						episodeStop: args.episode.stopReason,
						vehicleCount: c0?.stats?.vehicles ?? 0,
						stationCount: c0?.stats?.stations ?? 0,
						decisions: finalTelemetry.totals.decisions,
						toolCalls: finalTelemetry.totals.toolCalls,
						toolFailures: finalTelemetry.totals.toolFailures,
						// D151: refusals are not failures - the reflection must see both.
						budgetBlocks: finalTelemetry.totals.budgetBlocks,
						constructionDone: reachedDone,
						// The run's **measured** profit rate (Issue #104 P0b). The old
						// reading was `income / 365`: `income` is the *current year's*
						// net cash flow (SPEC §10.55) and 365 is a year length, so it
						// was neither a per-game-day profit nor this run's profit.
						// Now: net cash flow over the run / the days this run took.
						netCashFlow: c0?.profit?.netCashFlow ?? null,
						profitPerDay: profitPerGameDay(c0?.profit?.netCashFlow ?? null, args.episode.simulatedDays),
						// 公司级运营利润（Phase D）：与净现金流是两个量（缺失不折零）。
						operatingProfit: operatingProfit?.operatingProfit ?? null,
						operatingProfitPerDay: operatingProfitPerGameDay(
							operatingProfit?.operatingProfit ?? null,
							args.episode.simulatedDays,
						),
						operatingProfitComplete: operatingProfit?.complete ?? null,
						// 每决策读数（质量口径）：反射要能看见「每问一次赚了多少」。
						// 分母是**模型的答案数**（`decisions`），不是发起过的决策数：
						// provider 的失败**不是动作**（D148/D155）⇒ 用 8 当分母会把
						// 7,861 砍成 1,965 ⇒ 而这个数会被写成 lesson 并**注入后续每一局**。
						operatingProfitPerDecision: operatingProfitPerDecision(
							operatingProfit?.operatingProfit ?? null,
							decisions,
						),
						deliveredPerDecision: deliveredPerDecision(
							c0?.deliveredRun?.total ?? null,
							decisions,
						),
						// The game's own yearly profit (raw reading, keeps its meaning).
						income: c0?.economy && Number.isFinite(Number(c0.economy.income)) ? Number(c0.economy.income) : null,
						durationMs: Math.max(0, Date.now() - Number(session.current().startedAt || Date.now())),
					},
					evidence: [
						...buildReflectionEvidence({
							stages: session.current().checkpoints,
							actions: pendingActions,
						}),
						// The decision->outcome ledger: facts reflection needs to
						// say something about CHOICES, not just about the outcome.
						...routeLedger.lines(),
					],
				},
			});
			console.log(
				report.ok
					? `[evolution] reflection: ${report.lessonsSaved} lesson(s) kept, ` +
							`${report.strategiesPromoted} strategy card(s) promoted`
					: `[evolution] reflection failed: ${report.error}`,
			);
			// 反思的**证据**要能事后诊断，而不是只活在 /tmp 的 console 里（M1）。
			// 落审计：模型调了哪些工具、被拒几次、它到底说了什么（截断）。
			session.appendAudit({
				type: "reflection",
				ts: Date.now(),
				ok: report.ok,
				// 失败原因也要留下：否则"反思失败"同样是不可诊断的
				error: report.error ?? null,
				lessonsSaved: report.lessonsSaved,
				lessonsSuperseded: report.lessonsSuperseded,
				strategiesPromoted: report.strategiesPromoted,
				toolCalls: report.toolCalls,
				toolNames: report.toolNames,
				retries: report.retries,
				rejections: report.rejections,
				replyPreview: report.replyPreview,
			});
		} catch (err) {
			console.log(`[evolution] reflection error: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// 退出码：**止损不是失败**。
	//
	// 为什么（2026-11-08，ROADMAP 的"止损型 run 一律 exit 1"）：一局因为
	// token/花费上限、视界、墙钟、agent 自己暂停而**收场**时，数据是齐的
	// （manifest + 度量 + 台账）⇒ 那是**一次正常的结果** ⇒ 退出码 0。
	// 施工没做完也是**结果**（agent 不会建线 —— 那是学习结果，不是崩溃）。
	//
	// ⇒ 退出码只回答"**harness 跑完了这一局吗**"：真失败（GS 没起来、游戏崩了、
	// runner 抛错）走的是**别的路径**（runner 里那些 `return 1` 与 CLI 的 catch）
	// ⇒ CI 不会被正常止损刷屏，而真失败仍然是红的。
	//
	// 这一局的**结果**在 manifest 的 outcome 里（结局十类，B5）⇒ CI 该读那个，
	// 不是读退出码。
	//
	// **一个例外**：provider 把这一局**打断**了（真机 2026-12-03：配额用完，
	// 365/400 个游戏日）⇒ 这不是「止损」，是**外部故障把这一局截断了** ⇒
	// 退出码必须说出「批次该怎么办」：
	//   - 配额用完（会恢复）⇒ `EXIT_RATE_LIMITED`（3）⇒ 等配额恢复后**重跑这一格**；
	//   - 其它 provider 故障（等也没用）⇒ 1 ⇒ 这一格是**坏样本**。
	// 旧行为（返回 0）把两种都当成「跑完了」⇒ runner 不重试 ⇒ 25 分钟的槽位被丢掉。
	return exitCodeForOutcome(session.current().outcome);
}
