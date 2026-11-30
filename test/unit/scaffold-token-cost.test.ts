/**
 * Unit tests — PR-1: the scaffold must not make the model read the world twice.
 *
 * 背景（2026-11-30，N1 的账单）：每次决策的请求里有**两份同样的世界**
 * ——决策上下文的规范投影（实测 9.3k 字符）与 transcript 里 observe() 的结果
 * （实测 8.9k 字符）⇒ 而 observe() 的结果**永久留在 transcript** ⇒
 * 11–17 次决策 ⇒ 每次请求 87–108k token。
 *
 * 两条修复，各自有守卫：
 *   ① 决策提示里的事实用**紧凑 JSON**（实测 pretty-print 膨胀 59%）；
 *   ② transcript 里**旧的工具结果**只留一句结论（当前决策的工具结果留原文）——
 *      模型的"我做了什么"已经在决策上下文的 `sinceLastDecision` 里。
 *
 * 两条都必须**信息无损**：事实一个不少，模型仍能看见自己这一轮在做什么。
 */

import { describe, expect, it } from "vitest";
import { estimateTokens } from "@earendil-works/pi-agent-core";
import { buildDecisionFactsBlock } from "../../src/agent/decision-prompt.js";
import { pruneStaleWorldDumps } from "../../src/agent/context.js";

describe("PR-1 ① 决策提示里的事实是紧凑 JSON", () => {
	const context = {
		trigger: "start" as const,
		now: { date: "1950-01-15", companies: [{ id: 0, name: "Agent Bot", money: "280916" }] },
		towns: [
			{ id: 1, name: "Aiden", population: 1200, x: 100, y: 200 },
			{ id: 2, name: "Bode", population: 800, x: 300, y: 400 },
		],
	};

	it("事实块里没有换行（pretty-print 是纯开销）", () => {
		const block = buildDecisionFactsBlock(context);
		expect(block, "事实块被 pretty-print 了").not.toContain("\n");
	});

	it("内容与上下文完全一致（紧凑化不许丢事实）", () => {
		const block = buildDecisionFactsBlock(context);
		expect(JSON.parse(block)).toEqual(JSON.parse(JSON.stringify(context)));
	});

	it("比 pretty-print 明显更短", () => {
		const block = buildDecisionFactsBlock(context);
		const pretty = JSON.stringify(context, null, 1);
		expect(block.length).toBeLessThan(pretty.length);
	});
});

