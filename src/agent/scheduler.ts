/**
 * Decision scheduler — WHEN the framework asks the LLM to decide.
 *
 * 职责: 决定"何时该请求一次决策"。框架负责节奏，**不负责策略**：
 *   它不知道也不关心该做什么，只知道"世界变了/时间到了/用户要求了"。
 * 为什么存在: v0.5.0 前 `maxTurns ?? 1` 使得整局**只决策一次**——模型建完线就再也
 *   没被问过，于是收入一路下滑也无人补救。真机 Session 日志已证实。
 *   见 docs/AGENT-LOOP-AND-CONTROL.md §2.1。
 * 事实来源: docs/AGENT-LOOP-AND-CONTROL.md §2.1。
 * 禁止:
 *   - 在触发条件里编码任何策略（"施工中就跳过"之类）。施工阶段变化恰恰是决策理由。
 *   - 依赖真实时钟（由调用方传入 `now`/`gameDay`，便于测试）。
 */

import type { DecisionTrigger } from "./decision-context.js";
import { DEFAULT_DECISION_BUDGET } from "./scaffold-knobs.js";

export interface SchedulerOptions {
	/** Minimum wall-clock gap between two decisions (default 5s). */
	minGapMs?: number;
	/** Game days between periodic decisions when nothing else triggers (SPEC: 30 = monthly). */
	intervalGameDays?: number;
	/**
	 * The **action budget**: how many times the framework may ask the model in
	 * one run (default 12). Once it is spent, the framework asks no more.
	 *
	 * 为什么要有它（D137）：一局里模型被问几次原来取决于「环境走了多久」⇒
	 * 两臂一个问 1 次、一个问 17 次 ⇒ 「每游戏日」里混着「动作了多少」⇒
	 * 符号会翻（seed 44：/日 +19.12、/决策 −3.22）⇒ ⇒ **动作预算固定**之后，
	 * 动作量是**预算**（两臂一样），读数才谈得上比质量。
	 *
	 * 用完预算之后框架**不再问**（而不是问得更频繁）：问得更多会让预算失去意义。
	 */
	maxDecisions?: number;
	/**
	 * The **decision cadence**: the minimum number of game days between two
	 * decisions (0 = off, the old behaviour).
	 *
	 * 为什么需要它（D152）：一次决策是 4–7 分钟墙钟，而**世界照跑** ⇒ 一次
	 * 决策吃掉 150–280 个游戏日 ⇒ 400 天的视界里只塞得下 2–4 次决策，而且
	 * **两臂的窗口不一样** ⇒ 「每游戏日」的分母不同 ⇒ 读数不可比。
	 * 有了节拍，两次决策之间至少隔 N 个游戏日 ⇒ 两臂的决策**落在同样的日期**
	 * ⇒ 窗口可比。
	 *
	 * 它只有在**模型思考期间世界不动**时才有意义（冻结，SPEC §10.59）⇒
	 * 开了节拍就必须开冻结。
	 */
	minGameDaysBetweenDecisions?: number;
}

const DEFAULT_MIN_GAP_MS = 5_000;
/**
 * Framework fallback beat: monthly, per SPEC §4.2 ("默认: 每月初").
 * OpenTTD months are 30 days, so 30 game days = one month.
 */
const DEFAULT_INTERVAL_DAYS = 30;

/**
 * The default **action budget** (how many times the model is asked per run).
 *
 * 12 = the ROADMAP's decision for the action budget; it pairs with the tool
 * budget (24 calls per decision) to bound "how much the agent did" per run.
 */
export const DEFAULT_MAX_DECISIONS = DEFAULT_DECISION_BUDGET;

/** Triggers ordered by how much they deserve to interrupt (higher wins). */
const PRIORITY: Record<DecisionTrigger, number> = {
	start: 6,
	manual: 5,
	event: 4,
	// Between the model's own wake-up and a phase change: both are "the world
	// moved", but the model's request is more deliberate.
	wait_until: 3,
	phase_change: 2,
	interval: 1,
};

export class DecisionScheduler {
	private readonly minGapMs: number;
	private readonly intervalDays: number;
	private readonly maxDecisions: number;
	/** Minimum game days between two decisions (0 = off). */
	private readonly minGameDays: number;
	/** Highest-priority trigger waiting for the throttle window to open. */
	private queued: DecisionTrigger | null = null;
	private lastDecidedAt = 0;
	private lastDecidedDay = 0;
	private hasDecided = false;
	private paused = false;
	/** Attempts (monotonic; the turn label in the audit). */
	private decisions = 0;
	/**
	 * **Answered** decisions — the ones the action budget counts (D148).
	 *
	 * 为什么分开：provider 限流时，模型调用会失败 ⇒ 那一轮**没有动作** ⇒
	 * 若它照样吃掉预算，限流就等于"这一局只准做 5 个动作"（真机 2026-12-01：
	 * 12 次预算里 7 次被限流吃掉 ⇒ 有效动作只有 5 次）⇒ **两臂的动作量不再可比**
	 * ⇒ ⇒ 失败不消耗预算，预算数的是**模型给出的答案**。
	 */
	private answered = 0;

