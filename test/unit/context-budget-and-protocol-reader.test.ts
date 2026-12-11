/**
 * Unit tests — the context window's three rules, and the protocol reader.
 *
 * 职责: 钉住两处**曾经完全没有测试**的地方（2026-12-11 全面审计）：
 *   ① `src/agent/context.ts` 的 `trimToTokenBudget` 与 `windowAtDecisionBoundary`
 *      —— AGENTS 铁律「上下文预算只能削历史，不能削当前进行中的决策；切点必须落在
 *      决策边界，不能拆开 tool_use 与 tool_result」**正是这两个函数的实现**，
 *      而它们**从未被任何测试 import 过** ⇒ 一条规则改了，没有任何测试会红。
 *   ② `src/game/admin-protocol.ts` 的 `ByteReader` —— 协议层按 AGENTS 铁律 4
 *      「改动协议层必须有对应 unit 测试锁定」。
 *
 * 为什么值得补：这两处的错误**不会让程序崩**，只会让**发给模型的请求**变成
 * provider 拒绝的形状（孤立的 tool_result）或丢掉当前决策 ⇒ 症状是「agent
 * 突然不动了」，极难归因。
 */

import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { trimToTokenBudget, windowAtDecisionBoundary } from "../../src/agent/context.js";
import { ByteReader } from "../../src/game/admin-protocol.js";

/** One decision: a user prompt, then n (tool_use + tool_result) pairs. */
function decision(prompt: string, n: number, filler = 40): AgentMessage[] {
	const out: AgentMessage[] = [{ role: "user", content: prompt } as AgentMessage];
	for (let i = 0; i < n; i++) {
		out.push({
			role: "assistant",
			content: [{ type: "toolCall", id: `call_${i}`, name: "observe", arguments: {} }],
		} as unknown as AgentMessage);
		out.push({
			role: "toolResult",
			toolCallId: `call_${i}`,
			toolName: "observe",
			content: [{ type: "text", text: "x".repeat(filler) }],
			isError: false,
		} as unknown as AgentMessage);
	}
	return out;
}

const roles = (ms: AgentMessage[]): string[] => ms.map((m) => String((m as { role?: unknown }).role));

describe("上下文裁剪的三条硬规则（AGENTS：不能削当前决策、不能拆开 tool_use/tool_result）", () => {
	it("切点落在 user 消息上（决策边界）—— 窗口不以 assistant 或 toolResult 开头", () => {
		const msgs = decision("first decision", 2);
		msgs.push(...decision("second decision", 2));
		const kept = trimToTokenBudget(msgs, 10_000);
		expect(roles(kept)[0]).toBe("user");
	});

	it("当前这一次决策必须看得见（哪怕它自己就超预算）", () => {
		const msgs = decision("old decision", 2);
		msgs.push(...decision("the current decision", 1, 4000));
		// A budget so small that only the last message fits.
		const kept = trimToTokenBudget(msgs, 1);
		expect(kept.length).toBeGreaterThan(0);
		expect(roles(kept)).toContain("user");
		// The last user message (the current decision) is still there.
		const lastUser = kept.filter((m) => String((m as { role?: unknown }).role) === "user").pop();
		expect(lastUser).toBeDefined();
		expect(JSON.stringify(lastUser)).toContain("the current decision");
	});

	it("不能以孤立的 toolResult 开头（它的 tool_use 已被丢掉 ⇒ provider 会拒绝）", () => {
		const msgs = decision("first", 3);
		msgs.push(...decision("second", 1));
		for (const budget of [50, 200, 1000, 5000]) {
			const kept = trimToTokenBudget(msgs, budget);
			expect(roles(kept)[0], `预算 ${budget} 时窗口以 ${roles(kept)[0]} 开头`).toBe("user");
		}
	});

	it("预算不够大时原样返回（不裁）", () => {
		const msgs = decision("only one", 1);
		expect(trimToTokenBudget(msgs, 0).length).toBe(msgs.length);
		expect(trimToTokenBudget(msgs, -1).length).toBe(msgs.length);
		expect(trimToTokenBudget(msgs, Number.NaN).length).toBe(msgs.length);
	});

	it("窗口落在决策边界上：保留的窗口从一条 user 消息开始", () => {
		const msgs = decision("first", 2);
		msgs.push(...decision("second", 2));
		const kept = windowAtDecisionBoundary(msgs, 3);
		expect(roles(kept)[0]).toBe("user");
		// It may keep more than asked, but never less: the decision's own
		// prompt and its trail stay together.
		expect(kept.length).toBeGreaterThanOrEqual(3);
	});

	it("keepRecent <= 0 或窗口够大时原样返回", () => {
		const msgs = decision("only one", 1);
		expect(windowAtDecisionBoundary(msgs, 0)).toBe(msgs);
		expect(windowAtDecisionBoundary(msgs, 100)).toBe(msgs);
	});
});

describe("ByteReader：协议层的读取器（AGENTS 铁律 4：协议层要有单测锁定）", () => {
	it("按字节顺序读出各字段（小端：低字节在前）", () => {
		const r = new ByteReader(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
		expect(r.uint8()).toBe(0x01);
		expect(r.uint8()).toBe(0x02);
		expect(r.uint16()).toBe(0x0403); // 小端：先读到的字节是低字节
		expect(r.remaining).toBe(0);
	});

	it("读完就抛（而不是返回垃圾值）", () => {
		const r = new ByteReader(new Uint8Array([0x01]));
		expect(r.uint8()).toBe(0x01); // the one byte there
		expect(() => r.uint8()).toThrow(); // now it is past the end
		expect(() => r.uint16()).toThrow(); // and a multi-byte read past the end
	});

	it("uint32 读四个字节，小端", () => {
		const r = new ByteReader(new Uint8Array([0x01, 0x00, 0x00, 0x00]));
		expect(r.uint32()).toBe(1);
	});

	it("bool 读一个字节，非零即真", () => {
		const r = new ByteReader(new Uint8Array([0x01, 0x00]));
		expect(r.bool()).toBe(true);
		expect(r.bool()).toBe(false);
	});
});
