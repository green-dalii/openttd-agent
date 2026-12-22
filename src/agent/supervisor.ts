/**
 * Run supervisor — start/stop/pause/resume a game run from the dashboard.
 *
 * 职责: 运行状态机。dashboard 是**监督者**，不直接碰游戏；它把控制请求转给
 *   正在跑的 run，并对外暴露一个可读状态（REST + WS）。
 * 为什么存在: v0.5.0 起 dashboard 无法控制任何东西——run 与页面同生命周期，
 *   想换模式只能重启进程。见 docs/AGENT-LOOP-AND-CONTROL.md §3。
 * 事实来源: docs/AGENT-LOOP-AND-CONTROL.md §3.1/§3.2。
 * 禁止:
 *   - 同时跑两个 run（端口/session 会互相踩）。
 *   - 在这里做启动前的检查（那是 preflight 的职责）；本类只转发 start。
 */

import type { RunKnobInput } from "./run-knobs.js";

export type RunState = "idle" | "starting" | "running" | "paused" | "stopping";
export type RunMode = "agent" | "watch";

/** What the dashboard renders. */
export interface RunStatus {
	state: RunState;
	mode: RunMode | null;
	sessionId: string | null;
	startedAt: number | null;
	error: string | null;
	/**
	 * How the run ended, in the runner's own words: `0` is a normal end, `3` is
	 * "the provider's quota ran out" (`EXIT_RATE_LIMITED`).
	 *
	 * Why it has to be kept (2026-12-11 audit, defect P0-a): the launcher
	 * returns it and somebody used to throw it away, so a cell that never ran
	 * because the quota ran out looked exactly like a cell that ran fine.
	 */
	exitCode: number | null;
	/**
	 * 暂停的**来源**：`"dashboard"`（页面按钮）或 `"agent"`（agent 自己调用了 `set_pause`）。
	 *
	 * 为什么必须区分（2026-09-23 真实事故）：一个长跑在 **turn 90 被 agent 自己暂停**，
	 * 之后 5 小时没有任何进展。页面上只显示 `paused`，owner 点 Pause 时状态早已是 paused，
	 * 于是"为什么还在跑/停了"无从判断。**"谁让它停的"是一个独立事实**，必须显式呈现。
	 */
	pausedBy?: "dashboard" | "agent" | null;
	/** 暂停发生的时刻（ms epoch）。 */
	pausedAt?: number | null;
	/**
	 * 这局为何结束（2026-12-22 真机事故）：provider 失败停局后页面只剩冻结的
	 * 旧会话 + 看门狗「没有运行数据进来」，看不出是**已结束**还是卡死。
	 * 由 exitCode 派生（`3`=配额限流、`1`=provider 失败），页面按 id 翻。
	 */
	endReason?: "rate_limited" | "provider_failed" | "completed" | null;
}

/** Controls a running run must expose to the supervisor. */
export interface RunHooks {
	/** Ask the run to shut down gracefully (finalizes as `aborted`). */
	stop?: () => void;
	/**
	 * Pause the game (rcon pause) and stop the decision cadence.
	 *
	 * Return `false` when the command was NOT delivered — the supervisor then
	 * refuses to claim the run is paused (2026-12-22: the page said "paused"
	 * while the world kept running, because state used to be set on assumption).
	 * `void`/`true` = delivered (or legacy hooks that cannot report).
	 */
	pause?: () => Promise<boolean | void> | boolean | void;
	/** Resume the game and the decision cadence. Same delivery contract as pause. */
	resume?: () => Promise<boolean | void> | boolean | void;
	/** Called by the run when it has fully finished. */
	/**
	 * The run has ended. The code says **how** it ended (`0` normal, `3` the
	 * quota ran out) — it is `null` when the run could not even start.
	 */
	onStopped?: (exitCode?: number | null) => void;
	/**
	 * Ask the running game for the **full** industry / cargo list.
	 *
	 * "数据按需全量": 观测面只带取样（载荷不涨），要全量时按需问一次。
	 */
	fullData?: (kind: "industries" | "cargo") => Promise<unknown>;
	/** The route diagnosis (Issue #113): why a route is not moving. */
	routeDiagnosis?: (job?: number) => Promise<unknown>;
}

