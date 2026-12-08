/**
 * Unit tests — the run manifest and the outcome taxonomy (D3b / S8, S9).
 *
 * 职责: 锁定两件事——① 每一局都能说清"它是什么"（模型实际是谁、脚手架是哪一份、
 * 旋钮是多少）；② 0 分的局必须带**成因**，不能只有一个数字。
 * 事实来源: docs/SCAFFOLD-CONTRACT.md §4 的 S8/S9；口径见 SPEC.md §10.119。
 * 禁止: 在此断言任何评价性文案。
 */

import { describe, expect, it } from "vitest";
import { classifyOutcome } from "../../src/evolution/outcome.js";
import { metricExclusion } from "../../src/evolution/metrics.js";
import { scaffoldHash } from "../../src/agent/scaffold-fingerprint.js";
import { resolveScaffoldKnobs } from "../../src/agent/scaffold-knobs.js";

function row(over: Record<string, unknown> = {}) {
	return {
		deliveredRun: 0,
		constructionDone: true,
		toolCalls: 4,
		toolFailures: 0,
		gsErrors: 0,
		reachedHorizon: true,
		blockedByPause: false,
		worldFrozen: false,
		...over,
	} as never;
}

describe("报告里的排除原因也点名上限（P4 验收：单列，不并进 horizon）", () => {
	it("token 上限 → \"token cap reached\"", () => {
		const row = { reachedHorizon: false, llmKind: "real", status: "aborted", deliveredRun: 0, totalTokens: 9354, manifest: { tokenLimit: 6000 } };
		expect(metricExclusion(row as never)).toMatchObject({ id: "token_cap" });
	});

	it("没有上限时仍是 \"horizon not reached\"（行为不变）", () => {
		const row = { reachedHorizon: false, llmKind: "real", status: "aborted", deliveredRun: 0, totalTokens: 9354, manifest: {} };
		expect(metricExclusion(row as never)).toMatchObject({ id: "horizon_not_reached" });
	});
});

describe("classifyOutcome：花超了也是具名成因（P4 / #27）", () => {
	const capped = (over: Record<string, unknown> = {}) =>
		row({ deliveredRun: 0, reachedHorizon: false, totalTokens: 12_000, costTotal: 0, ...over });

	it("token 到上限 → token_cap（不是 wall_clock_cap）", () => {
		// A capped run did not reach the horizon, but "the clock ran out" would be
		// a false reason: the clock was fine, the budget was not.
		expect(classifyOutcome(capped({ manifest: { tokenLimit: 12_000, costLimit: null } }))).toBe("token_cap");
	});

	it("费用到上限 → cost_cap，但只在有价目表时", () => {
		expect(
			classifyOutcome(capped({ totalTokens: 10, costTotal: 3, costKnown: true, manifest: { tokenLimit: null, costLimit: 3 } })),
		).toBe("cost_cap");
		// Unpriced: cost 0 proves nothing, so the cap cannot be the named reason.
		expect(
			classifyOutcome(capped({ totalTokens: 10, costTotal: 0, costKnown: false, manifest: { tokenLimit: null, costLimit: 3 } })),
		).toBe("wall_clock_cap");
	});

	it("达到 horizon 的局不受上限影响（成绩有效）", () => {
		expect(
			classifyOutcome(row({ deliveredRun: 5, reachedHorizon: true, totalTokens: 10 ** 6, manifest: { tokenLimit: 100 } })),
		).toBe("delivered");
	});

	it("人为停止仍然优先于上限", () => {
		expect(classifyOutcome(capped({ blockedByPause: true, manifest: { tokenLimit: 1 } }))).toBe("paused_by_agent");
	});

	it("没设上限时行为不变", () => {
		expect(classifyOutcome(capped({ totalTokens: 10 ** 6 }))).toBe("wall_clock_cap");
	});
});

