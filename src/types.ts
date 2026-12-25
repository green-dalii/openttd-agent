/**
 * Shared event/type definitions — single source of truth.
 *
 * 职责: 定义跨模块共享的规范化类型（协议事件、游戏事件、蓝图）。
 * 禁止: 不在此模块外重复声明同名类型; 不混入 IO/副作用。
 */

/** Monotonic event sequence number. */
export type EventSeq = number;

/** Normalized game date. */
export interface GameDate {
	/** Raw OpenTTD date (days since 0-01-01). */
	raw: number;
	year: number;
	month: number; // 1..12
	day: number; // 1..31
}

export interface CompanySnapshot {
	id: number;
	name: string;
	manager: string;
	/** Colour ID byte. */
	colour: number;
	passwordProtected: boolean;
	/** Inaugurated game year. */
	inauguratedYear: number;
	isAi: boolean;
	shareholders?: number[];
}

export interface CompanyEconomy {
	id: number;
	money: bigint;
	loan: bigint;
	income: bigint;
	deliveredCargo?: number;
	/** Exact finalized delivery total of the previous quarter (`old_economy[0].delivered_cargo`). */
	deliveredLastQuarter?: number;
	companyValue?: bigint;
	performanceLastYear?: number;
	performancePrevYear?: number;
}

export interface VehicleBreakdown {
	train: number;
	lorry: number;
	bus: number;
	plane: number;
	ship: number;
}

export interface CompanyStats {
	id: number;
	vehicles: number;
	stations: number;
	breakdown: VehicleBreakdown;
}

/** Kind of normalized event emitted by the observer. */
export type GameEventKind =
	| "connected"
	| "disconnected"
	| "date"
	| "company_info"
	| "company_new"
	| "company_update"
	| "company_economy"
	| "company_stats"
	| "company_remove"
	| "console"
	| "rcon"
	| "chat"
	| "gamescript"
	| "newgame"
	| "shutdown";

/** A normalized, structured event from the OpenTTD world. */
export interface GameEvent {
	seq: EventSeq;
	kind: GameEventKind;
	ts: number; // epoch ms
	payload: unknown;
}

/**
 * A high-level action the LLM/runner wants the game to perform.
 * This is the cross-boundary action envelope (v0.1: blueprint family only).
 */
export type HighLevelAction =
	| { type: "blueprint"; blueprint: Blueprint }
	| { type: "rcon"; command: string }
	| { type: "pause" }
	| { type: "unpause" };

/** A build blueprint handed to the Bridge GS (mirrors arena grammar). */
export interface Blueprint {
	/** Job id in 0..999, unique per in-world blueprint. */
	job: number;
	/** [tile, roadFrontTile] pairs for stations A and B. */
	stations: [[number, number], [number, number]];
	/** Ordered road tile sequence between the fronts. */
	path: number[];
	/** [tile, front] for the depot. */
	depot: [number, number];
	/** Engine id; -1 = executor picks. */
	engine: number;
}

/** JSON envelope sent over the Admin GameScript channel. */
export interface GsAdminCommand {
	cmd: string;
	[key: string]: unknown;
}

export interface GsBlueprintCommand extends GsAdminCommand {
	cmd: "blueprint";
	job: number;
	stations: [[number, number], [number, number]];
	path: number[];
	depot: [number, number];
	engine: number;
}

/* ==========================================================================
 * 运行契约（跨层共享的类型）
 *
 * 职责: 这些形状被**在线决策**（`src/agent/`）与**离线统计**
 *   （`src/evolution/`）两边读 ⇒ 它们的**定义**属于**中立层**，
 *   不属于任何一边（2026-12-11 全面审计：类型层有 3 个环，且
 *   `evolution` 反向依赖 `agent`）。
 *
 * 为什么在这里（AGENTS §2 铁律 5）：「共享事件/消息类型定义在
 *   `src/types.ts`」—— 这四个就是共享的那一批 ⇒ 搬过来之后：
 *   ① 类型层**无环**（守卫 `test/unit/type-layer-acyclic.test.ts`）；
 *   ② `evolution`（离线统计）**不再依赖** `agent`（在线决策）⇒ 分层成立。
 *
 * 禁止: 在这里加**行为**（函数/常量）⇒ 这一层只有形状。
 * ========================================================================== */