export interface SupervisorOptions {
	/**
	 * Launch a run. Must populate `hooks` and resolve once it is up.
	 *
	 * `knobs` are the run's settings, as the page sent them: the supervisor
	 * forwards them untouched so the launcher (which owns the rules) decides
	 * whether they are usable.
	 */
	start: (mode: RunMode, hooks: RunHooks, knobs?: RunKnobInput) => Promise<void>;
	/** Notified on every state transition (drives the WS push). */
	onStateChange?: (s: RunStatus) => void;
}

export class RunSupervisor {
	private readonly opts: SupervisorOptions;
	/**
	 * Whether this round has already ended.
	 *
	 * 为什么要记这个（2026-12-11 审计，缺陷 P0-a 的第二层）：`start()` 在
	 * `await opts.start(...)` **之后**才把状态置成 `running`；而 launcher
	 * 可以**立即返回**（脚本化、测试、或一次被门禁拒绝的运行）⇒
	 * 于是 `markFinished()` 先跑（状态回到 `idle`、退出码记下），
	 * `start()` 随后才把状态改回 `running` 并**把退出码清成 null** ⇒
	 * **一个已经结束的 run 在页面上永远显示「运行中」**。
	 *
	 * ⇒ 结束的事实先到，就不再把它覆盖回去。
	 */
	private finished = false;

	private cur: RunStatus = {
		state: "idle",
		mode: null,
		sessionId: null,
		startedAt: null,
		error: null,
		exitCode: null,
		endReason: null,
	};
	private hooks: RunHooks = {};
	/** Waiters for "the run has finished" (the plan queue's cells). */
	private idleWaiters: Array<() => void> = [];

	constructor(opts: SupervisorOptions) {
		this.opts = opts;
	}

	/** Current status (copy: callers must not mutate our state). */
	state(): RunStatus {
		return { ...this.cur };
	}

	/** True when a run is active enough to accept pause/resume/stop. */
	canControl(): boolean {
		return this.cur.state === "running" || this.cur.state === "paused" || this.cur.state === "stopping";
	}

	/**
	 * Start a run. Rejects when one is already active so the dashboard can show a
	 * clear conflict instead of silently replacing the running game.
	 *
	 * `knobs` are the run's settings from the page; they are forwarded to the
	 * launcher untouched (the launcher validates them — a second copy of the
	 * rules here would drift).
	 */
	async start(mode: RunMode, knobs?: RunKnobInput): Promise<void> {
		if (this.canControl() || this.cur.state === "starting") {
			throw new Error(`a run is already running (mode=${this.cur.mode})`);
		}
		this.finished = false;
		this.set({ state: "starting", mode, sessionId: null, startedAt: null, error: null, endReason: null });
		const hooks: RunHooks = {
			onStopped: (exitCode) => this.markFinished(exitCode),
		};
		try {
			await this.opts.start(mode, hooks, knobs);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.hooks = {};
			this.set({ state: "idle", mode: null, sessionId: null, startedAt: null, error: msg });
			throw e;
		}
		this.hooks = hooks;
		// The run may already have ended while `opts.start` was still running
		// (a launcher that returns at once). Then the ending is the truth and
		// this must not overwrite it — not the state, not the exit code.
		if (this.finished) return;
		// A new run must not inherit the previous one's ending (the queue reads
		// this after `waitForIdle`).
		this.set({ state: "running", startedAt: Date.now(), error: null, exitCode: null });
	}

	/**
	 * The full industry / cargo list, straight from the running game.
	 *
	 * Absent => no run is active (or the run does not expose the channel) ⇒ the
	 * caller says so; it never invents an empty list.
	 */
	async fullData(kind: "industries" | "cargo"): Promise<unknown> {
		if (!this.hooks.fullData) return null;
		return this.hooks.fullData(kind);
	}