	constructor(opts: SchedulerOptions = {}) {
		this.minGapMs = opts.minGapMs ?? DEFAULT_MIN_GAP_MS;
		this.intervalDays = opts.intervalGameDays ?? DEFAULT_INTERVAL_DAYS;
		this.maxDecisions = opts.maxDecisions ?? DEFAULT_MAX_DECISIONS;
		this.minGameDays = Math.max(0, opts.minGameDaysBetweenDecisions ?? 0);
	}

	/**
	 * Signal that the world changed / the user asked. Multiple calls inside the
	 * throttle window coalesce into a single decision (highest priority wins), so
	 * a burst of construction phases cannot spam the model.
	 */
	request(trigger: DecisionTrigger): void {
		if (!this.queued || PRIORITY[trigger] > PRIORITY[this.queued]) {
			this.queued = trigger;
		}
	}

	/** True when something is waiting to be decided. */
	pending(): boolean {
		return this.queued !== null;
	}

	/** Decisions taken so far (surfaced on the dashboard). */
	count(): number {
		return this.decisions;
	}

	/**
	 * How many decisions the model actually answered (the budget's unit).
	 *
	 * 页面与结算都用它说话：「这一局做了 N 个动作」说的是**动作**，不是**尝试**。
	 */
	answeredCount(): number {
		return this.answered;
	}

	/** The action budget of this run (how many answers it may take). */
	budget(): number {
		return this.maxDecisions;
	}

	/**
	 * True when the action budget is spent: the model has answered as often as
	 * it is allowed to, and the framework will not ask again.
	 */
	budgetSpent(): boolean {
		return this.answered >= this.maxDecisions;
	}

	/**
	 * Count one **answered** decision (the budget's unit).
	 *
	 * 失败的那一次**不调**它 —— 见 `answered` 的说明（D148）。
	 */
	markAnswered(): void {
		this.answered += 1;
	}

	/** Stop firing until resume() (the run is paused). */
	pause(): void {
		this.paused = true;
	}

	/**
	 * Resume. The interval baseline is moved forward so a long pause does not
	 * release a burst of back-dated interval decisions.
	 */
	resume(gameDay?: number): void {
		this.paused = false;
		if (gameDay !== undefined) this.lastDecidedDay = gameDay;
	}

	/** Fresh state for a new run. */
	reset(): void {
		this.queued = null;
		this.lastDecidedAt = 0;
		this.lastDecidedDay = 0;
		this.hasDecided = false;
		this.paused = false;
		this.decisions = 0;
		this.answered = 0;
	}

	/**
	 * Take the decision that is due, if any. Returns the trigger that caused it.
	 *
	 * An explicit request (start/manual/event/phase_change) takes priority and
	 * fires as soon as the throttle window opens; otherwise the periodic interval
	 * fires once `intervalGameDays` of game time have passed.
	 */
	take(now: number, gameDay: number): { trigger: DecisionTrigger } | null {
		if (this.paused) return null;
		// The action budget is spent: the framework asks no more. This is the
		// whole point of a fixed budget - the run's action count is a budget,
		// not a side effect of how long the game happened to run.
		//
		// 预算数的是**答案**（answered），不是尝试（D148）：provider 限流导致的那次
		// 失败没有动作 ⇒ 不该吃掉预算（否则限流直接改变了这一局的动作量）。
		if (this.answered >= this.maxDecisions) return null;

		const throttleOpen = !this.hasDecided || now - this.lastDecidedAt >= this.minGapMs;
		if (!throttleOpen) return null;

		// The cadence: the world must have advanced N game days since the last
		// decision (D152). Without it, an event or a phase change fires the very
		// next question — and the two arms of a comparison would then decide on
		// different dates, in different phases of the game.
		if (this.hasDecided && this.minGameDays > 0 && gameDay - this.lastDecidedDay < this.minGameDays) {
			return null;
		}

		let trigger: DecisionTrigger | null = null;
		if (this.queued) {
			trigger = this.queued;
		} else if (this.hasDecided && gameDay - this.lastDecidedDay >= this.intervalDays) {
			trigger = "interval";
		}
		if (!trigger) return null;

		this.queued = null;
		this.lastDecidedAt = now;
		this.lastDecidedDay = gameDay;
		this.hasDecided = true;
		this.decisions++;
		return { trigger };
	}
}