export interface RunManifest {
	/** Model the provider actually served (may differ from the requested one). */
	servedModel: string | null;
	/**
	 * The model this run **asked for** (the resolved selection).
	 *
	 * Why both: a gateway may answer with a different model than the one
	 * requested, so "what we asked" and "what served us" are two facts
	 * (D3b). The requested one is what the next-run preview can promise; the
	 * served one only telemetry knows.
	 */
	model: string | null;
	/**
	 * The API the model is served over (`anthropic-messages`,
	 * `openai-completions`, …).
	 *
	 * It is part of the run's identity: the same model over a different API is
	 * a different request, so a comparison across APIs is not like-for-like.
	 */
	api: string | null;
	/** The model's context window (null = not measured). */
	contextWindow: number | null;
	/**
	 * The token budget for the conversation the model saw (null = not measured).
	 *
	 * It changes **what the model sees** ⇒ it is part of the run's identity
	 * (like the api and the tool budget): two runs with different budgets are
	 * not like-for-like.
	 */
	contextBudgetTokens: number | null;
	/**
	 * Whether the model's cost is measurable (it has a price table).
	 *
	 * `false` = no price table ⇒ the cost axis of this run is "not measured",
	 * not zero. Same name as the metric row and the brain (D77).
	 */
	costKnown: boolean | null;
	/**
	 * **Why** the cost is not measurable, when it is not (P3-4).
	 *
	 * A closed set of ids: `no_price_table` (there is no price for this model)
	 * or `incomplete_price_table` (the operator wrote a price, but it does not
	 * cover both kinds every provider charges). Recorded so the run history can
	 * say **which** gap it was — months later — instead of "unknown".
	 */
	costUnknownReason?: "no_price_table" | "incomplete_price_table" | null;
	/**
	 * Which runtime drove the loop. Two manifests that look identical otherwise
	 * still differ in persistence and failure paths, so this must be recorded.
	 */
	backend: "agent" | "harness" | null;
	/** Thinking level actually applied ("off" when deliberation is off). */
	thinkingLevel: string | null;
	/** Per-decision tool-call budget actually applied. */
	toolBudget: number | null;
	/**
	 * The **action budget**: how many times the framework could ask the model
	 * (null = not recorded / legacy rows).
	 *
	 * 为什么进 manifest（D137）：它决定「这一局模型有多少次机会」⇒ 两臂预算
	 * 不同 ⇒ 读数不可比 ⇒ 必须像工具预算一样记下来。
	 */
	decisionBudget: number | null;
	/**
	 * The provider-failure backoff (ms) this run used (null = not recorded).
	 *
	 * 为什么进 manifest（D148）：退避长度决定「provider 坏了这一局会重试多久」
	 * ⇒ 两臂退避不同 ⇒ 遇到限流时**动作量不同** ⇒ 读数不可比。
	 */
	failureBackoffMs: number | null;
	/**
	 * The decision cadence in game days (null = not recorded / legacy rows).
	 *
	 * 为什么进 manifest（D152）：节拍决定「两次决策之间世界走过多少天」
	 * ⇒ 两臂节拍不同 ⇒ 窗口不同 ⇒ 读数不可比。
	 */
	cadenceDays: number | null;
	/** Fingerprint of (system prompt + tool set) computed from source. */
	scaffoldHash: string | null;
	/** Fingerprint of the FIRST provider payload actually serialized (harness only). */
	payloadHash: string | null;
	/**
	 * Shape of that FIRST payload with every number normalized away (harness only).
	 * The raw hash cannot match across seeds - the world's numbers are random - so
	 * this is the only field that can answer "did two runs ask the same question".
	 */
	payloadShapeHash: string | null;
	/** Provider requests attempted (a retried request counts once per attempt). */
	payloadCount: number | null;
	/**
	 * The **shape** of the observation surface (the world facts the model sees).
	 *
	 * Why a third fingerprint: `scaffoldHash` covers the prompt and the tools but
	 * **not** the world the model looks at; `payloadShapeHash` covers the real
	 * request but **includes the world** ⇒ it differs on every seed ⇒ it cannot
	 * answer "did these two runs ask the same question" across runs (it would
	 * cry wolf). This one is the **structure** of the projection: stable across
	 * seeds, changed exactly when the projection changes (SPEC §10.121).
	 */
	observationShapeHash: string | null;
	/**
	 * The **observation policy** the GS reported (e.g. `towns=all;industries=top12`).
	 *
	 * Why it is a fact and not a detail: seeing all 26 towns and seeing the ten
	 * biggest are **two different questions**, even though the facts have the same
	 * shape. The GS knows how much of the world it sampled, so it says so; null =
	 * not reported ("not measured", not "everything").
	 */
	observationPolicy: string | null;
	/**
	 * Token cap applied to this run (null = no cap). Part of the run's identity:
	 * "it stopped early" is only interpretable with the cap that stopped it.
	 */
	tokenLimit: number | null;
	/** Cost cap applied to this run (null = no cap or not enforceable). */
	costLimit: number | null;
}

