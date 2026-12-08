/**
 * 「跑完了视界」的一局**不会**因为收尾时世界是暂停的就被作废。
 *
 * 现象（2026-12-08 真机，N1 的 seed 55 对）：control 臂跑完 400 游戏日视界、
 * 3 次决策、交付 1768，**却**被排除（`stopped (paused)`）⇒ 整对作废。
 *
 * 根因：两个事实被混成一个。
 *   ① **收尾时世界是暂停的**（`blockedByPause=true`）——而**节拍制度下这是常态**：
 *      决策节拍要求「模型思考时冻结世界」（SPEC §10.127）⇒ 最后一轮决策结束时
 *      世界**本来就**是冻结的 ⇒ agent 调 `set_pause` 只会得到一句
 *      "Game is already paused."（**空操作**）。
 *   ② **这一局被人停掉了**（结果没跑完）——这才是排除的理由。
 * 而 `metricExclusion` 把 ① 当成 ② ⇒ **跑完的局被作废** ⇒ 可用配对被白白消耗
 * （配额每局 0.8M token）。
 *
 * 规则：**排除的前提是「结果没跑完」**（`metricExclusion` 自己的注释就是这么写的：
 * 「先判『被人停/世界冻住』（**结果根本没跑完**）」）⇒ 跑完了视界的局，
 * 收尾时是不是暂停的**不影响它可比**。
 */

import { describe, expect, it } from "vitest";
import { metricExclusion } from "../../src/evolution/metrics.js";
import { classifyOutcome } from "../../src/evolution/outcome.js";
import type { GameMetric } from "../../src/evolution/metrics.js";

function row(over: Partial<GameMetric> = {}): GameMetric {
	return {
		deliveredRun: 1768,
		reachedHorizon: true,
		llmKind: "real",
		status: "completed",
		...over,
	} as GameMetric;
}

describe("跑完视界的局不会被「收尾时暂停」作废", () => {
	it("跑完视界 + 收尾时暂停 ⇒ **不排除**", () => {
		const m = row({ blockedByPause: true });
		expect(metricExclusion(m)).toBeNull();
	});

	it("没跑完视界 + 被人停掉 ⇒ **仍然排除**（前提没变）", () => {
		const m = row({ reachedHorizon: false, blockedByPause: true });
		expect(metricExclusion(m)?.id).toBe("stopped_paused");
	});

	it("结局分类同理：跑完视界 ⇒ 不是 paused_by_agent", () => {
		expect(classifyOutcome(row({ blockedByPause: true }))).not.toBe("paused_by_agent");
		// 没跑完 ⇒ 仍然是具名的「被人停掉」（不许悄悄改成别的名字）。
		expect(classifyOutcome(row({ reachedHorizon: false, blockedByPause: true }))).toBe("paused_by_agent");
	});

	it("世界冻住（没人按住）同理：跑完视界就不作废", () => {
		expect(metricExclusion(row({ worldFrozen: true }))).toBeNull();
		expect(metricExclusion(row({ reachedHorizon: false, worldFrozen: true }))?.id).toBe("world_frozen");
	});
});
