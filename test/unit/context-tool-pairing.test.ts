/**
 * Unit tests — the transcript window must not break the tool-call pairing.
 *
 * 背景（2026-12-01 真机，session `20261201-160829-seed42-964a`）：一次决策用了
 * 29 次工具调用 ⇒ transcript 里有 58+ 条消息 ⇒ **窗口（40 条）从中间切开** ⇒
 * 请求里留下了一个**没有对应 tool_use 的 toolResult** ⇒ provider 直接拒绝：
 *
 *   400 {"type":"error","error":{"type":"invalid_request_error",
 *   "message":"invalid params, tool result's tool id(call_84971d…) not found (2013)"}}
 *
 * ⇒ 这一轮的决策**没有产出计划** ⇒ 那一局退化成"1 次决策、0 交付"。
 * ⇒ ⇒ 规则：**窗口只能从一条 user 消息开始**（一次决策的开头）⇒
 *   tool_use 与 tool_result 要么都在，要么都不在。
 *
 * （真机上看到的那 11 次失败，很可能就是它 —— 不是限流。限流是 429，
 * 而这一条是 400，形状完全不同。）
 */

import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { pruningTransformContext } from "../../src/agent/context.js";

/** One decision: a prompt, then n (tool_use + tool_result) pairs. */
function decisionMessages(n: number, prompt = "Decision point (trigger: start)."): AgentMessage[] {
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
			content: [{ type: "text", text: `result ${i}` }],
			isError: false,
		} as unknown as AgentMessage);
	}
	return out;
}

/** The ids of the tool calls the request would carry. */
function toolUseIds(messages: AgentMessage[]): string[] {
	const ids: string[] = [];
	for (const m of messages) {
		const content = (m as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content as { type?: string; id?: string }[]) {
			if (part?.type === "toolCall" && part.id) ids.push(part.id);
		}
	}
	return ids;
}

/** The ids of the tool results the request would carry. */
function toolResultIds(messages: AgentMessage[]): string[] {
	const ids: string[] = [];
	for (const m of messages) {
		if ((m as { role?: string }).role !== "toolResult") continue;
		const id = (m as { toolCallId?: string }).toolCallId;
		if (id) ids.push(id);
	}
	return ids;
}

describe("the transcript window keeps the tool-call pairing", () => {
	it("a long decision is not cut in the middle of a tool call", async () => {
		const messages = decisionMessages(30);
		// Every window size must keep the pairing: a cut that lands on a
		// toolResult orphans it (the provider refuses that request with a 400).
		for (let keep = 2; keep <= messages.length; keep++) {
			const transform = pruningTransformContext({ keepRecent: keep });
			const out = await transform(messages);
			const uses = toolUseIds(out);
			const results = toolResultIds(out);
			expect(
				results.filter((id) => !uses.includes(id)),
				`a window of ${keep} messages left an orphan tool result`,
			).toEqual([]);
			expect(
				uses.filter((id) => !results.includes(id)),
				`a window of ${keep} messages left a tool call without its result`,
			).toEqual([]);
		}
	});

	it("the window starts at a user message (a decision boundary)", async () => {
		const messages = decisionMessages(30);
		const transform = pruningTransformContext({ keepRecent: 40 });
		const out = await transform(messages);

		expect((out[0] as { role?: string }).role).toBe("user");
	});

	it("the current decision survives even when it is longer than the window", async () => {
		const messages = decisionMessages(30);
		const transform = pruningTransformContext({ keepRecent: 5 });
		const out = await transform(messages);

		// The agent must still see what it is doing right now (the whole current
		// decision, from its prompt) — a truncated turn is a blind turn.
		expect((out[0] as { role?: string }).role).toBe("user");
		expect(out.length).toBe(messages.length);
	});

	it("a short decision is not touched", async () => {
		const messages = decisionMessages(2);
		const transform = pruningTransformContext({ keepRecent: 40 });
		const out = await transform(messages);
		expect(out.length).toBe(messages.length);
	});
});