export interface SessionMeta {
	id: string;
	mode: "watch" | "agent" | "v02" | "probe";
	status: SessionStatus;
	startedAt: number;
	endedAt?: number;
	/**
	 * Last liveness tick while running. Lets readers detect a process that died
	 * without finalizing (SIGKILL / crash / power loss) instead of showing a
	 * dead run as "running" forever. See docs/STARTUP-AND-LIFECYCLE.md §5.
	 */
	heartbeatAt?: number;
	seed: number;
	startYear: number;
	mapSize: [number, number];
	serverName: string;
	companyName: string;
	llm: { providerId: string; model: string; api: string; kind: "real" | "faux" };
	/** App version that produced this run (so logs map back to code). */
	appVersion?: string;
	/**
	 * Assigned experimental arm (N2-5 fix). Recorded by the runner because only it
	 * knows whether memory injection was requested; classifying arms later from
	 * injection counts mis-assigned the first treatment run of a fresh data dir
	 * (nothing existed to inject yet) and silently compared 4 vs 6.
	 */
	arm?: "treatment" | "control";
	/**
	 * The dose this run actually received (2026-12-13).
	 *
	 * Why here: the metric row is the **projection** of this meta ⇒ a row
	 * rebuilt from a meta must carry the same dose, or the rebuilt row is a
	 * *different* row (a dose of 0 turns the treatment arm into a control arm
	 * ⇒ the pairing voids the pair and the measurement silently shrinks).
	 */
	memoryInjected?: MemoryInjected;
	/**
	 * Run manifest (D3b/S9): what the model actually was and under which
	 * scaffold. Field set + normalization live in `manifest.ts` (one source).
	 */
	manifest?: RunManifest;
	/**
	 * OpenTTD version this run actually used.
	 *
	 * Same seed on a different build is not the same world, and nothing else in
	 * the record can tell them apart. `undefined`/`null` = unknown, not "same as
	 * last time".
	 */
	gameVersion?: string | null;
	/** Verified-freeze stats (SPEC §10.60); null when never frozen. */
	freeze?: { confirmed: number; unconfirmed: number; failures: number; watchdogTrips: number; maxHoldMs: number } | null;
	outcome?: {
		constructionDone?: boolean;
		/** Company income at finalize (N2-4); absent when the packet never arrived. */
		income?: number;
		/**
		 * 本局的净现金流（Issue #104 P0b）：`money − loan`，即自公司创建以来的净现金流
		 * （含基建/购车/利息；跨 1 月 1 日成立）。absent = 没测到（不是 0）。
		 */
		netCashFlow?: number;
		/** 是否**真的**与引擎自报的整年值核对过（跨过年边界且对得上）。 */
		netCashFlowVerified?: boolean;
		/**
		 * 净现金流的每游戏日速率：**净现金流 ÷ 这一局实际经过的游戏日**。
		 * absent = 缺读数或分母不是正数（不折零）。
		 */
		profitPerDay?: number;
		/**
		 * 公司级**运营利润**（本局累计、跨年连续、卖车不丢）：只有“运货收入 − 运行成本”，
		 * **不含**基建/购车/利息 ⇒ 与 `netCashFlow` 是**两个量**。
		 * absent = 没测到（不是 0）。
		 */
		operatingProfit?: number;
		/** 运营利润的每游戏日速率；absent = 缺读数或分母不是正数。 */
		operatingProfitPerDay?: number;
		/**
		 * 累计值是否完整：false = 中途有车被卖掉或跨过年界没采到 ⇒ 该值是**下界**。
		 * absent = 没测到。
		 */
		operatingProfitComplete?: boolean;
		/** Cargo + passengers delivered (N2-4b) - the least confounded outcome. */
		delivered?: number;
		/**
		 * Cargo + passengers delivered across the whole session, integrated past OpenTTD's
		 * quarterly reset (SPEC §10.65). The comparable flow outcome.
		 */
		deliveredRun?: number;
		/** False when whole quarters went unseen (total is then a lower bound). */
		deliveredRunComplete?: boolean;
		/**
		 * Delivery split by cargo type (GS cargo-monitor measure: the amounts
		 * unloaded at the monitored towns/industries, accumulated over the run).
		 * The passenger entry ("PASS") is the one the admin's single counter
		 * cannot separate. Absent when the GS never reported a split.
		 */
		deliveredByCargo?: { label: string; amount: number }[];
		/**
		 * GS error replies during the run (channel health, SPEC §10.66). A
		 * partially broken GS channel degrades per run, so this must be visible
		 * next to the outcome it silently affected.
		 */
		gsErrors?: number;
		/**
		 * 局是被"谁按的暂停"结束的（2026-09-25 真机：agent 在 turn 22 自己 `set_pause`，
		 * 世界冻结、决策循环再无动作，进程却"活着" 1 小时 —— `SPEC.md` §10.101）。
		 *
		 * 为什么必须是**可查事实**而不是页面提示：这类局会以 `status: "aborted"`（甚至
		 * 长时间 `running`）混进实验统计，把"被停掉的局"当成"没学会的局"来比较。
		 * true = 局在暂停中结束；false/undefined = 不是这个原因。
		 */
		blockedByPause?: boolean;
		/** 暂停归因：谁让它停的（agent = agent 自己用 set_pause；dashboard = 人按了按钮）。 */
		pausedBy?: "agent" | "dashboard" | null;
		/** 暂停发生时刻（墙钟 ms）；用于复盘"停在哪一刻"。 */
		pausedAt?: number | null;
		/**
		 * 局结束时的冻结判定（2026-09-25，SPEC §10.102）：世界超过
		 * `WORLD_FROZEN_AFTER_MS` 没有推进，且**harness 当时没按住它**。
		 * 与 `blockedByPause` 是两个独立事实：那个是"被人停的"，这个是
		 * "世界自己不动了"（例如 OpenTTD 自己的 pause_on_join —— 2026-09-12
		 * 的 executor 疑难就是这么来的）。两者都不该被平均成"没学会"。
		 */
		worldFrozen?: boolean;
		/**
		 * 距离世界最后一次推进过了多久（墙钟 ms，局结束时测得）。
		 * 始终记录（只要见过 GS 日期）：它是**证据**，而 `worldFrozen` 是结论；
		 * 有了证据才能事后重新判定阈值而不必重跑。
		 */
		worldFrozenMs?: number;
		/** Tool calls refused by the per-decision budget (R1; absent = not reported). */
		toolBudgetBlocks?: number;
		/**
		 * 线路数（GS 登记的线路：模型下单、GS 接受的那几条）。
		 *
		 * 归一化读数的**分母**（ROADMAP 待办 #4）：能力轴的总量方差由"建了几条线"
		 * 主导。0 是真的读数（模型什么都没建）；缺席 = 没测到。
		 */
		lines?: number;
		/** Oracle probe (M3-1): fleet size requested downward, and what was observed. */
		shrinkRequested?: number | null;
		fleetObservedAfterShrink?: number | null;
		/**
		 * Simulated days this run covered (G1, SPEC §10.68). The comparable
		 * opportunity denominator: two runs with different values measured
		 * different amounts of world.
		 */
		simulatedDays?: number;
		/** Episode horizon in simulated days (null = no horizon was set). */
		horizonDays?: number | null;
		/** False when the wall-clock cap fired first: the horizon was NOT reached. */
		reachedHorizon?: boolean;
		/**
		 * The action budget was spent (D137/D148): the model was asked as often
		 * as it was allowed to be. The run ended **by design**.
		 */
		actionBudgetSpent?: boolean;
		/**
		 * The provider failed too many times in a row and the run stopped (D148).
		 * The run's actions were cut short by the provider, not by the model.
		 */
		providerFailed?: boolean;
		/**
		 * **Which** provider failure it was (2026-12-03): `rate_limited`（配额用完，
		 * 会自己恢复 ⇒ 该等一等重跑这一格）vs `other`（鉴权/请求形状坏了 ⇒ 等也没用）。
		 * 由 provider 的**原话**判定，不由代码猜。
		 */
		providerFailureKind?: "rate_limited" | "other";
		/**
		 * S1/G4 scenario: "freeform" = the agent builds the route inside the window;
		 * "prebuilt" = the route already existed when the window opened.
		 */
		scenario?: "freeform" | "prebuilt";
		/** "ready" | "timeout" | "order_refused" (prebuilt only). */
		scenarioReason?: string | null;
		/** Cargo already delivered when the measurement window opened. */
		deliveredAtReady?: number | null;
		phase?: string;
		vehicles?: number;
		stations?: number;
		money?: string;
		totalEvents?: number;
	};
	totals: SessionTotals;
	checkpoints: SessionCheckpoint[];
	error?: string;
}

