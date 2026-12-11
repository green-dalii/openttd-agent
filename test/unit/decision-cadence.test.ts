/**
 * Unit tests — the decision cadence: the framework asks the model on a
 * **fixed game-time beat**, and the world stands still while the model thinks.
 *
 * 为什么（2026-12-01 真机标定 /tmp/calib2 的发现）：
 *   一次决策 = 4–7 分钟墙钟，而世界照跑 ⇒ **一次决策吃掉 150–280 个游戏日**。
 *   于是：
 *     - 400 游戏日的视界里只塞得下 2–4 次决策（动作预算 12 根本用不完）；
 *     - 两臂的**窗口不一样**（711 天 vs 400 天）⇒ 「每游戏日」的分母不同
 *       ⇒ 读数不可比 ⇒ 标定出来的阈值没有意义。
 *   根因：**游戏速度是实验里的隐藏变量**。它由"模型想了多久"决定，
 *   而模型的思考时间**正是被测量���东西**（工具预算、记忆、提示词）。
 *
 * 契约（两条，缺一不可）：
 *   ① **节拍**：两次决策之间至少隔 N 个游戏日（`minGameDaysBetweenDecisions`）。
 *      没有它，事件/阶段变化会在上一次决策后**立刻**触发下一次 ⇒ 两臂的
 *      决策日期不同 ⇒ 世界的阶段也不同 ⇒ 读数仍然不可比。
 *   ② **冻结**：模型思考期间世界不动（已验证的 pause/unpause，SPEC §10.59）。
 *      没有它，一次决策就把世界推过好几个月 ⇒ 节拍形同虚设。
 *
 * 两条都由**旋钮**控制：`LLM_DECISION_CADENCE_DAYS`（0 = 关，保持旧行为）。
 * 开了节拍就必须开冻结 —— 没有冻结的节拍是**假的**（那只是把不可比藏起来）。
 */

import { describe, expect, it } from "vitest";
import { DecisionScheduler } from "../../src/agent/scheduler.js";
import { resolveScaffoldKnobs } from "../../src/agent/scaffold-knobs.js";
import { parseArgs } from "../../src/cli/run.js";
import { metricExclusion } from "../../src/evolution/metrics.js";
import type { GameMetric } from "../../src/types.js";

describe("决策节拍（D152）", () => {
	it("节拍没到就不问，哪怕事件已经排队（否则两臂的决策日期不同）", () => {
		const s = new DecisionScheduler({ minGameDaysBetweenDecisions: 30 });
		s.request("start");
		// 第一次决策永远立刻发生（世界还没开始走）。
		expect(s.take(1_000, 0)?.trigger).toBe("start");
		// 事件来了，但只过了 10 个游戏日 ⇒ 不问（墙钟节流已过 ⇒ 拦它的是节拍）。
		s.request("phase_change");
		expect(s.take(20_000, 10)).toBeNull();
		expect(s.take(21_000, 29)).toBeNull();
		// 过了 30 个游戏日 ⇒ 问。
		expect(s.take(22_000, 30)?.trigger).toBe("phase_change");
	});

	it("节拍是**两次决策之间**的间隔，不是绝对日期", () => {
		const s = new DecisionScheduler({ minGameDaysBetweenDecisions: 30 });
		s.request("start");
		s.take(1_000, 100);
		s.request("interval");
		expect(s.take(20_000, 120)).toBeNull();
		expect(s.take(21_000, 130)?.trigger).toBe("interval");
	});

	it("节拍关掉时行为不变（默认 0 = 旧行为）", () => {
		const s = new DecisionScheduler();
		s.request("start");
		s.take(1_000, 0);
		s.request("phase_change");
		expect(s.take(20_000, 1)?.trigger).toBe("phase_change");
	});

	it("环境变量能改，非法值报错", () => {
		expect(resolveScaffoldKnobs({}).cadenceDays).toBe(0);
		expect(resolveScaffoldKnobs({ LLM_DECISION_CADENCE_DAYS: "30" }).cadenceDays).toBe(30);
		expect(() => resolveScaffoldKnobs({ LLM_DECISION_CADENCE_DAYS: "-1" })).toThrow(/non-negative integer/);
		expect(() => resolveScaffoldKnobs({ LLM_DECISION_CADENCE_DAYS: "abc" })).toThrow(/non-negative integer/);
	});

	it("CLI 旗标能解析（声明了就要能用）", () => {
		expect(parseArgs(["--agent", "--decision-cadence-days", "30"]).decisionCadenceDays).toBe(30);
		expect(() => parseArgs(["--agent", "--decision-cadence-days", "abc"])).toThrow(/integer/);
	});

	it("节拍没生效的局不可比（冻结没成功 ⇒ 窗口不是 manifest 说的那个）", () => {
		const base = {
			deliveredRun: 10,
			llmKind: "real",
			status: "finished",
			reachedHorizon: true,
			decisions: 3,
			manifest: { cadenceDays: 30 },
		};
		// 冻结一次都没成功 ⇒ 世界在模型思考时照跑 ⇒ 窗口是假的。
		expect(
			metricExclusion({
				...base,
				freeze: { confirmed: 0, unconfirmed: 3, failures: 0, watchdogTrips: 0, maxHoldMs: 0 },
			} as unknown as GameMetric),
		).toMatchObject({ id: "cadence_not_honoured" });
		// 冻结成功过，但少于决策数 ⇒ 有一部分决策没冻住 ⇒ 窗口漂了。
		expect(
			metricExclusion({
				...base,
				freeze: { confirmed: 2, unconfirmed: 1, failures: 0, watchdogTrips: 0, maxHoldMs: 0 },
			} as unknown as GameMetric),
		).toMatchObject({ id: "cadence_not_honoured" });
		// 每次决策都冻住了 ⇒ 窗口就是声明的那个 ⇒ 不排除。
		expect(
			metricExclusion({
				...base,
				freeze: { confirmed: 3, unconfirmed: 0, failures: 0, watchdogTrips: 0, maxHoldMs: 0 },
			} as unknown as GameMetric),
		).toBeNull();
		// **看门狗触发** ⇒ 冻结被提前解除 ⇒ 世界在模型思考时又动了 ⇒
		// 下一次决策的日期会提前 ⇒ 两臂的日期对不齐 ⇒ 同样不可比。
		expect(
			metricExclusion({
				...base,
				freeze: { confirmed: 3, unconfirmed: 0, failures: 0, watchdogTrips: 1, maxHoldMs: 900000 },
			} as unknown as GameMetric),
		).toMatchObject({ id: "cadence_not_honoured" });
		// 没开节拍的局不受这条约束（旧数据照旧）。
		expect(
			metricExclusion({
				...base,
				manifest: { cadenceDays: 0 },
				freeze: { confirmed: 0, unconfirmed: 3, failures: 0, watchdogTrips: 0, maxHoldMs: 0 },
			} as unknown as GameMetric),
		).toBeNull();
	});
});
