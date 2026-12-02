/**
 * The tool catalogue is a **per-request fixed cost**: every request re-sends the
 * schema and the description of every tool (the provider caches the prefix, but
 * it still occupies the context and is billed as a cache read).
 *
 * Measured 2026-12-02 (real run, seed 77): 17 tools, 10,840 chars ≈ 2,710 tokens
 * per request, against a ~3.2k fixed cost per request (system prompt + tools).
 * After the D153 compression: 9,641 chars ≈ 2,410 tokens.
 *
 * Why a guard: the catalogue grew by editing tool descriptions one at a time,
 * each one "just a little longer". Nothing in the code noticed, and the cost
 * lands on every request of every run. The budget below is the only place where
 * "the catalogue got bigger" is an error.
 *
 * 事实（2026-12-02）：共享的协议事实（命令按顺序应用、每个施工任务做完再做下一个）
 * 现在**只写在 system prompt 里一次**（`src/agent/runtime.ts`），不再在 6 个工具
 * 描述里各抄一遍 —— 事实没丢，重复没了。
 */

import { describe, expect, it } from "vitest";
import { createTools } from "../../src/agent/tools/index.js";
import { SYSTEM_PROMPT } from "../../src/agent/runtime.js";
import type { AgentDeps } from "../../src/agent/types.js";

/** Budget for the whole catalogue (schema + description), in characters. */
const MAX_CATALOGUE_CHARS = 10_000;

/** Same rough conversion the cost probe uses (chars / 4 ≈ tokens). */
const MAX_CATALOGUE_TOKENS = 2_500;

function fakeDeps(): AgentDeps {
	return {
		sink: { send: () => {}, gameScript: () => {} },
		state: {
			snapshot: () => ({
				date: "Jan 1st, 1950",
				towns: [],
				cargo: [],
				engines: [],
				company: { money: 0, loan: 0 },
			}),
		},
	} as unknown as AgentDeps;
}

describe("tool catalogue cost", () => {
	const tools = createTools(fakeDeps());

	it("stays inside the per-request fixed-cost budget", () => {
		let chars = 0;
		for (const t of tools) {
			const tool = t as { description?: string; parameters?: unknown };
			chars +=
				String(tool.description ?? "").length +
				JSON.stringify(tool.parameters ?? {}).length +
				t.name.length;
		}
		expect(chars).toBeLessThanOrEqual(MAX_CATALOGUE_CHARS);
		expect(Math.round(chars / 4)).toBeLessThanOrEqual(MAX_CATALOGUE_TOKENS);
	});

	it("keeps the shared queue fact in the system prompt instead of every tool", () => {
		// The fact itself: commands are applied in order, each job to completion.
		expect(SYSTEM_PROMPT).toContain("in the order they are sent");
		// And it is not repeated per tool (the duplication was the cost).
		const repeated = tools.filter((t) =>
			String((t as { description?: string }).description ?? "").includes("before the next"),
		);
		expect(repeated.length).toBeLessThanOrEqual(3);
	});

	it("keeps every tool's contract readable (no empty descriptions)", () => {
		for (const t of tools) {
			const desc = String((t as { description?: string }).description ?? "").trim();
			expect(desc.length, `${t.name} has no description`).toBeGreaterThan(40);
		}
	});
});