export interface SessionTotals {
	events: number;
	decisions: number;
	toolCalls: number;
	toolFailures: number;
	/**
	 * Tool calls the framework refused (the per-decision budget was spent).
	 * D151: not failures - they never ran.
	 */
	budgetBlocks?: number;
	/**
	 * The model's **answers** (the actions) — the denominator of the per-decision
	 * readings (D155).
	 *
	 * 为什么与 `decisions` 分开：provider 的失败**不是动作**（D148）⇒ `decisions`
	 * 算的是“发起过的决策”，`actionAnswers` 算的是“模型真的回答了几次”⇒
	 * 每决策读数必须除以后者 ⇒ 而读数与它的分母必须**同在一行**（否则事后
	 * 没人说得清那个除数是 2 还是 8）。
	 */
	actionAnswers?: number;
	/** Model calls that failed (rate limit, auth, network) — not actions. */
	actionFailures?: number;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		reasoning: number;
		totalTokens: number;
		costTotal: number;
		/** False when the model has no price table (cost is unknown, not zero). */
		costKnown?: boolean;
		/**
		 * **Which** gap the spend is in, when it is not measurable (P3-4).
		 *
		 * `no_price_table` vs `incomplete_price_table` — two different things
		 * for the operator to fix, so the history must keep them apart.
		 */
		costUnknownReason?: "no_price_table" | "incomplete_price_table" | null;
		/**
		 * G6: largest single request prompt (input+cacheRead+cacheWrite).
		 *
		 * **可选**：这个字段既可能"没测到"，也可能是**旧记录**（本字段加入之前写的
		 * metric 行）。读取侧一律按"未测量"处理（`toGameMetric` → null，永远不是 0）。
		 * 生产侧的接线由 `runner-helpers.test.ts` 保证，而不是靠把字段设成必填——
		 * 必填只会让历史数据与夹具变得不合法，并不能证明它真的被填上。
		 */
		peakRequestTokens?: number;
		/** Which turn the peak happened on; null/absent when nothing was measured. */
		peakRequestTurn?: number | null;
	};
}

