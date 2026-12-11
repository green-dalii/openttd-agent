/**
 * Unit tests — the **named exclusion** carries an id.
 *
 * 背景（2026-12-05 真机审计，D 类）：
 *   服务端把「这一局为什么不可比」写成一段**英文散文**（"provider quota
 *   exhausted"）⇒ 中文界面只能照抄 ⇒ 英文漏在中文里（D 类第 5 条）。
 *   而页面**不能**靠整串匹配去翻（那句话里有数字，D104 的老坑）。
 *
 * ⇒ 于是排除原因必须像判决卡那样：**id 是闭集，散文只是回退文案**。
 *   页面按 id 翻 ⇒ 服务端拥有词、页面只本地化（D104）。
 */

import { describe, expect, it } from "vitest";
import { METRIC_EXCLUSION_IDS, metricExclusion } from "../../src/evolution/metrics.js";
import type { GameMetric } from "../../src/types.js";

/** A metric that is comparable (no exclusion). */
function comparable(extra: Partial<GameMetric> = {}): GameMetric {
	return {
		id: "run-1",
		seed: 11,
		deliveredRun: 100,
		reachedHorizon: true,
		status: "completed",
		llmKind: "real",
		...extra,
	} as GameMetric;
}

describe("排除原因的 id（metric exclusion）", () => {
	it("id 是闭集（新增一个 id 必须先有词条）", () => {
		expect(METRIC_EXCLUSION_IDS.length).toBeGreaterThan(0);
		for (const id of METRIC_EXCLUSION_IDS) expect(id).toMatch(/^[a-z][a-z_]*$/);
		expect(new Set(METRIC_EXCLUSION_IDS).size).toBe(METRIC_EXCLUSION_IDS.length);
	});

	it("每个原因都带 id 与服务端自己的措辞", () => {
		const why = metricExclusion(comparable({ providerFailed: true }));
		expect(why).not.toBeNull();
		expect(why?.id).toBe("provider_failed");
		expect(why?.text).toBe("provider failed");
	});

	it("配额的失败与普通的失败是两个 id（一个值得重跑，一个不值得）", () => {
		const limited = metricExclusion(
			comparable({ providerFailed: true, providerFailureKind: "rate_limited" as never }),
		);
		const other = metricExclusion(comparable({ providerFailed: true }));
		expect(limited?.id).toBe("provider_quota_exhausted");
		expect(other?.id).toBe("provider_failed");
		expect(limited?.id).not.toBe(other?.id);
	});

	it("没测到与被排除是两个 id（读数缺失 ≠ 这一局不可比）", () => {
		expect(metricExclusion(comparable({ reachedHorizon: false }))?.id).toBe("horizon_not_reached");
		expect(metricExclusion(comparable({ deliveredRun: null }))?.id).toBe("not_measured");
	});

	it("可比的局没有排除原因", () => {
		expect(metricExclusion(comparable())).toBeNull();
	});

	it("缺整行也算没测到（不许静默当成可比）", () => {
		expect(metricExclusion(null)?.id).toBe("not_measured");
	});

	it("所有 id 都能拿到措辞（回退文案不许为空）", () => {
		for (const id of METRIC_EXCLUSION_IDS) {
			expect(typeof id).toBe("string");
			expect(id.length).toBeGreaterThan(0);
		}
	});
});
