/**
 * Unit tests — context pruning (transformContext) + audit JSONL redaction.
 * 事实来源: SPEC §4.1（剪枝/注入）、§7（审计 JSONL）。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pruningTransformContext } from "../../src/agent/context.js";
import { AuditLog } from "../../src/agent/audit.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

function msg(role: string, i: number): AgentMessage {
	return { role, content: `m${i}` } as unknown as AgentMessage;
}

describe("pruningTransformContext", () => {
	it("keeps everything when under the window", async () => {
		const t = pruningTransformContext({ keepRecent: 5 });
		const out = await t([msg("user", 1), msg("assistant", 2)]);
		expect(out).toHaveLength(2);
	});

	it("prunes to the recent window", async () => {
		const t = pruningTransformContext({ keepRecent: 3 });
		const input = Array.from({ length: 10 }, (_, i) => msg("assistant", i));
		const out = await t(input);
		expect(out).toHaveLength(3);
		expect((out[0] as { content: string }).content).toBe("m7");
	});

	it("keeps the tail only - no observation is re-attached any more (D2/S2)", async () => {
		// D2: the world snapshot is no longer appended as a `game_observation`
		// message (it never reached the model), so there is nothing to pin.
		const t = pruningTransformContext({ keepRecent: 2 });
		const input: AgentMessage[] = [
			{ role: "game_observation", date: "1950-01", state: {}, timestamp: 1 } as unknown as AgentMessage,
			msg("assistant", 1),
			msg("assistant", 2),
			msg("assistant", 3),
			msg("assistant", 4),
		];
		const out = await t(input);
		expect(out).toHaveLength(2);
		expect((out[0] as { content: string }).content).toBe("m3");
	});

	it("injects lessons when the provider returns some", async () => {
		const t = pruningTransformContext({
			keepRecent: 5,
			lessonsProvider: () => ["prefer short profitable routes", "add buses when queues grow"],
		});
		const out = await t([msg("user", 1)]);
		expect((out[0] as { role: string }).role).toBe("user");
		expect((out[0] as { content: string }).content).toContain("prefer short profitable routes");
		expect(out).toHaveLength(2);
	});

	it("does not inject when no lessons", async () => {
		const t = pruningTransformContext({ keepRecent: 5, lessonsProvider: () => [] });
		const out = await t([msg("user", 1)]);
		expect(out).toHaveLength(1);
	});
});

describe("AuditLog", () => {
	it("appends JSONL records and redacts secrets", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "audit-"));
		try {
			const log = new AuditLog(dir, "a.jsonl");
			log.write({ type: "decision", ts: 1, turn: 1, date: "1950-01", state: { money: "1000" } });
			log.write({
				type: "action_result",
				ts: 2,
				tool: "build_bus_route",
				ok: true,
				summary: "sent",
				data: { apiKey: "sk-secret", cmd: "build_bus_route" },
			});
			const lines = readFileSync(log.path(), "utf8").trim().split("\n");
			expect(lines).toHaveLength(2);
			const rec2 = JSON.parse(lines[1]!) as { data: Record<string, string> };
			expect(rec2.data.apiKey).toBe("(redacted)");
			expect(rec2.data.cmd).toBe("build_bus_route");
			expect(lines.join("")).not.toContain("sk-secret");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("上下文预算（按 token 剪枝，而不是按条数）", () => {
	/** 一条很重的消息（模拟 observe 的 JSON 载荷）。 */
	const heavy = (chars: number): AgentMessage =>
		({ role: "user", content: "x".repeat(chars) }) as unknown as AgentMessage;
	/** The text of a message (the union has custom message types without `content`). */
	const textOf = (m: AgentMessage): string =>
		String((m as { content?: unknown }).content ?? "");

	it("超出预算时丢最老的消息，最近的必须留着", async () => {
		const transform = pruningTransformContext({ maxContextTokens: 200 });
		const messages = [heavy(4000), heavy(4000), heavy(4000), heavy(100)];
		const out = await transform(messages);
		// 40 条窗口装得下 4 条 ⇒ 真正起作用的是**预算**。
		expect(out.length).toBeLessThan(messages.length);
		// 最近的那条（agent 刚做的事）必须在。
		expect(textOf(out[out.length - 1]!)).toBe("x".repeat(100));
	});

	it("预算之内 ⇒ 一条都不丢（老行为不变）", async () => {
		const transform = pruningTransformContext({ maxContextTokens: 100_000 });
		const messages = [heavy(10), heavy(10)];
		const out = await transform(messages);
		expect(out).toEqual(messages);
	});

	it("不设预算 ⇒ 老行为（按条数窗口）不变", async () => {
		const transform = pruningTransformContext({ keepRecent: 2 });
		const messages = [heavy(10), heavy(10), heavy(10), heavy(10)];
		const out = await transform(messages);
		expect(out).toHaveLength(2);
	});

	it("注入的 lesson / 分数历史不受预算影响（它们在最前面）", async () => {
		const transform = pruningTransformContext({
			maxContextTokens: 200,
			lessonsProvider: () => ["build near towns"],
		});
		const out = await transform([heavy(4000), heavy(100)]);
		expect(textOf(out[0]!)).toContain("build near towns");
	});

	it("预算真的把**历史**那一部分卡住了（预算内的消息只留到预算满）", async () => {
		const transform = pruningTransformContext({ maxContextTokens: 400 });
		// 每条 1000 token（4000 字符）⇒ 预算只装得下 0 条 ⇒ 兜底规则保住当前决策。
		const out = await transform([heavy(4_000), heavy(4_000), heavy(4_000)]);
		expect(out.length).toBeGreaterThan(0);
	});

	it("成本不再随决策数增长：同一段历史，每次请求的上下文一样大", async () => {
		// 这就是 N1 的账单成因：每次决策都重发整份 transcript，而窗口按**条数**
		// 算 ⇒ 一条 observe 的 JSON 就是几千 token ⇒ 11–17 次决策 ⇒ 65–83 万 token。
		const transform = pruningTransformContext({ maxContextTokens: 1_000 });
		const sizes: number[] = [];
		let history: AgentMessage[] = [];
		for (let turn = 0; turn < 12; turn++) {
			history = [...history, heavy(20_000), msg("assistant", turn)];
			const out = await transform(history);
			sizes.push(out.reduce((sum, m) => sum + Math.ceil(textOf(m).length / 4), 0));
		}
		// 最后一轮可能超过预算（**当前这次决策必须看得见**），但它不许随轮数增长。
		expect(sizes[sizes.length - 1]).toBe(sizes[1]);
	});
});