/** One finished (or abandoned) game, flattened for comparison. */
export interface GameMetric {
	id: string;
	seed: number;
	mode: string;
	status: string;
	startedAt: number;
	durationMs: number;
	appVersion: string;
	/** "real" | "faux" | "" — faux runs are excluded from comparisons. */
	llmKind: string;
	llmModel: string;
	constructionDone: boolean | null;
	money: number;
	/**
	 * Company income (N2-4). null when the run never reported one - a missing
	 * reading is NOT a zero: money is dominated by spending (building costs
	 * money), so income is the metric that says whether the lines earn anything.
	 *
	 * 口径（Issue #104 P0b 澄清）：它是**当年迄今净现金流**（SPEC §10.55），年边界
	 * 归零 ⇒ 局跨过年时它只覆盖最后一年。**它不是本局的收益**（那是 `netCashFlow`）。
	 */
	income: number | null;
	/**
	 * 本局的净现金流（Issue #104 P0b）：`money − loan` = 自公司创建以来的净现金流。
	 * null = 没测到（不是 0）。
	 */
	netCashFlow: number | null;
	/** 是否**真的**与引擎自报的整年值核对过；null = 旧行没记。 */
	netCashFlowVerified: boolean | null;
	/**
	 * 净现金流的每游戏日速率（净现金流 ÷ 这一局经过的游戏日）。null = 没测到。
	 */
	profitPerDay: number | null;
	/**
	 * 公司级**运营利润**（本局累计、跨年连续、卖车不丢）：只有“运货收入 − 运行成本”，
	 * **不含**基建/购车/利息 ⇒ 与 `netCashFlow` 是**两个量**，不可互换。
	 * null = 没测到（不是 0）。
	 */
	operatingProfit: number | null;
	/** 运营利润的每游戏日速率；null = 没测到。 */
	operatingProfitPerDay: number | null;
	/**
	 * 运营利润的**每决策**速率（质量口径，D137）；null = 没测到。
	 *
	 * 问「策略好不好」读这个（分母是模型自己的动作数）；`/日` 是**公司口径**
	 * （这一局赚了多少），两者**不混用**。
	 */
	operatingProfitPerDecision: number | null;
	/** 交付量的**每决策**速率；null = 没测到。 */
	deliveredPerDecision: number | null;
	/** 累计值是否完整（false = 下界）；null = 没测到（旧行没记）。 */
	operatingProfitComplete: boolean | null;
	/**
	 * Cargo + passengers delivered (N2-4b). The admin packet's `income` is NET of
	 * expenses, so during construction it is always negative and inherits money's
	 * confound; deliveredCargo measures whether anything actually moved - unaffected
	 * by building costs and loans, and 0 is a legitimate reading (built, delivered
	 * nothing) distinct from a missing one.
	 *
	 * 口径：它是 OpenTTD **按货种的交付数组的求和**（`cur_economy.delivered_cargo`），
	 * 客运（CT_PASSENGERS）也在里面 ⇒ 这个数**同时含货物与客运**，不是纯货物吨数。
	 * 按货种拆分另有来源（GS 的 cargo monitor），口径不同，不可与之相加。
	 */
	delivered: number | null;
	/** Integrated past the quarterly reset; the comparable flow outcome (SPEC §10.65). */
	deliveredRun: number | null;
	/**
	 * Delivery split by cargo type (GS cargo-monitor measure, accumulated over the
	 * run). "PASS" is the passengers the admin's single counter folds in and
	 * cannot separate. Null when the GS never reported a split (old rows).
	 */
	deliveredByCargo: { label: string; amount: number }[] | null;
	/** False when whole quarters went unseen; null when not reported. */
	deliveredRunComplete: boolean | null;
	/**
	 * 线路数（GS 登记的线路：模型下单、GS 接受的那几条）。
	 *
	 * 归一化的**分母**（ROADMAP 待办 #4）：能力轴量的是总量，而总量的方差由
	 * "建了几条线"主导（那是建造策略的方差，不是模型能力的方差）。
	 * 0 是**真的读数**（模型什么都没建）；null = 没测到（老局没记这个字段）。
	 */
	lines?: number | null;
	/** GS error replies during the run; null when not reported (legacy rows). */
	gsErrors: number | null;
	/** Tool calls refused by the per-decision budget; null when not reported. */
	toolBudgetBlocks: number | null;
	/**
	 * The run ENDED while the world was paused (the agent's own `set_pause`,
	 * SPEC §10.101). Such a run did not "fail to learn" - it was stopped, so it
	 * must be excluded from every comparison (`comparableMetrics`).
	 */
	blockedByPause?: boolean;
	/**
	 * The provider failed too many times in a row and the run stopped (D148).
	 *
	 * The actions were cut short by an outside fault ⇒ this run says nothing
	 * about the model ⇒ excluded from every comparison, and named as such.
	 */
	providerFailed?: boolean;
	/**
	 * **Which** provider failure it was (2026-12-03): `rate_limited`（配额用完，
	 * 会自己恢复 ⇒ 该等一等**重跑这一格**）vs `other`（鉴权/请求形状坏了 ⇒ 等也没用
	 * ⇒ 这一格是坏样本）。让账本自己说得出「这一格该不该重跑」。
	 */
	providerFailureKind?: "rate_limited" | "other";
	/**
	 * The action budget was spent (D137): the model was asked as often as it was
	 * allowed to be. In a fixed-budget regime this is the **normal** end.
	 */
	actionBudgetSpent?: boolean;
	/** Who paused it; only meaningful together with `blockedByPause`. */
	pausedBy?: "agent" | "dashboard" | null;
	/**
	 * The run ended with the world frozen while the harness held nothing
	 * (SPEC §10.102). Distinct from `blockedByPause`: nobody stopped this run,
	 * the world simply stopped moving — so its outcome measures the environment,
	 * not the agent. Excluded from A/B with a disclosed count.
	 */
	worldFrozen?: boolean;
	/** Wall-clock ms from the last world advance to finalize; null = not reported. */
	worldFrozenMs: number | null;
	/** Simulated days this run covered; null when not reported (legacy rows). */
	simulatedDays: number | null;
	/** Episode horizon in simulated days; null when not reported or none set. */
	horizonDays: number | null;
	/** False when the wall-clock cap fired first: not a comparable observation. */
	reachedHorizon: boolean | null;
	/** Which scenario produced this run; null when not recorded (legacy rows). */
	scenario: "freeform" | "prebuilt" | null;
	/** Why the prebuilt setup ended as it did; null when not applicable. */
	scenarioReason: string | null;
	/** Cargo delivered before the measurement window opened (prebuilt only). */
	deliveredAtReady: number | null;
	vehicles: number;
	stations: number;
	decisions: number;
	toolCalls: number;
	toolFailures: number;
	/**
	 * Calls the framework refused because the per-decision tool budget was
	 * spent (D151). null / absent = **not measured** (legacy rows) - never 0.
	 */
	budgetBlocks?: number | null;
	/**
	 * The model's **answers** (the actions) — the denominator the per-decision
	 * readings used (D155). null = not measured (legacy rows).
	 *
	 * 为什么与 `decisions` 分开：provider 的失败不是动作（D148）⇒ `decisions`
	 * 算的是“发起过的决策”。两者都在行里 ⇒ 读数与它的分母同在 ⇒ 事后说得清。
	 */
	actionAnswers?: number | null;
	/** Model calls that failed (rate limit / auth / network) — not actions. */
	actionFailures?: number | null;
	totalTokens: number;
	costTotal: number;
	/**
	 * Whether costTotal is a measurement. `false` = the model had no price table
	 * (custom endpoint), so the efficiency axis must say "not measured" instead
	 * of reading $0.00 as "free". Absent on legacy rows (unknown).
	 */
	costKnown?: boolean;
	/**
	 * OpenTTD build used by this run (null = unknown; part of comparability).
	 * Optional because rows written before this field existed have no version.
	 */
	gameVersion?: string | null;
	/** G6: largest single request prompt, or null when the run measured none. */
	peakRequestTokens: number | null;
	peakRequestTurn: number | null;
	/** Facts injected from route-facts.jsonl (C-1) - counts toward treatment. */
	routeFactsInjected?: number;
	/**
	 * Verified-freeze stats for this run (2026-09-17), or null when the run never
	 * froze. Recorded separately from `arm` because the arm label describes the
	 * MEMORY variable - a freeze A/B runs both arms with --no-memory, so splitting
	 * by `arm` would put every run in one bucket.
	 */
	freeze?: { confirmed: number; unconfirmed: number; failures: number; watchdogTrips: number; maxHoldMs: number } | null;
	/**
	 * The arm the EXPERIMENT assigned this run to (2026-09-17).
	 * Authoritative when present: the arm must never be inferred from how much
	 * memory happened to be injected. /tmp/n2ab proved the difference - the first
	 * treatment run of a fresh data dir has nothing to inject yet (no lessons, no
	 * facts exist), so counting by injection put it in the control arm and the
	 * comparison ran 6 vs 4 while claiming 5 vs 5.
	 */
	arm?: "treatment" | "control";
	/** The experiment's independent variable: what memory was injected. */
	memory: { lessonsInjected: number; strategiesInjected: number; routeFactsInjected: number };
	/**
	 * Run manifest (D3b/S9): what the model actually was and under which
	 * scaffold. Legacy rows keep nulls - a missing record stays missing.
	 */
	manifest?: RunManifest;
	/**
	 * Why the run ended the way it did (D3b/S8): a zero score has several
	 * different causes, and they mean different things. Derived, never stored
	 * on the row by hand.
	 */
	outcomeClass?: string;
	/**
	 * The **server's** wording for that class (2026-12-05, D 类审计).
	 *
	 * Why the row needs it: the class is an **id**, and the page localizes ids
	 * by lookup. But the lookup only exists in the Chinese table ⇒ the English
	 * interface (and any locale without an entry) needs the server's own
	 * sentence as the fallback ⇒ without this field the fallback was the id
	 * itself (`provider_failed`) ⇒ the UI showed a code instead of a fact.
	 *
	 * Shape: the same `{id, text}` idea as `metricExclusion` — the id is the
	 * join key, the text is the server's canonical wording (B5).
	 */
	outcomeLabel?: string;
}

