/**
 * Run manifest — the ONE projection of "what this run actually was".
 *
 * 职责: 定义 manifest 的字段集合，并提供一个把任意来源归一化的函数
 *   （缺失 → `null`：**没测到** 不等于 0/空，MEMORY D60）。
 * 为什么需要这个文件: manifest 曾在**三处**按字段重建（session finalize、
 *   metric 行、reflect-run 的入参），每一处都是一张白名单 —— 在 runner 里新增的
 *   字段会在其中一处被静默丢掉。真机已经踩过两次（D3b 一次、D6b 的 payloadHash
 *   又落在 metrics.jsonl 之外）。字段集合与投影只留一份，新增字段只需改这里。
 * 事实来源: SPEC §10.114（D3b）/ §10.115（D6b）；AGENTS §5.1。
 * 禁止: 在这里推断"应该是什么"（served model 来自 telemetry，指纹来自计算，
 *   由调用方提供）；本模块只做归一化，不做测量。
 */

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

/**
 * Normalize a partial manifest into the full record.
 *
 * Absent fields become `null`, never `0` or `""`: "not measured" and "measured
 * zero" are different claims, and the benchmark's comparability rests on the
 * difference.
 */
export function projectManifest(src: Partial<RunManifest> | null | undefined): RunManifest {
	return {
		servedModel: src?.servedModel ?? null,
		model: src?.model ?? null,
		api: src?.api ?? null,
		contextWindow: src?.contextWindow ?? null,
		contextBudgetTokens: src?.contextBudgetTokens ?? null,
		costKnown: src?.costKnown ?? null,
		costUnknownReason: src?.costUnknownReason ?? null,
		backend: src?.backend ?? null,
		thinkingLevel: src?.thinkingLevel ?? null,
		toolBudget: src?.toolBudget ?? null,
		decisionBudget: src?.decisionBudget ?? null,
		failureBackoffMs: src?.failureBackoffMs ?? null,
		cadenceDays: src?.cadenceDays ?? null,
		scaffoldHash: src?.scaffoldHash ?? null,
		payloadHash: src?.payloadHash ?? null,
		payloadShapeHash: src?.payloadShapeHash ?? null,
		payloadCount: src?.payloadCount ?? null,
		observationShapeHash: src?.observationShapeHash ?? null,
		observationPolicy: src?.observationPolicy ?? null,
		tokenLimit: src?.tokenLimit ?? null,
		costLimit: src?.costLimit ?? null,
	};
}

/** Field count, exported so a guard test can assert no projection drops one. */
export const MANIFEST_FIELDS = [
	"servedModel",
	"model",
	"api",
	"contextWindow",
	"contextBudgetTokens",
	"costKnown",
	"costUnknownReason",
	"backend",
	"thinkingLevel",
	"toolBudget",
	"decisionBudget",
	"failureBackoffMs",
	"cadenceDays",
	"scaffoldHash",
	"payloadHash",
	"payloadShapeHash",
	"payloadCount",
	"observationShapeHash",
	"observationPolicy",
	"tokenLimit",
	"costLimit",
] as const satisfies readonly (keyof RunManifest)[];