	/** The route diagnosis (Issue #113): why a route is not moving. */
	async routeDiagnosis(job?: number): Promise<unknown> {
		if (!this.hooks.routeDiagnosis) return null;
		return this.hooks.routeDiagnosis(job);
	}

	/** Ask the run to stop. Completion is signalled via onStopped/markFinished. */
	async stop(): Promise<void> {
		if (!this.canControl()) throw new Error("no run to stop");
		if (this.cur.state === "stopping") return;
		this.set({ state: "stopping" });
		this.hooks.stop?.();
	}

	/**
	 * Pause the game + the decision cadence.
	 *
	 * Confirmed delivery (2026-12-22): the state only becomes `paused` when
	 * the run reports the rcon pause was delivered. A failed delivery throws
	 * and leaves the state untouched — the page must never claim "paused"
	 * over a world that is still running. Re-pressing Pause while already
	 * paused re-delivers (idempotent) instead of early-returning, so a first
	 * silent failure stays recoverable from the UI; `pausedBy` keeps its
	 * first writer either way.
	 */
	async pause(by: "dashboard" | "agent" = "dashboard"): Promise<void> {
		if (!this.canControl()) throw new Error("no run to pause");
		// 没有钩子 = run 还没接上控制通道（启动窗口期）：明确拒绝，而不是
		// 把"没钩子"当成"已投递"置 paused（2026-12-22 真机复现）。
		if (typeof this.hooks.pause !== "function") {
			throw new Error("pause is not available yet (the run is still starting)");
		}
		const delivered = await this.hooks.pause();
		if (delivered === false) throw new Error("pause command was not delivered to the game");
		if (this.cur.state === "paused") return; // 归因不覆盖（第一个让它停的才是原因）
		this.set({ state: "paused", pausedBy: by, pausedAt: Date.now() });
	}

	/** Resume. Same confirmed-delivery contract as pause(). */
	async resume(): Promise<void> {
		if (!this.canControl()) throw new Error("no run to resume");
		if (this.cur.state === "running") return;
		if (typeof this.hooks.resume !== "function") {
			throw new Error("resume is not available yet (the run is still starting)");
		}
		const delivered = await this.hooks.resume();
		if (delivered === false) throw new Error("resume command was not delivered to the game");
		this.set({ state: "running", pausedBy: null, pausedAt: null });
	}

	/**
	 * Wait until no run is active (the current run has finished).
	 *
	 * Why: a comparison runs several cells **in one process** (Issue #48), and
	 * only one run can be alive at a time — so the plan queue must be able to
	 * wait for the current cell to finish before starting the next one.
	 */
	waitForIdle(): Promise<void> {
		if (this.cur.state === "idle") return Promise.resolve();
		return new Promise((resolve) => this.idleWaiters.push(resolve));
	}

	/** The run reports its session id once known (for the dashboard link). */
	setSessionId(id: string | null): void {
		this.set({ sessionId: id });
	}

	/** The run has fully finished (also used by tests). */
	markFinished(exitCode: number | null = null): void {
		this.finished = true;
		this.hooks = {};
		this.set({
			state: "idle",
			mode: null,
			sessionId: null,
			startedAt: null,
			error: null,
			exitCode,
			pausedBy: null,
			pausedAt: null,
			endReason:
				exitCode === 3 ? "rate_limited" : exitCode === 1 ? "provider_failed" : exitCode === 0 ? "completed" : null,
		});
	}

	private set(patch: Partial<RunStatus>): void {
		this.cur = { ...this.cur, ...patch };
		this.opts.onStateChange?.(this.state());
		// A run that ended releases everyone waiting for the next cell.
		if (this.cur.state === "idle" && this.idleWaiters.length > 0) {
			const waiters = this.idleWaiters;
			this.idleWaiters = [];
			for (const w of waiters) w();
		}
	}
}