/**
 * Lifecycle states. `interrupted` is never written by a *running* process — it
 * is derived at read time when a heartbeat goes stale, or persisted by the next
 * process during startup reconciliation (docs/STARTUP-AND-LIFECYCLE.md §5).
 */
export type SessionStatus = "running" | "completed" | "aborted" | "error" | "interrupted";


/** One durable summary of a session (§2.5). */
/**
 * How much cross-game memory this run was given.
 *
 * 这是 SPEC §5.2 #3 对照实验的**自变量**：不记录它，"有/无 lessons" 的对比就不成立。
 * v0.3.1 之前还没有蒸馏与注入，因此默认全 0（即对照组）。
 */
export interface MemoryInjected {
	lessonsInjected: number;
	strategiesInjected: number;
	/** C-1: route facts injected from route-facts.jsonl (counts toward treatment). */
	routeFactsInjected: number;
}

/** A staged milestone ("阶段性总结"), §2.5. */
export interface SessionCheckpoint {
	at: number;
	gameDate: string;
	turn: number;
	note: string;
	totals: { events: number; decisions: number; toolCalls: number; usage: SessionTotals["usage"] };
	/**
	 * The counts behind `note`, **structured** (2026-12-13).
	 *
	 * Why: `note` is an English sentence with numbers in it, and the Chinese
	 * interface cannot translate a sentence whose numbers change every minute -
	 * so the page showed English. The counts are now separate fields, and the
	 * page builds the sentence from a template (the numbers stay the server's).
	 *
	 * Old checkpoints do not have it - a missing record stays missing, and the
	 * page falls back to `note`.
	 */
	summary?: {
		decisions: number;
		toolCalls: number;
		toolFailures: number;
		budgetBlocks: number;
		events: number;
		tokens: number;
	};
}

