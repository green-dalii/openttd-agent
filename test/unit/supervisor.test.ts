/**
 * Unit tests — run supervisor (dashboard start/stop/pause/resume).
 *
 * 职责: 锁定运行状态机与"同一时刻至多一个运行"的约束
 *   （docs/AGENT-LOOP-AND-CONTROL.md §3）。
 * 禁止: 在此 spawn 真游戏进程（用注入的启动函数）。
 */

import { describe, expect, it, vi } from "vitest";
import { RunSupervisor } from "../../src/agent/supervisor.js";

/** A controllable fake run. */
function fakeRun() {
	let resolveDone: (() => void) | null = null;
	const hooks: { stop?: () => void; pause?: () => void; resume?: () => void } = {};
	return {
		hooks,
		pauseImpl: null as null | (() => boolean | void),
		resumeImpl: null as null | (() => boolean | void),
		paused: 0,
		resumed: 0,
		stopped: 0,
		done: new Promise<void>((r) => (resolveDone = r)),
		finish: () => resolveDone?.(),
	};
}

function supervisor(run = fakeRun()) {
	const started: string[] = [];
	const states: string[] = [];
	const sup = new RunSupervisor({
		onStateChange: (s) => states.push(s.state),
		start: async (mode, hooks) => {
			started.push(mode);
			// Ask to stop; completion is signalled later by the run itself
			// (a real stop drains the game, closes sockets, finalizes the session).
			hooks.stop = () => {
				run.stopped++;
			};
			hooks.pause = () => {
				if (run.pauseImpl) return run.pauseImpl();
				run.paused++;
			};
			hooks.resume = () => {
				if (run.resumeImpl) return run.resumeImpl();
				run.resumed++;
			};
			run.hooks.stop = hooks.stop;
			run.hooks.pause = hooks.pause;
			run.hooks.resume = hooks.resume;
		},
	});
	return { sup, run, started, states };
}

describe("run supervisor", () => {
	it("starts idle with no session", () => {
		const { sup } = supervisor();
		const s = sup.state();
		expect(s.state).toBe("idle");
		expect(s.sessionId).toBeNull();
	});

	it("start() moves idle -> running and records the mode", async () => {
		const { sup, started } = supervisor();
		await sup.start("agent");
		expect(started).toEqual(["agent"]);
		const s = sup.state();
		expect(s.state).toBe("running");
		expect(s.mode).toBe("agent");
		expect(s.startedAt).toBeGreaterThan(0);
	});

	it("refuses a second start while a run is active (one run at a time)", async () => {
		const { sup, started } = supervisor();
		await sup.start("agent");
		await expect(sup.start("watch")).rejects.toThrow(/already running/i);
		// and it did not start anything new
		expect(started).toEqual(["agent"]);
	});

	it("stop() asks the run to stop and does not claim it finished immediately", async () => {
		const { sup, run } = supervisor();
		await sup.start("agent");
		await sup.stop();
		expect(run.stopped).toBe(1);
		// stopping is in-flight until the run reports completion
		expect(sup.state().state).toBe("stopping");
		sup.markFinished();
		expect(sup.state().state).toBe("idle");
	});

	it("pause/resume delegate to the running run and are reflected in state", async () => {
		const { sup, run } = supervisor();
		await sup.start("agent");
		await sup.pause();
		expect(run.paused).toBe(1);
		expect(sup.state().state).toBe("paused");
		await sup.resume();
		expect(run.resumed).toBe(1);
		expect(sup.state().state).toBe("running");
	});

	it("rejects pause/resume/stop when nothing is running", async () => {
		const { sup } = supervisor();
		await expect(sup.pause()).rejects.toThrow(/no run/i);
		await expect(sup.resume()).rejects.toThrow(/no run/i);
		await expect(sup.stop()).rejects.toThrow(/no run/i);
	});

	it("run 还没接上控制钩子时 pause 明确拒绝（启动窗口期不许假装已暂停）", async () => {
		// 启动函数没给 hooks.pause（真机上 onReady 在游戏连上后才触发）：
		// 以前把"没钩子"当成"已投递"直接置 paused —— 页面显示已停、世界在跑。
		const sup = new RunSupervisor({
			start: async (_mode, hooks) => {
				hooks.stop = () => undefined;
			},
		});
		await sup.start("agent");
		await expect(sup.pause()).rejects.toThrow(/not available yet/i);
		expect(sup.state().state).toBe("running");
	});

	it("pause 未投递到游戏时拒绝置 paused（页面不许声称已暂停而世界在跑）", async () => {
		const { sup, run } = supervisor();
		await sup.start("agent");
		// 假 run 的 pause 返回 false = rcon 没送达（2026-12-22 真机：页面按了
		// Pause 显示已暂停、世界却一直在跑，因为状态是"假设投递成功"置的）。
		run.pauseImpl = () => false;
		await expect(sup.pause()).rejects.toThrow(/not delivered/i);
		expect(sup.state().state).toBe("running");
		expect(sup.state().pausedBy ?? null).toBeNull();
	});

	it("已 paused 时再按 Pause 会重新投递（确认式：第一次失败后可再试）", async () => {
		const { sup, run } = supervisor();
		await sup.start("agent");
		await sup.pause();
		expect(run.paused).toBe(1);
		await sup.pause();
		// 重新投递而非早退：rcon 首次静默失败时，页面再按一次必须真去送。
		expect(run.paused).toBe(2);
		expect(sup.state().state).toBe("paused");
	});

	it("resume 未投递时保持 paused（不假装恢复）", async () => {
		const { sup, run } = supervisor();
		await sup.start("agent");
		await sup.pause();
		run.resumeImpl = () => false;
		await expect(sup.resume()).rejects.toThrow(/not delivered/i);
		expect(sup.state().state).toBe("paused");
	});

	it("终局原因按 exitCode 记成 endReason（页面据此说清这局为何停）", async () => {
		const { sup } = supervisor();
		await sup.start("agent");
		sup.markFinished(3);
		expect(sup.state().endReason).toBe("rate_limited");
		await sup.start("agent");
		expect(sup.state().endReason).toBeNull();
		sup.markFinished(1);
		expect(sup.state().endReason).toBe("provider_failed");
	});

	it("pause is a no-op when already paused (not an error)", async () => {
		const { sup, run } = supervisor();
		await sup.start("agent");
		await sup.pause();
		await expect(sup.pause()).resolves.toBeUndefined();
		// 确认式投递：第二次按 Pause 重新送达一次（幂等 rcon，无害），不再早退。
		expect(run.paused).toBe(2);
	});

	it("emits state changes so the dashboard can react", async () => {
		const { sup, states } = supervisor();
		await sup.start("watch");
		await sup.pause();
		await sup.resume();
		sup.markFinished();
		// 'starting' is emitted too so a slow boot is visible in the UI.
		expect(states).toEqual(["starting", "running", "paused", "running", "idle"]);
	});

	it("records an error when the run fails to start", async () => {
		const sup = new RunSupervisor({
			start: async () => {
				throw new Error("preflight refused: no LLM configured");
			},
		});
		await expect(sup.start("agent")).rejects.toThrow(/refused/);
		const s = sup.state();
		expect(s.state).toBe("idle");
		expect(s.error).toMatch(/refused/);
	});

	it("exposes the session id once the run reports it", async () => {
		const { sup } = supervisor();
		await sup.start("agent");
		sup.setSessionId("20260911-160000-seed7");
		expect(sup.state().sessionId).toBe("20260911-160000-seed7");
	});

	it("survives a run that ends on its own", async () => {
		const { sup } = supervisor();
		await sup.start("agent");
		sup.markFinished();
		expect(sup.state().state).toBe("idle");
		// and a new run can start afterwards
		await sup.start("watch");
		expect(sup.state().state).toBe("running");
	});

	it("tells the caller the current mode is the only one that can be controlled", async () => {
		const onStart = vi.fn();
		const sup = new RunSupervisor({
			start: async (mode, hooks) => {
				onStart(mode);
				void hooks;
			},
		});
		await sup.start("watch");
		expect(sup.canControl()).toBe(true);
		sup.markFinished();
		expect(sup.canControl()).toBe(false);
	});
});

