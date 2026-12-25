/* eslint-disable no-console */
/**
 * Agent runner — boot the game and drive it with the pi-agent-core brain.
 *
 * 职责: 编排「LLM 决策 → 命令通道 → 施工 → 观测回灌」的完整 M2 闭环，复用
 *   v0.2 已验证的引导步骤（deploy packs / attach GS / start_ai）+ Bash 命令通道。
 *   provider 可插拔：默认 faux（脚本化，离线可复现地证明接线），可选真实 provider。
 * 事实来源: SPEC §4.2（决策循环）、§10.10-§10.15（引导与施工事实）。
 * 禁止: 在信号回调里做 async 收尾（§10.6）；阻塞等待施工（异步轮询）。
 */

import { OpenTTDProcessManager } from "../game/process-manager.js";
import { APP_VERSION } from "../version.js";
import { WorldState } from "../game/world-state.js";
import { AdminClient } from "../game/admin-client.js";
import path from "node:path";
import { renameSync, statSync } from "node:fs";
import { AdminUpdateType, ALL_COMPANIES } from "../game/admin-protocol.js";
import {
	deploySquirrelPacks,
	selectBridgeGsInConfig,
	BRIDGE_GS_NAME,
	EXECUTOR_AI_NAME,
} from "../game/squirrel-deploy.js";
import type { Config } from "../config.js";
import { createAgent, SYSTEM_PROMPT, DEFAULT_MAX_TOOL_CALLS_PER_DECISION } from "./runtime.js";
import { diagnoseRoutes, type RouteDiagRoute } from "./route-diagnosis.js";
import { agentDecisionAgent, laneDecisionAgent } from "./decision-agent.js";
import { readGameVersion } from "../game/version.js";

/**
 * The digest shape comes from the runtime, never a hand-written copy: adding a
 * field there must reach the manifest without touching this file (D74).
 */
type PayloadDigest = () => ReturnType<HarnessRuntime["getPayloadDigest"]>;
import { assertCostCapEnforceable, resolveRunLimits } from "./run-budget.js";
import { harnessIssueToAuditNote } from "./harness-events.js";
import { createHarnessRuntime, harnessEnabled, HARNESS_LANE_NAME, type HarnessRuntime } from "./harness-runtime.js";
import { scaffoldHash, type FingerprintableTool } from "./scaffold-fingerprint.js";
import type { AgentOptions } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
/** pi-agent-core's StreamFn, via AgentOptions. */
type AgentOptionsStreamFn = AgentOptions["streamFn"];
import { DecisionScheduler, DEFAULT_MAX_DECISIONS } from "./scheduler.js";
import { DEFAULT_DECISION_CADENCE_DAYS, DEFAULT_FAILURE_BACKOFF_MS } from "./scaffold-knobs.js";
import { buildStageView } from "./stage-view.js";
import { createOperatingProfitLedger } from "../game/operating-profit.js";
import { captureMinimap, MINIMAP_REL_PATH } from "../game/minimap.js";
import type { ActionResult, AgentDeps } from "./types.js";
import type { Models } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { DecisionAgent } from "./decision-agent.js";
import { createTools } from "./tools/index.js";
import { observationShapeHash } from "./world-facts.js";
import { fauxAssistantMessage, fauxToolCall, createFauxCore } from "@earendil-works/pi-ai";
import { buildBrain, redactKey } from "./provider.js";
import { Telemetry } from "./telemetry.js";
import { selectionStores } from "./selection.js";
import {
	SessionStore,
	newSessionId,
	reconcileStaleSessions,
	sessionHooks,
} from "./session-store.js";
import { createLlmApi } from "./llm-api.js";
import { WebServer } from "../web/server.js";
import { pruningTransformContext } from "./context.js";
import {
	loadMemory,
	makeLessonProvider,
	memoryCounts,
	recallMemory,
	type LoadedMemory,
} from "../evolution/memory.js";
import { routeFeatureProviderFor } from "../evolution/route-features.js";
import { pastRunScores, renderScoreHistory } from "../evolution/score-history.js";
import { readMetrics } from "../evolution/store.js";
import { joinRoutesWithLedger, routeWireFacts, fleetDecomposition } from "./route-stats.js";
import { makeFreezeController } from "./freeze.js";
import { actionCatalog } from "./tools/catalog.js";
import { RouteLedger } from "./route-ledger.js";
import { makeSignalHub, type SignalHub } from "./signal-hub.js";
import { createDecisionLoop } from "./decision-loop.js";
import { runDecision } from "./loop.js";
import { runFinalizeAndReflect } from "./reflect-run.js";
import { evolutionHooks } from "../evolution/web-view.js";
import { AuditLog } from "./audit.js";
import { isLlmConfigured } from "../config.js";
import { toWireSnapshot } from "../game/wire-snapshot.js";
import { createEpisode } from "./episode.js";
import { stringifyJson } from "../util/json.js";
import { prebuiltTimeoutMs, runPrebuiltScenario } from "./prebuilt.js";

/** Blueprint job id used by the prebuilt scenario (same one the v02 oracle uses). */
export const PREBUILT_JOB = 101;

/**
 * How long the world may stay frozen for ONE decision (ms).
 *
 * 为什么是 15 分钟（D152）：看门狗的作用是抦住**卡死**的决策，不是抦住**慢**的
 * 决策 —— 真机上一次决策要 4–7 分钟（模型思考 + 工具执行），旧的 120 秒上限会在
 * 决策中途把世界放出来 ⇒ 节拍失效（世界在模型思考时又走了好几个月）。
 */
const FREEZE_MAX_HOLD_MS = 900_000;


export interface AgentRunOptions {
	/** Seconds to observe construction after the decision(s). 0 = until Ctrl-C. */
	seconds?: number;
	/**
	 * Episode horizon in SIMULATED game days (G1, SPEC §10.68). Preferred over
	 * `seconds`: the wall clock is only a safety cap, so the same episode length
	 * means the same amount of world regardless of machine load or pauses.
	 */
	gameDays?: number;
	/**
	 * Which runtime drives the loop.
	 *
	 * `undefined` = follow the process (`AGENT_HARNESS=1` ⇒ harness, else the
	 * plain agent). Set explicitly by the dashboard, which may only choose among
	 * the backends the process allows — the harness one stays off unless the
	 * operator enabled it (ROADMAP §3 不变量).
	 */
	backend?: "agent" | "harness";
	/**
	 * S1/G4: build a deterministic route BEFORE the measurement window opens, so
	 * the episode measures management decisions instead of construction luck.
	 * Default "freeform" keeps the historical behaviour.
	 */
	scenario?: "freeform" | "prebuilt";
	/** Wall-clock bound on the prebuilt setup (protects against a wedged game). */
	prebuiltTimeoutMs?: number;
	/** Scripted plan for the faux provider: towns to build between. */
	planTowns?: { from?: number; to?: number };
	/**
	 * Explicit opt-in to the scripted (non-LLM) brain. Without it, agent mode
	 * refuses to run when no LLM is configured instead of silently simulating
	 * (docs/STARTUP-AND-LIFECYCLE.md §1).
	 */
	offlineDemo?: boolean;
	/**
	 * Pause the world while the model thinks and acts (SPEC §10.59).
	 * Default false: frozen runs trade wall-clock for a snapshot the model can
	 * trust, which is an experiment variable, not an obvious default.
	 */
	freeze?: boolean;
	/**
	 * Seed the agent with cross-game memory. Default TRUE - this is the mechanism
	 * of self-evolution (src/evolution/memory.ts). Set false only for the control
	 * arm of the M3 experiment.
	 */
	injectMemory?: boolean;
	/** Max decision turns to run (default 1). */
	maxTurns?: number;
	/**
	 * An already-running WebServer to attach to (supervised mode). When given,
	 * the run must NOT start its own - two servers would fight over the port and
	 * the dashboard would only see half the state.
	 * See docs/AGENT-LOOP-AND-CONTROL.md §3.1.
	 */
	web?: unknown;
	/** External control hooks for the supervisor (stop/pause/resume). */
	control?: {
		onReady?: (h: {
			stop: () => void;
			/** false = rcon 未投递（supervisor 不会置 paused）。 */
			pause: () => Promise<boolean> | boolean;
			resume: () => Promise<boolean> | boolean;
			/** 本局 session id（supervisor 状态里要带，否则页面认不出是哪一局）。 */
			sessionId?: string;
			/**
			 * Ask the game for the **full** industry / cargo list ("数据按需全量").
			 *
			 * 观测面只带**取样**（产业按产量前 12、货种只报有产量的）⇒ 载荷不涨；
			 * 要全量时**按需问一次**（页面与 agent 工具都走这里）。
			 */
			fullData?: (kind: "industries" | "cargo") => Promise<unknown>;
			/**
			 * Ask the game **why a route is not moving** (Issue #113).
			 *
			 * 同一套诊断（`diagnoseRoutes`）与 agent 的 `diagnose_route` 工具
			 * 共用 ⇒ 页面上看到的理由与模型看到的是**同一份**，不会各说各话。
			 * 按需问（不逐帧扫全图）。
			 */
			routeDiagnosis?: (job?: number) => Promise<unknown>;
		}) => void;
		/**
		 * agent **自己**改了暂停状态（`set_pause`）。serve 用它把归因写进 supervisor
		 * （唯一写者）；没有它（CLI 单跑）时 runner 自己 publishRun。
		 */
		onAgentPause?: (paused: boolean, at: number) => void;
	};
	/** Min wall-clock gap between two LLM decisions (default 5s). */
	decisionMinGapMs?: number;
	/** Game days between periodic decisions (default 90). */
	decisionIntervalDays?: number;
	/** Scheduler poll interval (default 1s). */
	decisionTickMs?: number;
	/** Hard cap on decisions per run; 0 = unlimited (default). */
	maxDecisions?: number;
	/**
	 * Dashboard port in agent mode. Undefined ⇒ no dashboard (CLI-only run);
	 * 0 ⇒ ephemeral port. Agent mode serves the same live dashboard the watch
	 * mode does, including telemetry (SPEC §4 / docs/DASHBOARD-API.md).
	 */
	webPort?: number;
}