describe("classifyOutcome（0 分也要有成因）", () => {
	it("交付了东西 → delivered", () => {
		expect(classifyOutcome(row({ deliveredRun: 120 }))).toBe("delivered");
	});

	it("建成但一单没送 → delivered_nothing（与「没建成」不同）", () => {
		expect(classifyOutcome(row({ deliveredRun: 0, constructionDone: true }))).toBe("delivered_nothing");
	});

	it("没建成线 → no_construction", () => {
		expect(classifyOutcome(row({ deliveredRun: 0, constructionDone: false }))).toBe("no_construction");
	});

	it("工具全被拒 → refused", () => {
		expect(classifyOutcome(row({ deliveredRun: 0, toolCalls: 5, toolFailures: 5 }))).toBe("refused");
	});

	it("agent 自己按了暂停 → paused_by_agent（不是“没学会”）", () => {
		// **没跑到视界**才是「被人停掉」的前提（2026-12-08）：节拍制度下最后一轮
		// 决策结束时世界**本来就是冻结的** ⇒ 跑完了视界的局收尾时也是冻结的，
		// 但那一局**没有**被人停掉（见 pause-does-not-void-completed-runs）。
		expect(classifyOutcome(row({ deliveredRun: 0, reachedHorizon: false, blockedByPause: true }))).toBe("paused_by_agent");
	});

	it("世界冻住 → world_frozen", () => {
		expect(classifyOutcome(row({ deliveredRun: 0, reachedHorizon: false, worldFrozen: true }))).toBe("world_frozen");
	});

	it("墙钟到点 → wall_clock_cap", () => {
		expect(classifyOutcome(row({ deliveredRun: 0, reachedHorizon: false }))).toBe("wall_clock_cap");
	});

	it("读数缺失 → unknown（不猜）", () => {
		expect(classifyOutcome(row({ deliveredRun: null, constructionDone: null }))).toBe("unknown");
	});

	it("成因有优先级：暂停比“没建成”更具体", () => {
		expect(
			classifyOutcome(row({ deliveredRun: 0, constructionDone: false, reachedHorizon: false, blockedByPause: true })),
		).toBe("paused_by_agent");
	});
});

describe("scaffoldHash（脚手架指纹）", () => {
	const tools = [
		{ name: "observe", description: "read the world", parameters: { type: "object", properties: {} } },
		{ name: "build_bus_route", description: "build a line", parameters: { type: "object", properties: { a: { type: "number" } } } },
	];

	it("同样的提示词与工具 → 同一个指纹", () => {
		expect(scaffoldHash("prompt", tools)).toBe(scaffoldHash("prompt", tools));
	});

	it("工具集变了 → 指纹变了（否则两局可能不是同一套脚手架）", () => {
		expect(scaffoldHash("prompt", tools)).not.toBe(scaffoldHash("prompt", tools.slice(0, 1)));
	});

	it("工具描述变了 → 指纹变了", () => {
		const changed = [{ ...tools[0]!, description: "read the world (v2)" }, tools[1]!];
		expect(scaffoldHash("prompt", tools)).not.toBe(scaffoldHash("prompt", changed));
	});

	it("提示词变了 → 指纹变了", () => {
		expect(scaffoldHash("prompt", tools)).not.toBe(scaffoldHash("prompt v2", tools));
	});

	it("工具顺序变了 → 指纹也变（顺序是契约的一部分）", () => {
		expect(scaffoldHash("prompt", tools)).not.toBe(scaffoldHash("prompt", [...tools].reverse()));
	});
});

/**
 * D4 / S6：这三个旋钮以前在代码里写死（thinking 永远 "off"、工具预算永远是 12、
 * provider 只能走环境变量）。基准评测必须能把它们当变量扫描。
 */
describe("旋钮解析（D4/S6）", () => {
	it("thinking 档位从配置解析，缺省 off", () => {
		expect(resolveScaffoldKnobs({}).thinkingLevel).toBe("off");
		expect(resolveScaffoldKnobs({ LLM_THINKING: "low" }).thinkingLevel).toBe("low");
		expect(resolveScaffoldKnobs({ LLM_THINKING: "high" }).thinkingLevel).toBe("high");
	});

	it("非法 thinking 值直接报错（不静默回退）", () => {
		expect(() => resolveScaffoldKnobs({ LLM_THINKING: "ultra" })).toThrow(/LLM_THINKING/);
	});

	it("工具预算从配置解析，缺省 24（E1 实测值）；必须为正整数", () => {
		expect(resolveScaffoldKnobs({}).toolBudget).toBe(24);
		expect(resolveScaffoldKnobs({ LLM_TOOL_BUDGET: "20" }).toolBudget).toBe(20);
		expect(() => resolveScaffoldKnobs({ LLM_TOOL_BUDGET: "0" })).toThrow(/LLM_TOOL_BUDGET/);
		expect(() => resolveScaffoldKnobs({ LLM_TOOL_BUDGET: "abc" })).toThrow(/LLM_TOOL_BUDGET/);
	});
});
