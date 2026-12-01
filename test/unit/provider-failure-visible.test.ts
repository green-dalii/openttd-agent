/**
 * Unit tests — a provider failure must be a VISIBLE fact.
 *
 * 背景（2026-12-01 真机 e2e）：MiniMax 的限流让 11 次模型调用失败
 * （`stopReason: "error"`），但：
 *   - audit 里只有 `stopReason: "error"`，**没有错误文本** ⇒ 事后分析看不出
 *     是限流还是网络断了；
 *   - telemetry 的 `faults` 仍是 0、`recentRuntimeIssues` 是空 ⇒ 页面上
 *     "runtime issues" 一片干净 ⇒ 用户只看到"agent 不动了"，看不到原因。
 *
 * ⇒ 规则：**失败也是数据**。provider 说的原话要进 step、进 audit、进
 *   runtime issues，并且算一次 fault。
 */

import { describe, expect, it } from "vitest";
import { Telemetry } from "../../src/agent/telemetry.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";

function assistantWithError(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "anthropic-messages",
		provider: "minimax-cn",
		model: "MiniMax-M3.1-Flash",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { total: 0 } },
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	} as unknown as AssistantMessage;
}

describe("provider failures are visible facts", () => {
	it("records the provider's own words on the step", () => {
		const t = new Telemetry({ sessionId: "s1" });
		t.ingestAgentEvent({ type: "message_end", message: assistantWithError("429 rate limit exceeded") } as never);

		const step = t.snapshot().steps.at(-1);
		expect(step?.stopReason).toBe("error");
		expect(step?.errorMessage).toBe("429 rate limit exceeded");
	});

	it("counts a failed model call as a fault (not a silent no-op)", () => {
		const t = new Telemetry({ sessionId: "s1" });
		t.ingestAgentEvent({ type: "message_end", message: assistantWithError("429 rate limit exceeded") } as never);

		const snap = t.snapshot();
		expect(snap.totals.faults).toBe(1);
		expect(snap.recentRuntimeIssues.at(-1)?.kind).toBe("fault");
		expect(snap.recentRuntimeIssues.at(-1)?.message).toContain("429 rate limit exceeded");
	});

	it("a successful message is not a fault", () => {
		const t = new Telemetry({ sessionId: "s1" });
		t.ingestAgentEvent({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "anthropic-messages",
				provider: "minimax-cn",
				model: "MiniMax-M3.1-Flash",
				stopReason: "stop",
				timestamp: Date.now(),
			},
		} as never);

		const snap = t.snapshot();
		expect(snap.totals.faults).toBe(0);
		expect(snap.recentRuntimeIssues).toHaveLength(0);
		expect(snap.steps.at(-1)?.errorMessage).toBeUndefined();
	});
});