// Pure helpers moved to ./runner-helpers.ts (REFACTOR Phase B-1).
import { savegameName,
	sleep,
	formatGameDate,
		gameDaysSinceStart,
	describeBrainSelection,
	HEARTBEAT_MS, sendControlCommand } from "./runner-helpers.js";

/** Run one agent-driven session. Returns process exit code. */
/**
 * Run one agent-driven session. Returns process exit code.
 *
 * **The game process must never outlive the run** — not even when the run
 * FAILED. A leaked server keeps the admin and game ports, so the NEXT run is
 * refused with "ports: already in use" — a symptom that points at the wrong
 * cause entirely (the real cause is the failure that just happened). This
 * happened for real on 2026-11-29: a run that failed on an unknown model left
 * its OpenTTD server running, and the user's next e2e could not start.
 */
export async function runAgent(cfg: Config, opts: AgentRunOptions = {}): Promise<number> {
	const mgr = new OpenTTDProcessManager(cfg);
	try {
		return await runEpisode(cfg, opts, mgr);
	} finally {
		// Idempotent: the normal path already stopped it in `teardown`.
		await mgr.stop();
	}
}

/** The episode itself (the game lifetime). The wrapper owns the cleanup. */
async function runEpisode(
	cfg: Config,
	opts: AgentRunOptions,
	mgr: OpenTTDProcessManager,
): Promise<number> {
	// When this run started: the score history (S5) must not list the current
	// run's own row as a past run.
	const runStartedAtMs = Date.now();
	// Self-heal history left behind by a previous process that died without
	// finalizing (SIGKILL / crash): those records would otherwise show as
	// "running" in the dashboard forever.
	const reconciled = reconcileStaleSessions(cfg.dataDir);
	if (reconciled.length) {
		console.log(`[agent] reconciled ${reconciled.length} abandoned session(s) -> interrupted`);
	}
	const _world = new WorldState({ fromSavegame: Boolean(cfg.savegame) });
	let client: AdminClient | null = null;
	let stopRequested = false;
	/** True once `teardown` has done its work (so it runs exactly once). */
	let tornDown = false;
	let obsTimer: ReturnType<typeof setInterval> | null = null;
	let fleetTimerRef: ReturnType<typeof setInterval> | null = null;
	let heartbeatTimerRef: ReturnType<typeof setInterval> | null = null;
	let telemetryTimerRef: ReturnType<typeof setInterval> | null = null;
	let closeBrainRef: (() => Promise<void>) | null = null;
	let onCrashRef: ((err: unknown) => void) | null = null;

	// Fail fast before spawning OpenTTD if no LLM is configured in non-demo mode.
	if (!isLlmConfigured(cfg.llm) && !opts.offlineDemo) {
		throw new Error(
			"no LLM configured: refusing to run a simulated game. " +
				"Configure a provider (Configure page, or LLM_PROVIDER/LLM_MODEL), " +
				"or pass --offline-demo to run the scripted demo explicitly.",
		);
	}
	const requestStop = () => {
		if (stopRequested) return;
		stopRequested = true;
	};
	process.once("SIGINT", requestStop);
	process.once("SIGTERM", requestStop);
	const detachListenersAndTimers = () => {
		if (obsTimer) {
			clearInterval(obsTimer);
			obsTimer = null;
		}
		if (fleetTimerRef) {
			clearInterval(fleetTimerRef);
			fleetTimerRef = null;
		}
		if (heartbeatTimerRef) {
			clearInterval(heartbeatTimerRef);
			heartbeatTimerRef = null;
		}
		if (telemetryTimerRef) {
			clearInterval(telemetryTimerRef);
			telemetryTimerRef = null;
		}
		process.off("SIGINT", requestStop);
		process.off("SIGTERM", requestStop);
		process.off("SIGHUP", requestStop);
		if (onCrashRef) {
			process.off("uncaughtException", onCrashRef);
			process.off("unhandledRejection", onCrashRef);
			onCrashRef = null;
		}
	};
	mgr.onExit = (code) => {
		if (!stopRequested && code !== 0) console.error(`[agent] server exited unexpectedly code=${code}`);
	};

	// --- boot the game (same verified steps as v0.2) ---
	console.log(`[agent] deploying packs (${BRIDGE_GS_NAME}, ${EXECUTOR_AI_NAME})…`);
	await deploySquirrelPacks(cfg);
	await mgr.ensureSandboxConfig();
	await selectBridgeGsInConfig(cfg);
	// 从存档开局（fork 路径）：`-g <savegame>` 追加在生成新图的那些参数之后
	// （探针 #106 已验证的拼法）⇒ 存档决定地图与起点日期，seed/year 不再决定。
	await mgr.start({ extraArgs: cfg.savegame ? ["-g", cfg.savegame] : [] });
	await mgr.waitForAdminPort(25_000);

	// D4/S6: the knobs actually applied to this run (validated at config load;
	// defaults keep the historical behaviour).
	const scaffold = cfg.llm.scaffold ?? {
		thinkingLevel: "off" as const,
		toolBudget: DEFAULT_MAX_TOOL_CALLS_PER_DECISION,
		contextBudgetTokens: 0,
		decisionBudget: DEFAULT_MAX_DECISIONS,
		failureBackoffMs: DEFAULT_FAILURE_BACKOFF_MS,
		cadenceDays: DEFAULT_DECISION_CADENCE_DAYS,
	};

	// Decision cadence + the causality window handed to the model. The framework
	// owns *when* to ask; the LLM owns *what* to do (docs/AGENT-LOOP-AND-CONTROL §1).
	const scheduler = new DecisionScheduler({
		minGapMs: opts.decisionMinGapMs ?? 5_000,
		intervalGameDays: opts.decisionIntervalDays ?? 90,
		// The action budget: how many times the model may be asked in this run.
		// Fixed ⇒ the run's action count is a budget, not a side effect of how
		// long the game happened to run (D137).
		maxDecisions: scaffold.decisionBudget,
		// The decision cadence (D152): the minimum game days between two
		// decisions. 0 = off (the old behaviour).
		minGameDaysBetweenDecisions: scaffold.cadenceDays,
	});
	// Decision->outcome ledger: which decision ordered which route, and what was
	// observed afterwards. Reflection used to receive only outcome summaries and
	// could only write vacuous lessons (SPEC §10.34) - it had no per-choice facts.
	const routeLedger = new RouteLedger();

	// Signal hub owns: world ingest routing, exec phase / stage state, build ack
	// recording, fleet/station notable detection, and boot-event buffering
	// (REFACTOR Phase B-3). It is created BEFORE `new AdminClient` because the
	// callback fires during boot, and lazy refs (getWeb/getSession) are
	// intentionally null until later in the run.
	const hub: SignalHub = makeSignalHub({
		world: _world,
		getWeb: () => web,
		getSession: () => sessionRef,
		routeLedger,
		getDecisionCount: () => scheduler.count(),
		onPhaseChange: (phase) => onPhaseChange?.(phase),
		onNotableEvent: (summary) => onNotableEvent?.(summary),
	});
	// Set below (after the session exists) so events during boot are still safe.
	let onPhaseChange: ((phase: string) => void) | null = null;
	let onNotableEvent: ((summary: string) => void) | null = null;

	// --- forward declarations, deliberately ABOVE `new AdminClient` -------------
	//
	// The admin callbacks below fire DURING boot, i.e. before the SessionStore
	// (further down) and the dashboard (much further down) are constructed. A
	// `let web` declared next to its assignment is in the temporal dead zone when
	// those callbacks run: reading it throws "Cannot access 'web' before
	// initialization", which kills every callback, so the GS never heartbeats and
	// the run aborts with a message that points nowhere near the real cause.
	//
	// Anything the callbacks touch must therefore be declared here. `web` starts
	// null because there is genuinely nothing to publish to yet.
	let web: WebServer | null = null;
	let sessionRef: SessionStore | null = null;
	client = new AdminClient({
		cfg,
		callbacks: {
			onEvent: hub.onEvent,
			onStatusChange: (s, d) => {
				if (s === "error") console.error(`[agent] admin error: ${d ?? s}`);
			},
		},
	});
	// 握手要等到 Welcome（不是 TCP 连上就算数）：OpenTTD 自举窗口里连接会被
	// 踢/被 reset，一次失败必须重试（2026-10-07 真机事故，见 admin-client 注释）。
	await client.connectAuthed(30_000);

	const gsDeadline = Date.now() + 20_000;
	while (hub.getGsCount() === 0 && Date.now() < gsDeadline && !stopRequested) await sleep(250);
	if (hub.getGsCount() === 0) {
		console.error("[agent] ERROR: BridgeV1 GS never heartbeated.");
		await teardown();
		return 1;
	}
	console.log("[agent] GS alive. starting executor…");
	client.rcon(`start_ai "${EXECUTOR_AI_NAME}"`);

	// wait for the executor company to appear (boot phase)
	const bootDeadline = Date.now() + 20_000;
	while (hub.getStage() !== "boot" && Date.now() < bootDeadline && !stopRequested) {
		client.poll(AdminUpdateType.CompanyInfo, ALL_COMPANIES);
		await sleep(500);
	}
	console.log(`[agent] executor booted (phase="${hub.getPhase()}")`);

	// --- assemble the brain ---
	// Real provider when configured (LLM_BASE_URL/LLM_MODEL, or dashboard/CLI);
	// otherwise the offline faux provider (scripted) so the wiring is still
	// demonstrable without a key. faux is NOT a real LLM — it cannot validate
	// decision quality, only the command plumbing.
	// Verified freeze controller (only when asked for). Defined before the loop and
	// reused at finalize so the run record can PROVE the freeze really happened.
	// W2（SPEC §10.102）：**harness 自己按住世界**的时刻表，单一写者。
	//
	// 背景：agent 在 turn 22 自己 `set_pause` 后，世界冻结了一小时，而"世界不推进"
	// 当时只是页面上一句话，run 记录里没有任何事实。要判定"世界冻了"，必须先能
	// 回答"是不是我们自己按住的"——三条路径都会按住世界，全部写这里：
	//   ① agent 的 set_pause（onPauseChanged）
	//   ② 页面按钮 / serve 的 pause 钩子（opts.control.onReady）
	//   ③ freeze 模式为快照决策持有的暂停（下面的 freezeCtl）
	// 于是"日期不动且**没有人**按住它"才能被写成 worldFrozen；反之就是 W1 的
	// blockedByPause（被人为停掉的局，不是"没学会"）。
	let worldHeldSince: number | null = null;
	const markWorldHeld = (): void => {
		if (worldHeldSince === null) worldHeldSince = Date.now();
	};
	const markWorldReleased = (): void => {
		worldHeldSince = null;
	};

	const freezeCtl =
		(opts.freeze === true || scaffold.cadenceDays > 0)
			? makeFreezeController({
					pause: () => {
						markWorldHeld();
						return client!.rconAwait("pause");
					},
					unpause: () => {
						markWorldReleased();
						return client!.rconAwait("unpause");
					},
					now: () => Date.now(),
					log: (m) => console.log(m),
					// The hold limit must exceed one decision: a decision is minutes
					// of wall clock, and the watchdog exists to catch a **hung**
					// decision, not a slow one (D152).
					maxHoldMs: FREEZE_MAX_HOLD_MS,
				})
			: undefined;

	// `routeStats` is what makes `inspect_route` possible (N2-2): the hub keeps the
	// newest reading per route, the tool reads it on demand. Wiring it here (not in
	// the tool) keeps the tool unit-testable with a fake.
	const deps: AgentDeps = {
		sink: client,
		state: _world,
		routeStats: () => hub.getRouteStats(),
		freightAttribution: () => hub.getFreightAttribution(),
		// agent 自己调 `set_pause` → 记录归因并推给页面（"谁让它停的"是独立事实）。
		onPauseChanged: (paused: boolean, at: number) => {
			agentPause = { paused, at, by: "agent" };
			// W2：这也是"我们自己按住世界"的一种，必须记进同一本账。
			if (paused) markWorldHeld();
			else markWorldReleased();
			// **决策节奏必须与世界一起停**（2026-09-25 真实事故）：agent 调 `set_pause`
			// 后只发了 rcon，`scheduler` 仍在按"游戏日期推进"找触发 —— 而日期永远不再
			// 推进，于是循环空转、页面只看到"进程活着但没进展"，直到人发现。
			// 走与页面按钮**同一条**路径：scheduler.pause/resume + rcon（`reportControl`）。
			if (paused) scheduler.pause();
			else scheduler.resume(gameDaysSinceStart(deps));
			// 归因交给 supervisor（`--serve` 时它是 run 状态的**唯一写者**；
			// 这里若自己 publishRun，会被 supervisor 随后的 publish 覆盖回去，
			// 于是页面又退回"未知是谁停的"）。CLI 单跑没有 supervisor，走下面的直发。
			if (opts.control && typeof opts.control.onAgentPause === "function") {
				opts.control.onAgentPause(paused, at);
			} else {
				web?.publishRun({
					state: paused ? "paused" : "running",
					sessionId: session.id,
		// D3b/D4: the RESOLVED knobs (not the requested ones) so the manifest can
		// record what actually drove the run.
		thinkingLevel: scaffold.thinkingLevel,
		maxToolCallsPerDecision: scaffold.toolBudget,
					mode: "agent",
					pausedBy: paused ? "agent" : null,
					pausedAt: paused ? at : null,
				});
			}
		},
	};
	let streamFn: AgentOptionsStreamFn;
	let model: Model<string>;
	/**
	 * Provider registry for the harness backend (D6a). The bare-Agent path only
	 * needs `streamFn`; the harness streams through `models.streamSimple`.
	 */
	let models: Models | null = null;
	let brainKind: "real" | "faux" = "faux";
	/** Whether the model has a price table (custom endpoints: no). */
	let brainCostKnown = false;
	/** The resolved selection facts of the brain (null for the faux demo). */
	let brainFacts: {
		model: string;
		api: string;
		contextWindow: number;
		costUnknownReason?: "no_price_table" | "incomplete_price_table";
	} | null = null;
	let brainCostUnknownReason: "no_price_table" | "incomplete_price_table" | null = null;
	const mustServeDashboard = opts.webPort !== undefined;

	// The credential store keeps dashboard-saved keys across restarts (pi-ai's
	// default store is in-memory only).
	// P4: spend caps, already validated by loadConfig (so CLI overrides and the
	// settings file are included). Resolved before the provider so a bad value
	// fails before a game starts.
	const limits = cfg.llm.limits ?? resolveRunLimits({});
	if (limits.tokens !== null || limits.cost !== null) {
		console.log(
			`[agent] limits: tokens=${limits.tokens ?? "none"} cost=${limits.cost === null ? "none" : `$${limits.cost}`}`,
		);
	}
	// The SAME stores the gate uses (credential store + persisted model overlay).
	// Two copies of this wiring is how the gate and the runner drifted apart (A5).
	const stores = selectionStores(cfg.dataDir);
	if (isLlmConfigured(cfg.llm)) {
		// Catalog = pi-ai built-in provider; custom = arbitrary OpenAI-compatible
		// endpoint (docs/DASHBOARD-API.md §6.5).
		// The overlay (models the Providers page refreshed) is restored inside the
		// resolver, so a model newer than pi-ai's bundled snapshot is runnable.
		const built = await buildBrain(cfg.llm, {
			...(stores.credentials ? { credentials: stores.credentials } : {}),
			...(stores.modelsStore ? { modelsStore: stores.modelsStore } : {}),
			// The operator's price table (P3-4) ⇒ the spend is measurable and
			// a cost cap can actually stop the run.
			priceTable: stores.priceTable ?? null,
		});
		streamFn = built.streamFn as unknown as AgentOptionsStreamFn;
		model = built.model;
		models = built.models;
		brainCostKnown = built.costKnown;
		brainCostUnknownReason = built.facts.costUnknownReason ?? null;
		brainFacts = {
			model: built.facts.model,
			api: built.facts.api,
			contextWindow: built.facts.contextWindow,
		};
		// Refuse a cost cap this model cannot measure (it would never fire).
		assertCostCapEnforceable(limits, brainCostKnown);
		brainKind = "real";
		console.log(
			`[agent] brain: REAL ${built.source} provider ${describeBrainSelection(cfg)} key=${redactKey(cfg.llm.apiKey)}`,
		);
	} else if (!opts.offlineDemo) {
		// No silent fallback. Preflight normally catches this before we get here;
		// reaching it means the runner was invoked directly (library/tests), and
		// pretending to work would be worse than failing.
		throw new Error(
			"no LLM configured: refusing to run a simulated game. " +
				"Configure a provider (Providers page, or LLM_PROVIDER/LLM_MODEL), " +
				"or pass --offline-demo to run the scripted demo explicitly.",
		);
	} else {
		// Explicit offline demo: scripted plan, clearly labelled as such in the UI
		// (brain.kind = "faux") so it can never be mistaken for a real run.
		const faux = createFauxCore({});
		const plan = opts.planTowns ?? {};
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("build_bus_route", {
					...(plan.from !== undefined ? { from_town: plan.from } : {}),
					...(plan.to !== undefined ? { to_town: plan.to } : {}),
				}),
			]),
			fauxAssistantMessage("Route requested; awaiting in-game construction."),
		]);
		streamFn = faux.streamSimple as unknown as AgentOptionsStreamFn;
		model = faux.getModel() as unknown as Model<string>;
		// Same shape the faux tests use: the harness needs `streamSimple` and
		// `getModel` (the latter per checkpoint, even with compaction disabled).
		models = {
			streamSimple: faux.streamSimple,
			getModel: () => faux.getModel(),
		} as unknown as Models;
		console.log("[agent] brain: FAUX provider (--offline-demo — NOT a real LLM)");
	}
	// Audit trail (SPEC §7): decisions + action results -> JSONL under dataDir.
	const audit = new AuditLog(cfg.dataDir, "agent-audit.jsonl");
	audit.write({ type: "note", ts: Date.now(), message: "agent session start" });
	console.log(`[agent] audit: ${audit.path()}`);

	// Session record + telemetry (dashboard: sessions page, token accounting).
	const session = new SessionStore(cfg.dataDir);
	// Unblock the boot callbacks that were buffering while this did not exist.
	sessionRef = session;
	hub.replayBootEvents(session);
	session.create({
		id: newSessionId(cfg.seed),
		mode: "agent",
		status: "running",
		appVersion: APP_VERSION,
		startedAt: Date.now(),
		seed: cfg.seed,
		startYear: cfg.startYear,
		mapSize: [cfg.mapSizeX, cfg.mapSizeY],
		serverName: cfg.serverName,
		companyName: cfg.companyName,
		llm: {
			providerId: cfg.llm.providerId,
			model: cfg.llm.model,
			api: cfg.llm.api,
			kind: brainKind,
		},
	});
	const telemetry = new Telemetry({ sessionId: session.id });
	telemetry.setBrain({
		provider: cfg.llm.providerId || (brainKind === "faux" ? "faux" : ""),
		model: cfg.llm.model || (brainKind === "faux" ? "faux" : ""),
		kind: brainKind,
		costKnown: brainCostKnown,
		// P3-4: **which** gap the spend is in (the page must say so).
		costUnknownReason: brainCostUnknownReason,
	});
	// The action budget of this run (D137): the page shows "N of M actions",
	// so "the agent stopped" can be told apart from "the budget ran out".
	telemetry.setActionBudget(scaffold.decisionBudget);
	session.saveTelemetry(telemetry.snapshot());
	// Provenance: which OpenTTD build is producing this world. Same seed on a
	// different build is a different world, and nothing else records it.
	const gameVersion = await readGameVersion(cfg.openttdBinary);
	console.log(`[agent] game: OpenTTD ${gameVersion ?? "(version unknown)"}`);
	console.log(`[agent] session: ${session.id}`);

	// Keep the record provably alive, and make a hard failure end it properly.
	session.heartbeat();
	const heartbeatTimer = setInterval(() => session.heartbeat(), HEARTBEAT_MS);
	heartbeatTimer.unref();
	heartbeatTimerRef = heartbeatTimer;

	// Last-resort finalization: an uncaught error or a hard signal must not leave
	// the session claiming to be running.
	let finalized = false;
	const emergencyFinalize = (status: "error" | "aborted", reason?: string) => {
		if (finalized) return;
		finalized = true;
		try {
			session.finalize({ status, ...(reason ? { error: reason } : {}) });
		} catch {
			/* shutdown must not throw */
		}
	};
	const onCrash = (err: unknown) => {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`[agent] fatal: ${msg}`);
		emergencyFinalize("error", msg.slice(0, 300));
	};
	onCrashRef = onCrash;
	process.once("uncaughtException", onCrash);
	process.once("unhandledRejection", onCrash);
	process.once("SIGHUP", requestStop);

	// --- dashboard (same shape as watch mode; docs/DASHBOARD-API.md §3) ---
	// Supervised mode attaches to an existing server (one port, one fan-out).
	const attachedWeb = opts.web as WebServer | undefined;
	// The snapshot has to report what memory this game was given, but `loadMemory()`
	// runs further down (after the provider is built). Holding it here avoids a
	// temporal-dead-zone read when a client connects before the library is loaded.
	let runMemory: LoadedMemory = { lessons: [], strategies: [], lines: [] };
	// 最近一次由 **agent 自己** 发起的暂停/恢复（页面据此区分"agent 停的"与"人按的"）。
	/**
	 * Who held the world still, and since when.
	 *
	 * `by` matters: a run a **person** stopped is not a run that failed to
	 * learn, and the comparison must not average it in (SPEC §10.101). The
	 * agent's own `set_pause` reports through `onPauseChanged` first; the
	 * page's button reaches `control.pause()` — and in serve mode the
	 * agent's pause reaches it too, through the supervisor. So the page's
	 * path only claims the pause when the agent has not already claimed it.
	 */
	let agentPause: { paused: boolean; at: number; by: "dashboard" | "agent" } | null = null;
	/**
	 * The run's own score, for the Live page (S1).
	 *
	 * 同一个来源（`company.deliveredRun.total` 与本局已历游戏日）⇒ 页面上的数
	 * 与度量行里的数**不可能对不上**；没测到就是 null（页面显示「—」）。
	 */
	const liveScoreFacts = (): { delivered: number | null; deliveredPerGameDay: number | null } => {
		const company = _world.snapshot().companies.get(0) ?? [..._world.snapshot().companies.values()][0];
		const delivered = company?.deliveredRun?.total ?? null;
		const days = gameDaysSinceStart(deps);
		const perDay =
			delivered !== null && days !== null && days > 0 ? Math.round((delivered / days) * 10000) / 10000 : null;
		return { delivered, deliveredPerGameDay: perDay };
	};
	const wired = {
		version: APP_VERSION,
		getSnapshot: () => ({
			...(toWireSnapshot(_world, {
				// 线路事实：GS 读数（车辆/等待/利润）× 账本（两端城镇）。
				// 仪表盘此前**完全没有**线路信息——数据一直存在，只是没被发出去。
				routes: routeWireFacts(
					hub.getRouteStats(),
					routeLedger.all(),
					// 货运 F4（A5）：逐线路的**推导**交付量 ⇒ 页面能说
					// “这条线运了多少”（或“归不出来，为什么”）。
					new Map(
						hub.getFreightAttribution().routes.map((r) => [
							r.job,
							{ amount: r.amount, reason: r.reason },
						]),
					),
				),
				routesAvailable: true,
				// P1-3：FLEET 分解（在途/在库/差额具名）——服务端算，页面只渲染。
				// 恒等式 owned + unattributed === companyTotal（route-stats.ts）。
				fleet: fleetDecomposition(
					hub.getRouteStats(),
					_world.snapshot().companies.get(0)?.stats?.vehicles ?? null,
				),
				townsAvailable: true,
				industryAvailable: true,
				companyCargoAvailable: true,
				// 这一局的**成绩**：交付累计与每游戏日速率（服务端算，与度量行同源）。
				// null = 没测到（不是 0）。
				score: liveScoreFacts(),
			}) as Record<string, unknown>),
			telemetry: telemetry.snapshot(),
			sessionId: session.id,
			// 暂停归因：这个布尔说的是「**世界被谁按住了**」⇒ 页面与 agent 两条路
		// 都要算（以前只记 agent 侧 ⇒ 页面按停时它是 false）。归因的**来源**
		// （dashboard / agent）随这一局的 outcome 落盘（`pausedBy`）⇒ 比较时
		// 能区分「人停掉的局」与「模型自己选择停」。
			control: agentPause ? { pausedByAgent: agentPause.paused, agentPausedAt: agentPause.at } : null,
		// 执行器异常的**完整**文本（2026-09-25）。公司名上限 31 字符，所以生产端分块、
		// hub 拼回（`getExecutorError`）后才发到页面；null = 这一局没有报告过异常。
		// 页面此前只能显示 24 字符的截断串，"为什么卡住"当场不可诊断。
		executorError: hub.getExecutorError(),
			// Backlog for late subscribers / reloads (docs/DASHBOARD-UI.md §7).
			checkpoints: session.current().checkpoints,
			stages: stageViews.slice(-24),
			// What this game was TOLD, not just how many items were counted.
			// The ledger records `lessonsInjected: 1`; without the content that count
			// is unverifiable, and "we think it is wired" is the exact failure this
			// repo has already paid for once (AGENTS §5.1).
			memory: {
				lessonsInjected: runMemory.lessons.length,
				strategiesInjected: runMemory.strategies.length,
				lessons: runMemory.lessons.map((l) => ({
					text: l.text,
					// 实测读数取代了旧的 do/dont：面板要能显示"依据的数字"，
					// 否则用户无法判断这条经验可不可信（R2）。
					outcome: l.outcome,
					confidence: l.confidence,
					evidence: l.evidence,
				})),
				strategies: runMemory.strategies.map((c) => ({ action: c.action, params: c.params })),
			},
		}),
		telemetry: () => telemetry.snapshot(),
		// Static action surface for the dashboard (AB-1). Same shape across
		// supervised and unsupervised runs — see docs/DASHBOARD-API.md §3.6.
		capabilities: () => actionCatalog(),
		// The session hooks come from ONE construction (session-store.ts): the
		// runner's `attach()` **replaces** the server's hooks with these, so a
		// hook that only the server had would vanish from the page the moment a
		// run started (the causal timeline did exactly that).
		sessions: sessionHooks(cfg.dataDir),
		// Same evolution view as the supervised server, so an unsupervised run
		// serves the identical contract instead of a second implementation.
		// One construction for the evolution hooks (the attach() below replaces
		// the server's hooks — see MEMORY D82).
		evolution: evolutionHooks(cfg.dataDir),
	};
	if (attachedWeb) {
		attachedWeb.attach(wired);
		web = attachedWeb;
	} else if (mustServeDashboard) {
		const llmApi = createLlmApi({ dataDir: cfg.dataDir, cfg, envLlm: cfg.llm });
		web = new WebServer({
			host: "127.0.0.1",
			port: opts.webPort ?? 0,
			...wired,
			llm: llmApi.llm,
			catalog: llmApi.catalog,
		});
		await web.start();
		console.log(`[agent] dashboard: http://127.0.0.1:${web.actualPort}/`);
	}

	// Publish the session id and expose stop/pause/resume to the supervisor.
	if (web) web.publishRun({ state: "running", sessionId: session.id, mode: "agent" });
	/**
	 * 发送暂停/恢复并**记录投递结果**（不再是 fire-and-forget）。
	 *
	 * 为什么（2026-09-23）：旧实现是 `try { client?.rcon("pause") } catch {}`——
	 * 不 await 的异步失败永远进不了 catch（空 catch 是假的），且结果无人记录，
	 * 于是页面可以声称"已暂停"而世界仍在跑。投递与效果必须分开陈述。
	 */
	// 返回 delivered：supervisor 只在真投递成功时才置 paused/running
	// （2026-12-22：以前是 void，状态按假设置位，rcon 失败时页面说已暂停、
	// 世界却在跑；且失败只剩一行日志，无人拦得住）。
	const reportControl = (cmd: "pause" | "unpause"): Promise<boolean> =>
		sendControlCommand(client, cmd).then((r) => {
			const how = r.delivered ? (r.reply === "" ? "delivered (no console output — normal)" : `delivered: ${r.reply}`) : `NOT CONFIRMED: ${r.error}`;
			console.log(`[agent] rcon ${cmd} → ${how}`);
			return r.delivered;
		});

	// 按需全量：问 GS 要**完整**的产业/货种读数，并**缓存**（同一局反复展开
	// 不该反复扫全图）。缓存只在局内有效（世界会变）。
	const fullDataCache = new Map<string, unknown>();
	const fullData = async (kind: "industries" | "cargo"): Promise<unknown> => {
		const cached = fullDataCache.get(kind);
		if (cached !== undefined) return cached;
		const answer = await client?.gameScriptAwait?.(
			JSON.stringify({ cmd: kind === "industries" ? "list_industries" : "list_cargo" }),
			5000,
		);
		if (!answer || answer.ok !== true) return null;
		const data = (answer.data ?? null) as unknown;
		fullDataCache.set(kind, data);
		return data;
	};

	// 线路诊断（Issue #113）：问 GS 要事实，在**服务端**算出理由 ⇒ 页面与 agent
	// 工具看到的是同一份结论。
	const routeDiagnosis = async (job?: number): Promise<unknown> => {
		const cmd: Record<string, unknown> = { cmd: "route_diag" };
		if (typeof job === "number") cmd.job = job;
		const answer = await client?.gameScriptAwait?.(JSON.stringify(cmd), 5000);
		if (answer === undefined || answer === null) return { available: false, reason: "no game channel" };
		if (answer.ok !== true) {
			return { available: false, reason: String(answer.reason ?? "the game could not diagnose the routes") };
		}
		const data = (answer.data ?? {}) as Record<string, unknown>;
		const errors = Array.isArray(data.errors) ? (data.errors as string[]) : [];
		const rows = Array.isArray(data.routes) ? (data.routes as unknown[]) : [];
		const facts = rows
			.map((r) => r as RouteDiagRoute)
			.filter((r) => typeof r.job === "number")
			.filter((r) => typeof job !== "number" || r.job === job);
		return {
			available: true,
			diagnoses: diagnoseRoutes(facts),
			facts,
			errors,
		};
	};

	opts.control?.onReady?.({
		stop: requestStop,
		sessionId: session.id,
		fullData,
		routeDiagnosis,
		pause: () => {
			// W2：页面按钮与 supervisor.pause("agent") 都走这里（同一funnel），
			// 所以这一处就能覆盖 serve 模式下**所有**人为暂停的来源。
			//
			// **归因**（2026-12-11 全面审计）：这一处以前**不记录**是谁按的 ⇒
			// 页面按停并停在那里的局，`blockedByPause` 是 undefined ⇒ 它被当成
			// 「没学会」的局留在两臂的平均里（SPEC §10.101 要防的正是这个）。
			// agent 的 `set_pause` 先经 `onPauseChanged` 记下 "agent" ⇒ 这里
			// **只在还没有人认领过**时记成 "dashboard"（serve 模式下 agent 的
			// 暂停也会走到这里 ⇒ 否则会把 agent 的归因覆盖掉）。
			if (!agentPause?.paused) agentPause = { paused: true, at: Date.now(), by: "dashboard" };
			markWorldHeld();
			scheduler.pause();
			return reportControl("pause");
		},
		resume: () => {
			if (agentPause?.paused) agentPause = { paused: false, at: agentPause.at, by: agentPause.by };
			markWorldReleased();
			scheduler.resume(gameDaysSinceStart(deps));
			return reportControl("unpause");
		},
	});

	// Telemetry -> WS (throttled) + session archive. ≥250ms per contract §4.
	let lastBroadcast = 0;
	/**
	 * The telemetry **on disk** (session-store.ts) is written when the run
	 * starts and when it ends. A run that dies in between (a crash, a kill,
	 * a machine that sleeps) leaves the file with the numbers from minute
	 * zero ⇒ the post-hoc analysis has nothing to read (2026-12-01: the
	 * session's telemetry.json still said "0 decisions" after a 54-minute
	 * run with twelve decisions and eleven provider failures).
	 *
	 * ⇒ 每 10 秒落一次盘：足够便宜（一次 JSON 写），也足够让事后分析看得见。
	 */
	let lastTelemetrySave = 0;
	const TELEMETRY_SAVE_MS = 10_000;
	const saveTelemetryNow = () => {
		lastTelemetrySave = Date.now();
		session.saveTelemetry(telemetry.snapshot());
	};
	const broadcast = () => {
		const now = Date.now();
		if (now - lastBroadcast < 250) return;
		lastBroadcast = now;
		const snap = telemetry.snapshot();
		web?.publishTelemetry(snap);
		if (now - lastTelemetrySave >= TELEMETRY_SAVE_MS) saveTelemetryNow();
	};
	/**
	 * The **heartbeat** save: the telemetry on disk must also move while the
	 * agent is idle (a hung model call, a spent budget, a paused world) — those
	 * are exactly the moments a post-hoc analysis needs the numbers for, and
	 * the step-driven save never fires there.
	 */
	const telemetryTimer = setInterval(saveTelemetryNow, TELEMETRY_SAVE_MS);
	telemetryTimer.unref?.();
	telemetryTimerRef = telemetryTimer;
	telemetry.onStep = (step) => {
		const { ts: stepTs, ...rest } = step;
		session.appendAudit({ type: "step", ts: stepTs, ...rest });
		web?.publishStep(step);
		broadcast();
	};
	telemetry.onActivity = broadcast;

	/** Tool outcomes since the last decision, fed back to the model next time. */
	const pendingActions: { tool: string; ok: boolean; summary: string }[] = [];
	/** Stage snapshots this run produced (also archived per session). */
	const stageViews: (ReturnType<typeof buildStageView> & { index: number; image?: string })[] = [];

	/**
	 * Capture the game's real minimap for this stage, if the game can produce one.
	 *
	 * `screenshot minimap` works even on a headless dedicated server (the minimap
	 * is rendered from map data, not the 3D viewport) - see src/game/minimap.ts.
	 * Best effort: a failure only means this stage has no image.
	 */
	const captureStageImage = async (index: number): Promise<string | null> => {
		const target = session.minimapTarget(index);
		const ok = await captureMinimap(
			{
				send: (cmd) => client?.rcon(cmd),
				statMtime: () => {
					try {
						return statSync(path.join(cfg.dataDir, MINIMAP_REL_PATH)).mtimeMs;
					} catch {
						return null;
					}
				},
				move: (from, to) => renameSync(from, to),
				sleep,
				now: () => Date.now(),
			},
			{ target, source: path.join(cfg.dataDir, MINIMAP_REL_PATH) },
		);
		return ok ? path.basename(target) : null;
	};

	/** Build + push a stage snapshot (map diagram) for the dashboard timeline. */
	const publishStage = (phase?: string) => {
		const snap = deps.state.snapshot();
		const c0 = snap.companies.get(0);
		const view = buildStageView({
			gameDate: formatGameDate(snap.date),
			mapSize: [cfg.mapSizeX, cfg.mapSizeY],
			companies: [...snap.companies.values()].map((c) => ({
				id: c.info?.id ?? 0,
				name: c.info?.name ?? null,
				money: c.economy?.money,
				vehicles: c.stats?.vehicles,
				stations: c.stats?.stations,
			})),
			route: hub.getLastRoute(),
			...(phase ? { phase } : {}),
		});
		void c0;
		const index = session.nextStageIndex();
		// Pair the view with its archive index so the page can request the image.
		const stamped = { ...view, index };
		stageViews.push(stamped);
		session.saveStage(view);
		web?.publishStage(stamped);
		// The real image is captured asynchronously; the diagram is immediate.
		void captureStageImage(index).then((img) => {
			if (!img) return;
			const st = stageViews.find((x) => x.index === index);
			if (st) st.image = img;
			web?.publishStageImage({ index, file: img, gameDate: view.gameDate });
		});
	};

	// --- cross-game memory (SPEC §5.1 first + last steps of the game loop) ---
	// Load the library once, before the agent is assembled, so the opening context
	// already carries previous games' lessons. Injection is off unless the library
	// actually has confirmed content (see docs/EVOLUTION.md §3).
	const memory = loadMemory(cfg.dataDir, { inject: opts.injectMemory !== false });
	const memoryProvider = makeLessonProvider(memory);
	// M4a（SPEC §10.89）：把**这一局的记忆快照**接到 `recall` 工具上。
	//
	// 两条硬要求：
	//   ① 与开局注入的是**同一份快照**（计数一致，"我读到的"与"我被告知的"不能是两回事）；
	//   ② `--no-memory` 时必须**缺席**（工具据此具名拒绝）——否则控制臂会"有记忆但不注入"，
	//      两臂之差就不再干净（D4：每个注入通道都要被开关控制并在判据里披露）。
	if (opts.injectMemory !== false) {
		deps.recall = (q) => recallMemory(memory, q);
	}
	deps.onRecall = (r) =>
		session.appendAudit({ type: "recall", ts: Date.now(), query: r.query, hits: r.hits, ids: r.ids });
	// Gated by the same switch as lessons: `--no-memory` must mean NO memory
	// of either kind, or the control arm is not a control (m3f).
	// Inject world-independent structured route features rather than raw map IDs (#123 / #107).
	const routeFeaturesProvider = routeFeatureProviderFor(cfg.dataDir, opts.injectMemory !== false);
	const injected = memoryCounts(memory);
	// Publish it for the dashboard (per-game truth: what THIS game was told).
	runMemory = memory;
	// C-1: the route-feature snapshot counts toward the injected-memory total so
	// the A/B arm split (compareArms) classifies facts-only runs as treatment.
	injected.routeFactsInjected = routeFeaturesProvider().length;
	session.setMemoryInjected(injected);
	if (injected.lessonsInjected || injected.strategiesInjected || injected.routeFactsInjected) {
		console.log(
			`[evolution] loaded memory: ${injected.lessonsInjected} lesson(s), ` +
				`${injected.strategiesInjected} strategy card(s), ` +
				`${injected.routeFactsInjected} route fact(s)`,
		);
	}

	/**
	 * One tool-free model call, used only by end-of-game reflection.
	 *
	 * Deliberately not routed through the agent: reflection must not be able to
	 * act on the game, and it must not pollute the agent's own turn/telemetry
	 * accounting with a call that is not a decision.
	 */

	// D3a/S4: which of the agent's own actions ordered which job. It must
	// outlive a decision window (construction spans many decisions), so it
	// lives at run level, not in the per-window tracker.
	const jobActions: Record<number, string> = {};

	/**
	 * One handler for tool results, shared by both brain paths (D6a). Two copies
	 * would let the audit trail diverge between them — and the audit trail is
	 * what the run is judged on.
	 */
	const handleActionResult = (tool: string, r: ActionResult): void => {
		console.log(`[agent] tool ${tool}: ok=${r.ok} ${r.summary}`);
		// Failures are recorded too: the model must be able to see its own
		// mistakes on the next decision (docs/AGENT-LOOP-AND-CONTROL §2.4).
		// D3a/S4: carry the ordered job id with the action, so the executor
		// phases that follow can be joined back to the action that caused
		// them (credit assignment needs that link).
		const job = typeof (r.data as { job?: unknown } | undefined)?.job === "number"
			? Number((r.data as { job: number }).job)
			: undefined;
		if (job !== undefined) jobActions[job] = tool;
		pendingActions.push({ tool, ok: r.ok, summary: r.summary, ...(job !== undefined ? { job } : {}) });
		audit.write({ type: "action_result", ts: Date.now(), tool, ok: r.ok, summary: r.summary, data: r.data });
		session.appendAudit({ type: "action_result", ts: Date.now(), tool, ok: r.ok, summary: r.summary, data: r.data });
	};

	// Context hygiene + cross-game lesson injection (SPEC §4.1).
	// Built ONCE so both brain paths inject the identical set: a second copy of
	// these options would be a silent scaffold difference (D6a).
	//
	// `lessonsProvider` existed as an unfed hook since v0.2.1: every game ran in
	// complete isolation because nothing ever supplied it. Loading the memory once
	// here (rather than per LLM call) keeps the injected set stable for the whole
	// run, and `setMemoryInjected` records what was ACTUALLY injected - that count
	// is the independent variable of the M3 "with/without lessons" experiment.
	// Precompute opening score history ONCE at episode start (no per-turn synchronous
	// readMetrics() disk I/O and immutable KV prefix across decisions, #125).
	const openingScoreHistory: string | null = (() => {
		if (opts.injectMemory === false) return null;
		const history = pastRunScores(readMetrics(cfg.dataDir), {
			scenario: opts.scenario === "prebuilt" ? "prebuilt" : "freeform",
			horizonDays: opts.gameDays ?? null,
			sinceMs: runStartedAtMs,
			limit: 10,
		});
		const text = renderScoreHistory(history);
		if (text) console.log(`[agent] score history injected (${history.runs.length} comparable run(s))`);
		return text;
	})();

	const transformContext = pruningTransformContext({
		keepRecent: 40,
		// The context budget (S6 knob): 0 = the legacy "last 40 messages" window,
		// which does **not** bound the cost (one observe payload is thousands of
		// tokens ⇒ 87-108k per request ⇒ 650-830k per run).
		maxContextTokens: scaffold.contextBudgetTokens,
		// C-1: route features from PREVIOUS games join the injected context
		// (snapshot taken once at boot - same stable-set semantics as memory,
		// which is the M3 experiment's independent variable).
		// 存在性事实（ADR §10.74 决策 4）：注入的是"选中的那几条"，而库里可能还有更多。
		// 不说出来，模型就不知道自己还能查——`recall` 会永远不被调用，
		// 而"记忆有没有被用"这个问题就永远没有答案（SPEC §10.89）。
		lessonsProvider: () => {
			const totalLessons = (memory.allLessons ?? memory.lessons).length;
			return [
				...memoryProvider(),
				...routeFeaturesProvider(),
				...(totalLessons > injected.lessonsInjected
					? [
							`${totalLessons - injected.lessonsInjected} more recorded observation(s) from ` +
								"earlier games are not shown here and can be listed or searched with recall().",
						]
					: []),
			];
		},
		// S5: frozen at episode start (immutable prefix, zero per-turn disk I/O, #125).
		scoreHistoryProvider: () => openingScoreHistory,
	});

	// --- brain backend (D6a) ---
	// Two interchangeable backends, same scaffold:
	//   - "harness": AgentHarness + a durable, replayable session transcript (default since #125)
	//   - "agent": bare pi-agent-core Agent (opt-out via AGENT_HARNESS=0)
	// The flag exists so rollback/differential debugging is reversible by config.
	//
	// `opts.backend` is the per-run choice (the dashboard's knob); without it
	// `harnessEnabled(process.env)` picks harness by default unless opted out.
	const backend = opts.backend ?? (harnessEnabled(process.env) ? "harness" : "agent");
	let tools: AgentTool[];
	let decisionAgent: DecisionAgent;
	let getBudgetBlocks: () => number;
	/** Harness only (D6b): real payload fingerprint + request count. */
	// Typed from the harness runtime itself: a hand-written copy here would be the
	// "second projection" trap (D74) one layer up - add a digest field there and
	// this annotation would silently drop it.
	let getPayloadDigest: PayloadDigest | null = null;

	tools = createTools(deps);

	if (backend === "harness") {
		const hr = await createHarnessRuntime({
			dataDir: cfg.dataDir,
			sessionId: session.id,
			models: models as Models,
			model,
			systemPrompt: SYSTEM_PROMPT,
			tools,
			maxToolCallsPerDecision: scaffold.toolBudget,
			thinkingLevel: scaffold.thinkingLevel,
			transformContext,
			onActionResult: handleActionResult,
			onEvent: (event: unknown) => {
				telemetry.ingestAgentEvent(event as never);
				const note = harnessIssueToAuditNote(event as { type: string; [k: string]: unknown });
				if (note) {
					const ts = Date.now();
					audit.write({ type: "note", ts, message: note.message, data: note.data });
					session.appendAudit({ type: "note", ts, message: note.message, data: note.data });
					if (note.retry) {
						telemetry.noteProviderFailure(
							note.retry.attempt,
							note.retry.maxAttempts,
							note.retry.delayMs,
							note.retry.errorMessage,
						);
					}
				}
			},
		});
		decisionAgent = laneDecisionAgent(hr.lane, hr.context);
		getBudgetBlocks = hr.getBudgetBlocks;
		getPayloadDigest = hr.getPayloadDigest;
		closeBrainRef = hr.close;
		console.log(`[agent] brain backend: harness (lane=${HARNESS_LANE_NAME} session=${session.id})`);
	} else {
		const runtime = createAgent({
			deps,
			streamFn,
			model,
			// Provider prompt cache key (ADR §10.74): stable for the whole run, so a
			// cache-aware provider can reuse the system prompt + tool schemas that are
			// re-sent on every one of the run's decisions.
			sessionId: session.id,
			transformContext,
			onActionResult: handleActionResult,
			maxToolCallsPerDecision: scaffold.toolBudget,
			thinkingLevel: scaffold.thinkingLevel,
		});
		tools = runtime.tools;
		decisionAgent = agentDecisionAgent(runtime.agent);
		getBudgetBlocks = runtime.getBudgetBlocks;
		console.log(`[agent] brain backend: agent (session=${session.id})`);

		// Feed every agent event into telemetry (token usage, thinking, tool steps).
		runtime.agent.subscribe((event) => {
			telemetry.ingestAgentEvent(event);
		});
	}
	// D3b/S9: the scaffold fingerprint - the prompt and the tool set that are
	// actually sent to the model. Two runs with the same fingerprint saw the
	// same scaffold; without it a benchmark cannot claim that.
	const fingerprint = scaffoldHash(SYSTEM_PROMPT, tools as unknown as FingerprintableTool[]);
	console.log(`[agent] scaffold: thinking=${scaffold.thinkingLevel} toolBudget=${scaffold.toolBudget} hash=${fingerprint}`);

	// Polling must start BEFORE the decision loop: it is what discovers the
	// executor's phase transitions and fresh economy numbers, which is exactly
	// what the scheduler reacts to. Leaving it after the loop meant the loop
	// never saw a phase change and therefore never asked again.
	console.log("[agent] polling state (economy/phase)…");
	const obs = setInterval(() => {
		if (stopRequested) return;
		try {
			client?.poll(AdminUpdateType.CompanyInfo, ALL_COMPANIES);
			client?.poll(AdminUpdateType.CompanyStats, 0);
			client?.poll(AdminUpdateType.CompanyEconomy, 0);
		} catch {
			/* closed */
		}
	}, 700);
	obsTimer = obs;

	// 公司级**运营利润**（Phase D）：**按需**问 GS 要车队读数（周期载荷不变，
	// SPEC §10.126）⇒ 累计在 TS 侧（跨年、卖车都要连续 ⇒ `operating-profit.ts`）。
	// 采样节奏：每 ~20 秒墙钟一次（≈几个游戏日）—— 目的有两个：① 跨年时把
	// 上一年的尾巴**采到**（不然累计值是下界）；② 车被卖掉时把它最后读到的
	// 利润**冻住**（卖车不得清零）。第一条读数是**基线**（本局开始时车已经
	// 赚了多少不算本局的）。
	const operatingProfitLedger = createOperatingProfitLedger();
	let fleetSampling = false;
	const sampleFleet = async (): Promise<void> => {
		if (fleetSampling) return;
		fleetSampling = true;
		try {
			const answer = await client?.gameScriptAwait?.(JSON.stringify({ cmd: "company_fleet", company: 0 }), 5000);
			if (!answer || answer.ok !== true) return;
			const data = (answer.data ?? {}) as { date?: unknown; vehicles?: unknown };
			if (typeof data.date !== "number" || !Array.isArray(data.vehicles)) return;
			const vehicles = data.vehicles.filter(
				(v): v is { id: number; profit: number } =>
					typeof v?.id === "number" && typeof v?.profit === "number",
			);
			operatingProfitLedger.observe({ rawDate: data.date, vehicles });
		} catch {
			/* 通道坏了：没采到就不是 0（缺失不折零） */
		} finally {
			fleetSampling = false;
		}
	};
	await sampleFleet();
	const fleetTimer = setInterval(() => {
		if (stopRequested) return;
		void sampleFleet();
	}, 20_000);
	fleetTimerRef = fleetTimer;

	// --- decision loop (continuous, not once) ---
	// v0.5.0 and earlier ran exactly one decision (`maxTurns ?? 1`), so the model
	// built a line and was never consulted again — income decayed with nobody
	// asked to fix it. The scheduler now keeps asking on phase changes, periodic
	// intervals and notable events until the run ends.
	// See docs/AGENT-LOOP-AND-COMTROL.md §2.1; implementation: decision-loop.ts
	// (REFACTOR Phase B-4b — the while body moved there 1:1).
	// The episode clock starts when the decision loop does, so "same episode" means
	// "same simulated opportunity" (SPEC §10.68).
	// ONE clock for the episode, the decision loop and the metric (D19: a contract
	// that is not wired into the execution path is not a contract). The GS raw date
	// (~3 game days) beats the admin Date subscription (monthly, 30 game days).
	const gameDayNow = (): number => hub.getGameDay() ?? gameDaysSinceStart(deps);

	// S1/G4: with the prebuilt scenario the measurement window opens only once the
	// route can carry cargo, so every run measures the SAME kind of opportunity
	// (management) instead of "how much of the window construction left over".
	const scenario: "freeform" | "prebuilt" = opts.scenario === "prebuilt" ? "prebuilt" : "freeform";
	let prebuiltReason: string | null = null;
	let deliveredAtReady: number | null = null;
	/** S1: the game day the measurement window opened (prebuilt only). */
	let prebuiltWindowDay: number | null = null;
	if (scenario === "prebuilt") {
		const r = await runPrebuiltScenario(
			{
				sendOrder: (towns) => {
					try {
						client.gameScript(
							stringifyJson({
								cmd: "build_bus_route",
								company: 0,
								job: PREBUILT_JOB,
								// 明确指定**最近**的城镇对：铺路时间随距离增长 ⇒ 近的对
								// 才能在等待预算内建成（E2 seed 22 的真因）。
								...(towns ? { townA: towns.a, townB: towns.b } : {}),
							}),
						);
						return true;
					} catch {
						return false;
					}
				},
				snapshot: () => {
					const c = deps.state.snapshot().companies.get(0);
					return { stations: c?.stats?.stations ?? 0, vehicles: c?.stats?.vehicles ?? 0 };
				},
				towns: () => deps.state.snapshot().towns,
				sleep: (ms) => sleep(ms),
				now: () => Date.now(),
				log: (l) => console.log(l),
			},
			// 等待上限**不得越过本局的墙钟预算**（坏蓝图会烧满 20 分钟，2026-11-16）。
			{ timeoutMs: prebuiltTimeoutMs(opts.seconds, opts.prebuiltTimeoutMs) },
		);
		prebuiltReason = r.reason;
		if (r.ready) {
			const c = deps.state.snapshot().companies.get(0);
			deliveredAtReady = c?.deliveredRun?.total ?? null;
			// The day the window opened: the model is told when the scored part of
			// the run began, so a pre-window zero is not read as "delivering
			// nothing" (S1).
			prebuiltWindowDay = gameDayNow();
		} else {
			// Honest refusal: the scenario is NOT set up, so this run cannot measure
			// management decisions. It keeps running (useful to debug) but the metric
			// marks it and the verdict excludes it.
			console.error(`[agent] prebuilt scenario NOT ready (${r.reason}) - run marked invalid`);
		}
	}

	const episode = createEpisode({
		horizonDays: opts.gameDays ?? null,
		capMs: opts.seconds && opts.seconds > 0 ? opts.seconds * 1000 : null,
		startedAtMs: Date.now(),
		startGameDay: gameDayNow(),
	});

	const loop = createDecisionLoop({
		deps,
		agent: decisionAgent,
		scheduler,
		hub,
		telemetry,
		audit,
		session,
		getWeb: () => web,
		pendingActions,
		opts: {
			decisionTickMs: opts.decisionTickMs,
			maxDecisions: opts.maxDecisions,
			seconds: opts.seconds,
			episode: episode ?? undefined,
			limits,
			costKnown: brainCostKnown,
			// The provider-failure backoff (D148): a knob, because the right length
			// depends on the provider's quota, not on our code.
			failureBackoffMs: (n: number) =>
				Math.min(scaffold.failureBackoffMs * 2 ** Math.max(0, n - 1), 300_000),
		},
		isStopRequested: () => stopRequested,
		requestStop: () => {
			stopRequested = true;
		},
		// Verified freeze: acquire before the model thinks, release in a finally
		// (plus the controller's own watchdog). Uses rconAwait so a pause that was
		// never acknowledged is reported instead of assumed.
		freeze: freezeCtl,
		// S1: the measurement window. In freeform the whole run is the window
		// (scoredFromGameDay = null); in the prebuilt scenario the window opens
		// when the route can actually carry cargo, and until then the run's
		// deliveries are setup, not performance.
		// D3a/S4: which command ordered which job (from the GS acks).
		routeActions: () =>
			routeLedger.all().flatMap((l) => (l.order.command ? [{ job: l.order.job, command: l.order.command }] : [])),
		measurementWindow: () => ({
			scoredFromGameDay: scenario === "prebuilt" ? prebuiltWindowDay : null,
			windowOpened: scenario === "prebuilt" ? prebuiltWindowDay !== null : true,
			deliveredAtReady: scenario === "prebuilt" ? deliveredAtReady : null,
		}),
		operatingProfit: () => operatingProfitLedger.reading().operatingProfit,
		// N2-2b: the economics the GS reports are keyed by job; the ledger knows
		// which towns/industries that job was ordered for, and freightAttribution
		// adds derived per-route deliveries (#124).
		executorFact: () => {
			const p = hub.getExecutorProgress();
			// Absence stays absent: before the first `rd` phase there is nothing to
			// report, and inventing zeros would read as "the road is finished".
			if (p.job === null || p.job < 0) return undefined;
			return {
				job: p.job,
				remainingTiles: p.remainingTiles,
				tilesPerDay: p.tilesPerDay,
				etaDays: p.etaDays,
				stalledDays: p.stalledDays,
				jobsSeen: p.jobsSeen,
			};
		},
		routesForContext: () => {
			const deliveredByJob = new Map<number, { amount: number | null; reason: string | null }>();
			for (const r of hub.getFreightAttribution().routes) {
				deliveredByJob.set(r.job, { amount: r.amount, reason: r.reason });
			}
			return joinRoutesWithLedger(hub.getRouteStats(), routeLedger.all(), deliveredByJob);
		},
		publishStage,
		runDecision: (agent, deps, o) => runDecision(agent, deps, o),
		now: () => Date.now(),
		gameDay: gameDayNow,
	});
	onPhaseChange = (phase: string) => loop.handlePhase(phase);
	onNotableEvent = (summary: string) => loop.handleNotable(summary);
	scheduler.request("start");

	try {
		await loop.run();
	} finally {
		if (closeBrainRef) {
			try {
				await closeBrainRef();
			} catch {
				/* best-effort */
			}
			closeBrainRef = null;
		}
		detachListenersAndTimers();
	}

	// D6b: the payload fingerprint is only meaningful after at least one request
	// left, so it is reported at the end (and recorded in the manifest).
	if (getPayloadDigest) {
		const d = getPayloadDigest();
		// Two fingerprints on purpose: `hash` proves "this exact request", `shape`
		// proves "the same question apart from the world's numbers" - the only one
		// that can match across seeds.
		console.log(
			`[agent] payload: hash=${d.payloadHash ?? "(none)"} shape=${d.payloadShapeHash ?? "(none)"} ` +
				`requests=${d.payloadCount}`,
		);
	}

	finalized = true;
	// Proof that the freeze (if requested) really happened: an A/B comparing frozen
	// decisions is meaningless unless the runs can show how often the pause was
	// acknowledged. Printed on the normal path, which is where it matters.
	if (freezeCtl) {
		const f = freezeCtl.stats();
		console.log(
			`[agent] freeze: ${f.acquisitions} confirmed pause(s), ${f.acquireUnconfirmed} unconfirmed, ` +
				`${f.unpauseFailures} unpause failure(s), ${f.watchdogTrips} watchdog trip(s), ` +
				`max hold ${f.maxHoldMs}ms`,
		);
	}

	const exitCode = await runFinalizeAndReflect({
		cfg, world: _world, session, telemetry,
		executorPhase: hub.getPhase(), reachedDone: hub.getReachedDone(), scheduler, pendingActions, routeLedger,
		getRouteStats: () => hub.getRouteStats(),
		// 货运 F4（A5）：逐线路的**推导**交付量 ⇒ 写进事实（History 能说
		// “这条决策运了多少货”）。
		getFreightAttribution: () => hub.getFreightAttribution(),
		// 公司级运营利润（Phase D）：最后再采一次（把收尾那一段也算进去）。
		getOperatingProfit: async () => {
			await sampleFleet();
			return operatingProfitLedger.reading();
		},
		gsErrors: hub.getGsErrors(),
		toolBudgetBlocks: getBudgetBlocks(),
		// 局是在**暂停中**结束的吗（agent 自己按的）？这是 outcome 的独立事实，
		// 让统计能把这局从"完成/中止"里剔除（SPEC §10.101）。
		agentPause,
		// W2：世界时钟有多久没动 + harness 是不是正按着它。两个事实一起才能
		// 区分"世界被冻"与"我们让它停"（SPEC §10.102）。
		worldFrozen: {
			frozenForMs: hub.getWorldClock().frozenForMs,
			harnessHeld: worldHeldSince !== null,
		},
		scenario,
		scenarioReason: prebuiltReason,
		gameVersion,
		manifest: {
			backend,
			thinkingLevel: scaffold.thinkingLevel,
			toolBudget: scaffold.toolBudget,
			// The action budget decides how many chances the model had ⇒ two runs
			// with different budgets are not comparable (D137).
			decisionBudget: scaffold.decisionBudget,
			failureBackoffMs: scaffold.failureBackoffMs,
			// The decision cadence (D152): with it, two runs decide on the same
			// game dates ⇒ the reading windows are comparable.
			cadenceDays: scaffold.cadenceDays,
			// The context budget changes **what the model sees** ⇒ it is a scaffold
			// difference and must be in the manifest (comparability, SPEC §10.120).
			contextBudgetTokens: scaffold.contextBudgetTokens,
			scaffoldHash: fingerprint,
			// The observation surface's **shape** — cross-seed stable, and it
			// changes exactly when the projection changes (SPEC §10.121).
			observationShapeHash: observationShapeHash(),
			// What the GS says it exposes (towns=all;industries=top12): a run that
			// saw a different slice of the world answered a different question.
			observationPolicy: deps.state.snapshot().observationPolicy ?? null,
			// The model the run ASKED for, and the facts of that model (its api
			// and context window) — resolved by the same resolver the next-run
			// preview uses, so the two agree field by field. `servedModel` (what
			// the provider answered with) is added by reflect-run from telemetry.
			model: brainFacts?.model ?? null,
			api: brainFacts?.api ?? null,
			contextWindow: brainFacts?.contextWindow ?? null,
			costKnown: brainFacts ? brainCostKnown : null,
			// P3-4: **which** gap the spend was in, so the history can say it.
			costUnknownReason: brainFacts ? brainCostUnknownReason : null,
			// P4: the cap that may have ended this run belongs to its identity.
			tokenLimit: limits.tokens,
			costLimit: limits.cost,
			// D6b: only the harness can report the payload it actually sent. Absent
			// on the bare path - a number derived from our own source would be a
			// claim, and a null here is the honest "not measured".
			...(getPayloadDigest ? getPayloadDigest() : {}),
		},
		deliveredAtReady,
		episode: {
			...episode.check({ gameDay: gameDayNow(), nowMs: Date.now() }),
			horizonDays: episode.plan.horizonDays,
		},
		// The arm is ASSIGNED here (--no-memory = control), never inferred later
		// from how much memory happened to be injected (N2-5 defect).
		arm: opts.injectMemory === false ? "control" : "treatment",
		freezeStats: (() => {
			if (!freezeCtl) return null;
			const f = freezeCtl.stats();
			return {
				confirmed: f.acquisitions,
				unconfirmed: f.acquireUnconfirmed,
				failures: f.unpauseFailures,
				watchdogTrips: f.watchdogTrips,
				maxHoldMs: f.maxHoldMs,
			};
		})(),
		// R2b: 反思也用 pi-agent-core 的 Agent（工具契约 + 拒绝回到模型），
		// 因此它需要 provider 与模型，而不是一个"文本补全"回调。
		reflectLlm: { streamFn, model },
	});

	await teardown();
	return exitCode;

	async function teardown() {
		// Idempotence is its own flag, NOT `stopRequested`: that one is also set by
		// Ctrl-C, and reusing it made teardown skip the whole cleanup (including
		// the game process) exactly when the user asked to stop — the leak that
		// left the ports held for the next run.
		if (tornDown) return;
		tornDown = true;
		stopRequested = true;
		detachListenersAndTimers();
		try {
			client?.rcon("pause");
		} catch {
			/* best-effort */
		}
		// Save the finished game so a human can load it in the OpenTTD client and
		// watch what the agent did (owner request, 2026-09-16). This runs AFTER
		// runFinalizeAndReflect wrote the metrics, so it cannot change the numbers;
		// the wait gives the server a tick to actually write the file before stop.
		try {
			client?.rcon(`save ${savegameName(session.id)}`);
			await sleep(2500);
		} catch {
			/* best-effort: a missing save must not break teardown */
		}
		if (closeBrainRef) {
			try {
				await closeBrainRef();
			} catch {
				/* best-effort */
			}
			closeBrainRef = null;
		}
		await sleep(300);
		client?.close();
		// Only tear down a server we created; a supervised one outlives this run.
	if (web && !opts.web) await web.stop();
		await mgr.stop();
	}
}