/** GS 上报的一条线路经济读数（原始事实）。 */
export interface RouteStats {
	job: number;
	/**
	 * 这条线**自己的**车辆数（2026-11-15 起：按执行器注册表统计，引擎真值）。
	 *
	 * 之前是"停在两端站上的车"（站点归属）⇒ 同一批车被**数两遍**（两端各一次），
	 * 且站被共用时**别条线的车**也被算进来。修法与证据见 SPEC §10.129。
	 */
	vehicles: number;
	/** 当年累计利润（Money）；-1 = GS 无法读取该车（非主车）。 */
	profit: number;
	/** 两端站点等待的乘客总数。 */
	waiting: number;
	/** GS 当前游戏日期（天，含年份）。 */
	gameDate: number;
	/**
	 * 这条线的两端**实际站到哪**（GS 的 `StationNear` 结果；-1 = 站还不存在）。
	 *
	 * 为什么需要（2026-09-25 真机）：仪表盘要按站点去重求"等待人数"，而线路账本里记的
	 * 是**标牌格**（tA/tB），不是站点 —— 执行器站点偏移时二者不同（SPEC §10.66 记过
	 * `FindAltSite`）。所以去重要用 GS 看到的站号。
	 */
	endsA?: number;
	endsB?: number;
	/** 逐站等待量（-1 = 该端不是客运站/无站）；`waiting` 是两者之和。 */
	waitA?: number;
	waitB?: number;
	/**
	 * **执行器注册表**里的车辆 id（引擎真值：这条线施工时买下、登记在这条线名下）。
	 *
	 * 2026-11-15 起，**逐线的车辆数与利润都按这个注册表算**（`vehicles` /
	 * `profit` 与 `fleetIds` 同源）—— 见 `RouteStats.vehicles` 的说明。
	 * 车队双向/退役的验证就看它（P1-3）。
	 */
	fleetIds?: number[];
	/** 这条线的**目标**车队规模（`set_route_vehicles` 的生效值）；owned = fleetIds.length。 */
	fleetApplied?: number;
	/** P1-2：这条线**改装到的货物**（标签，如 "MAIL"）；缺席 = 未改装/未计量（D60）。 */
	cargoApplied?: string;
	/**
	 * 这条线**天生运的货**（标签：客运线 = "PASS"，货运线 = "COAL"/"GOOD"/…）。
	 *
	 * 与 `cargoApplied`（后来的改装指令的生效值）是**两个事实**：前者是这条线的
	 * 性质（建起来就定了），后者是后来那条 `set_route_cargo` 的结果。
	 * 缺席 = GS 没报（未计量），不是"零"。
	 */
	cargoCarried?: string;
	/**
	 * 货运 F4（A3）：货运线的**两端产业 id**（产方 / 收方）。
	 *
	 * 为什么需要：GS 的 cargo monitor 只知道"本公司往某个产业送了���少"，
	 * **它不知道是哪条线送的** ⇒ 归因需要知道"哪条线服务哪个产业"。
	 * 客运线没有这两个字段（它的两端是城镇）⇒ 缺席 = 不适用，不是 0。
	 */
	fromIndustry?: number;
	toIndustry?: number;
	/** P1-2：这条线的**车型**（引擎 id）；缺席 = 未换车/未计量。 */
	engineApplied?: number;
	/** P1-3：这条线登记车辆中**此刻停在库里**的 id（IsStoppedInDepot，引擎读数）；缺席 = 未计量。 */
	fleetDepot?: number[];
	/**
	 * 这条线**自己的**车辆 id（2026-11-15 起与 `fleetIds` 同源：执行器注册表）。
	 *
	 * 之前它是"停在两端站上的车"（站点归属），而 `GSVehicleList_Station` 返回的是
	 * **服务该站的车** ⇒ 一条线的车在两个端点站各出现一次（同一批车被数两遍），
	 * 且站被共用时**别条线的车**也会被算进来（真机：一条没建成的线报了别人的
	 * 10 辆车和 7076 利润）。⇒ 归属真值只有一个：执行器注册表。
	 */
	vehiclesIds?: number[];
}