describe("PR-1 ② transcript 里旧的工具结果只留一句结论", () => {
	// The real shape: a toolResult's content is an array of content blocks
	// (pi-ai `ToolResultMessage`), and the provider requires every tool_use to
	// keep its tool_result => the result may be shortened, never dropped.
	const toolResult = (text: string) =>
		({
			role: "toolResult",
			toolCallId: "c1",
			toolName: "observe",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 0,
		}) as never;
	const assistant = (text: string) => ({ role: "assistant", content: text }) as never;
	const user = (text: string) => ({ role: "user", content: text }) as never;
	const DECISION = (trigger: string) => user(`Decision point (trigger: ${trigger}).`);

	it("当前决策的工具结果留原文（模型还要看得见它刚做的事）", () => {
		const msgs = [
			DECISION("start"),
			assistant("planning"),
			toolResult("date=1950-01-15 towns=[...]"),
		];
		const out = pruneStaleWorldDumps(msgs);
		expect(JSON.stringify(out)).toContain("towns=[...]");
	});

	it("更早的工具结果换成一句结论（不再永久占着 transcript）", () => {
		const msgs = [
			DECISION("start"),
			assistant("planning"),
			// A real observation dump is thousands of characters (measured 8.9k).
			toolResult(`OLD-OBSERVATION-PAYLOAD date=1950-01-15 ${"x".repeat(3000)}`),
			DECISION("phase_change"),
			assistant("planning again"),
			toolResult(`NEW-OBSERVATION-PAYLOAD ${"y".repeat(3000)}`),
		];
		const out = pruneStaleWorldDumps(msgs);
		const text = JSON.stringify(out);
		expect(text, "旧工具结果还在").not.toContain("OLD-OBSERVATION-PAYLOAD");
		expect(text, "新工具结果被误删了").toContain("NEW-OBSERVATION-PAYLOAD");
		expect(text, "旧结果没有留下结论").toContain("observe");
	});

	it("工具调用的记录留在 assistant 消息里（模型的行动不能被删）", () => {
		const msgs = [
			DECISION("start"),
			{ role: "assistant", content: "planning", toolCalls: [{ id: "c1", name: "observe" }] } as never,
			toolResult("OLD-PAYLOAD"),
			DECISION("phase_change"),
			assistant("planning again"),
		];
		const out = pruneStaleWorldDumps(msgs);
		expect(JSON.stringify(out)).toContain("observe");
	});

	it("别的工具的结果不动（模型故意要的全量不是冗余）", () => {
		const msgs = [
			DECISION("start"),
			assistant("planning"),
			{
				role: "toolResult",
				toolCallId: "c2",
				toolName: "get_industries",
				content: [{ type: "text", text: "50 industries on the map: [...]" }],
				isError: false,
				timestamp: 0,
			} as never,
			DECISION("phase_change"),
			assistant("planning again"),
		];
		const out = pruneStaleWorldDumps(msgs);
		expect(JSON.stringify(out)).toContain("50 industries on the map");
	});

	it("旧决策提示里的世界副本被删掉（当前提示里已经有新的）", () => {
		const facts = {
			trigger: "phase_change",
			now: { date: "1950-02-01", companies: [] },
			sinceLastDecision: { actions: [{ tool: "build_bus_route", ok: true }] },
			towns: [{ id: 1, name: "Aiden", population: 1200, x: 10, y: 20 }],
			cargo: { totals: [{ label: "COAL", produced: 100 }] },
		};
		const oldPrompt = {
			role: "user",
			content:
				`Decision point (trigger: phase_change).\n` +
				`Facts, nothing else is implied by their order:\n` +
				`${JSON.stringify(facts)}\n\n` +
				`After using any tools you need, state your decision as JSON with these keys:\n{...}`,
		} as never;
		const msgs = [oldPrompt, DECISION("start"), assistant("planning")];
		const out = pruneStaleWorldDumps(msgs);
		const text = JSON.stringify(out);
		expect(text, "旧提示里还留着城镇（过时的事实）").not.toContain("Aiden");
		expect(text, "旧提示里还留着货种（过时的事实）").not.toContain("COAL");
		expect(text, "旧决策的行动被删了（不该删）").toContain("build_bus_route");
	});

	it("当前决策的提示一个字都不动", () => {
		const facts = { trigger: "start", towns: [{ id: 1, name: "Aiden" }] };
		const prompt = {
			role: "user",
			content:
				`Decision point (trigger: start).\n` +
				`Facts, nothing else is implied by their order:\n` +
				`${JSON.stringify(facts)}\n\n` +
				`After using any tools you need, state your decision as JSON with these keys:\n{...}`,
		} as never;
		const out = pruneStaleWorldDumps([prompt]);
		expect(out[0]).toEqual(prompt);
	});

	it("没有旧工具结果时不动任何东西", () => {
		const msgs = [DECISION("start"), assistant("planning")];
		expect(pruneStaleWorldDumps(msgs)).toEqual(msgs);
	});

	it("结论比原文短得多（这才是省下来的 token）", () => {
		const big = "x".repeat(20_000);
		const msgs = [
			DECISION("start"),
			assistant("planning"),
			toolResult(big),
			DECISION("phase_change"),
			assistant("planning again"),
			toolResult("small"),
		];
		const before = msgs.reduce((n, m) => n + estimateTokens(m), 0);
		const after = pruneStaleWorldDumps(msgs).reduce((n, m) => n + estimateTokens(m), 0);
		expect(after).toBeLessThan(before / 4);
	});
});
