/**
 * Unit tests — the **outcome class** reaches the page with its wording.
 *
 * 背景（2026-12-05 真机审计，D 类）：
 *   结局类是**服务端拥有的词**（B5：`describeOutcome` 是唯一的一份措辞）。
 *   页面只按 id 翻（`terms.js` 的 `outcome.<code>`），**回落文案必须是服务端的
 *   措辞**，而不是那个 id 本身。
 *
 * ⇒ 之前账本行只带 `outcomeClass`（一个 id）⇒ 页面的回落是 id ⇒ 英文界面直接
 *   显示 `provider_failed`（一个代码，不是话）；中文界面在切换语言后也停在
 *   那个代码上（因为 `term()` 的回落就是它）。
 *
 * ⇒ 规则：**账本行带 id + 措辞**（与 `metricExclusion` 的 `{id, text}` 形状
 *   一致）⇒ 页面永远有一句能给人读的话。
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OUTCOME_CLASSES, describeOutcome } from "../../src/evolution/outcome.js";
import { evolutionHooks } from "../../src/evolution/web-view.js";
import type { GameMetric } from "../../src/evolution/metrics.js";

/** A ledger row that ends in a known outcome class. */
function row(over: Partial<GameMetric>): GameMetric {
	return {
		id: "r1",
		seed: 1,
		status: "completed",
		startedAt: 1,
		deliveredRun: 100,
		constructionDone: true,
		toolCalls: 5,
		toolFailures: 0,
		memory: { lessonsInjected: 0, strategiesInjected: 0, routeFactsInjected: 0 },
		...over,
	} as GameMetric;
}

describe("账本行的结局类：带 id，也带措辞", () => {
	it("每一行都有 outcomeClass（id）与 outcomeLabel（服务端措辞）", () => {
		// A real data dir with a real ledger row (the API is the contract).
		const root = mkdtempSync(join(tmpdir(), "outcome-label-"));
		try {
			mkdirSync(join(root, "evolution"), { recursive: true });
			writeFileSync(
				join(root, "evolution", "metrics.jsonl"),
				[
					JSON.stringify(row({ id: "a" })),
					JSON.stringify(row({ id: "b", deliveredRun: 0, constructionDone: false })),
				].join("\n") + "\n",
			);
			const metrics = evolutionHooks(root).metrics() as Array<{
				id: string;
				outcomeClass?: string;
				outcomeLabel?: string;
			}>;
			expect(metrics.length).toBe(2);
			for (const m of metrics) {
				expect(typeof m.outcomeClass, `${m.id} 缺 outcomeClass`).toBe("string");
				expect(typeof m.outcomeLabel, `${m.id} 缺 outcomeLabel`).toBe("string");
				// The wording must be the **server's** wording, not the id.
				expect(m.outcomeLabel).not.toBe(m.outcomeClass);
				expect(m.outcomeLabel).toBe(describeOutcome(m.outcomeClass as never).label);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("十类结局的措辞都能从服务端取到（页面不需要自己写一份）", () => {
		for (const code of OUTCOME_CLASSES) {
			expect(describeOutcome(code).label.trim().length).toBeGreaterThan(0);
			expect(describeOutcome(code).hint.trim().length).toBeGreaterThan(0);
		}
	});
});