/** 线路事实 + 可选 pair 与归因交付（决策上下文与 tool 共用形状）。 */
export interface RouteStatsJoin extends RouteStats {
	townA?: number;
	townB?: number;
	/** 货运 F4 / #124：推导交付量（null = 归不出来，undefined = 未测/不适用）。 */
	delivered?: number | null;
	deliveredReason?: string | null;
}

/** 仪表盘用的线路事实（wire 形状）。算术只在这里做一次，前端不再推导。 */
export interface RouteWireFact {
	job: number;
	vehicles: number;
	waiting: number;
	/** 这条线自己的车（见 RouteStats.vehiclesIds）。 */
	vehiclesIds?: number[];
	endsA?: number;
	endsB?: number;
	waitA?: number;
	waitB?: number;
	/** 当年累计利润（-1 = GS 读不到该车；此时不要显示"亏损"）。 */
	profitYtd: number;
	/** 每日收益；`null` = 还不可测（年内天数太少，或没有车）。 */
	incomePerDay: number | null;
	townA?: number;
	townB?: number;
	/** 这条线运的货（标签）；缺席 = GS 没报（未计量，不是"没有货"）。 */
	cargoCarried?: string;
	/** 货运 F4（A3）：两端产业 id（产方 / 收方）；缺席 = 客运线（不适用）。 */
	fromIndustry?: number;
	toIndustry?: number;
	/**
	 * 货运 F4（A5）：这条线是**客运**还是**货运**。
	 *
	 * 缺席 = 台账里没有这一条（老数据）⇒ 页面按“不知道”处理，不猜。
	 */
	kind?: "passenger" | "freight";
	/**
	 * 货运 F4（A5）：这条线运了多少（**推导值**）。
	 *
	 * `null` = **归不出来**（多条线共用那个 (货种, 产业)）⇒ 附 `deliveredReason`。
	 * 缺席 = 没有归因读数（**不是** 0）。
	 */
	delivered?: number | null;
	/** 为什么归不出来（`delivered === null` 时有）。 */
	deliveredReason?: string;
}

/**
 * FLEET 分解（P1-3 尾巴）：把公司总数**对上**，剩下的一律**具名**。
 *
 * 为什么存在（HARNESS-AUDIT F 系）：仪表盘的车队数字互相矛盾过——站点归属口径
 * 报 129、公司口径报 25。分解后只有一个恒等式：
 *   `owned + unattributed === companyTotal`
 * 并且 owned 再分 `onRoad + inDepot`。任何一项不可得就是 null，不是 0（D60）。
 *
 * 禁止：把 null 参与加法折叠成 0；把差额静默丢掉。
 */
export interface FleetDecomposition {
	/** 引擎总数（company_stats）；null = 未计量。 */
	companyTotal: number | null;
	/** 线路登记的去重车辆数（跨线路同 id 只算一次）。 */
	owned: number;
	/** 登记车辆中停在库里的；null = 未计量（GS 未报 fleetDepot）。 */
	inDepot: number | null;
	/** owned 中在路上的；null = 同上（不是 owned - 0）。 */
	onRoad: number | null;
	/** 公司总数里**不属于任何线路登记**的部分——差额具名；null = 公司总数未知。 */
	unattributed: number | null;
}

/** A run's spend caps. `null` = no cap. */
export interface RunLimits {
	tokens: number | null;
	cost: number | null;
}
