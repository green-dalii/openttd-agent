/**
 * Unit tests — the lesson kind reaches the page, and the page groups by it.
 *
 * 背景（P2-4 / E4）：分类**归服务端**（`src/evolution/lesson-kind.ts`）⇒ 页面
 * 只按它拿到的 id 分组。⇒ 守卫两件事：
 *   1. `/api/evolution` 的每条 lesson 都带 `kind`（闭集 id）+ 服务端措辞；
 *   2. 页面**不自己判断**（源码里没有按 metric 分类的逻辑），并且**不再使用
 *      退役的 `do`/`dont`**（R2：经验是观测，不是指令）。
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { evolutionHooks } from "../../src/evolution/web-view.js";
import { PUBLIC_DIR } from "../../src/web/server.js";

const VIEW = readFileSync(join(PUBLIC_DIR, "assets/js/evolution-view.js"), "utf8");
const TERMS = readFileSync(join(PUBLIC_DIR, "assets/js/terms.js"), "utf8");

/** A data dir holding one run's metrics and two lessons. */
function experiment(): string {
	const dir = mkdtempSync(join(tmpdir(), "lesson-kind-"));
	const evolution = join(dir, "evolution");
	mkdirSync(evolution, { recursive: true });
	writeFileSync(
		join(evolution, "metrics.jsonl"),
		JSON.stringify({
			id: "run-a",
			startedAt: 1,
			arm: "control",
			seed: 11,
			outcome: "delivered",
			delivered: 10,
			money: 100,
			vehicles: 2,
			stations: 3,
			gameDays: 400,
			reachedHorizon: true,
		}) + "\n",
	);
	writeFileSync(
		join(evolution, "lessons.jsonl"),
		[
			{
				id: "l_action",
				text: "Route job 101 was reported built by the executor.",
				outcome: { metric: "construction", before: 0, after: 1 },
				confidence: 0.9,
				evidence: ["construction: 0 -> 1"],
				sourceSessionId: "run-a",
				sourceSeed: 11,
				createdAt: 1,
			},
			{
				id: "l_result",
				text: "The run finished with 3 stations.",
				outcome: { metric: "stations", before: 0, after: 3 },
				confidence: 0.8,
				evidence: ["stations: 0 -> 3"],
				sourceSessionId: "run-a",
				sourceSeed: 11,
				createdAt: 2,
			},
		].map((l) => JSON.stringify(l)).join("\n") + "\n",
	);
	return dir;
}

describe("lesson 分类到达页面", () => {
	it("每条 lesson 都带闭集 kind + 服务端措辞", () => {
		const lessons = evolutionHooks(experiment()).lessons() as Array<Record<string, unknown>>;
		expect(lessons).toHaveLength(2);
		for (const l of lessons) {
			expect(["action", "result"]).toContain(l.kind);
			expect(typeof l.kindLabel).toBe("string");
			expect(l.kindLabel).not.toBe(l.kind);
			expect(String(l.kindHint).length).toBeGreaterThan(0);
		}
		expect(lessons.map((l) => l.kind)).toEqual(["action", "result"]);
	});

	it("页面按 id 分组，不自己判断（源码里没有按 metric 分类的逻辑）", () => {
		expect(VIEW).toMatch(/actionLessons\(\)/);
		expect(VIEW).toMatch(/resultLessons\(\)/);
		// The page must not re-derive the kind from the metric.
		expect(VIEW).not.toMatch(/metric\s*===\s*["']construction["']/);
	});

	it("退役的 do/dont 徽标不再出现（R2：经验是观测，不是指令）", () => {
		expect(VIEW).not.toMatch(/kind\s*===\s*["']dont["']/);
		expect(VIEW).not.toMatch(/["']avoid["']/);
	});

	it("两个类别的词条都在（页面按 id 本地化，不是拼句子）", () => {
		for (const id of [
			"lesson.kind.action.label",
			"lesson.kind.action.hint",
			"lesson.kind.result.label",
			"lesson.kind.result.hint",
			"lesson.group.action",
			"lesson.group.result",
			"lesson.superseded",
		]) {
			expect(TERMS, `缺少词条 ${id}`).toContain(`"${id}"`);
		}
	});
});