/**
 * 暂停**归因**（2026-09-23 真实事故）。
 *
 * 一个长跑的最后一次决策就是 `set_pause`：游戏冻结、循环 5 小时没再跑过，
 * 而页面只写 `paused`。owner 按 Pause 时状态早已是 paused——"为什么停了"无从判断。
 * 因此"谁让它停的"必须是一个**独立且不被后到者覆盖**的事实：第一个让它停的人才是原因。
 */
describe("暂停归因", () => {
	async function started() {
		const hooks: { pause?: () => void; resume?: () => void } = {};
		const sup = new RunSupervisor({
			start: async (_mode, h) => {
				// 已启动的 run 必须给出控制钩子（没有钩子时 pause 是明确拒绝，
				// 见上面的 startup-window 用例）——这里给真实空实现。
				h.pause = () => undefined;
				h.resume = () => undefined;
				hooks.pause = h.pause;
				hooks.resume = h.resume;
			},
		});
		await sup.start("agent");
		return { sup, hooks };
	}

	it("页面按的 → pausedBy = dashboard", async () => {
		const { sup } = await started();
		await sup.pause();
		expect(sup.state().state).toBe("paused");
		expect(sup.state().pausedBy).toBe("dashboard");
		expect(typeof sup.state().pausedAt).toBe("number");
	});

	it("agent 自己停的 → pausedBy = agent", async () => {
		const { sup } = await started();
		await sup.pause("agent");
		expect(sup.state().pausedBy).toBe("agent");
	});

	it("**后到的暂停不覆盖归因**（第一个让它停的才是原因）", async () => {
		const { sup } = await started();
		await sup.pause("agent");
		await sup.pause("dashboard"); // owner 后来按了 Pause
		expect(sup.state().pausedBy).toBe("agent");
	});

	it("恢复后归因清空（下一次暂停由新原因决定）", async () => {
		const { sup } = await started();
		await sup.pause("agent");
		await sup.resume();
		expect(sup.state().pausedBy).toBeNull();
		expect(sup.state().pausedAt).toBeNull();
		await sup.pause("dashboard");
		expect(sup.state().pausedBy).toBe("dashboard");
	});
});
