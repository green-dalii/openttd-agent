/**
 * Unit tests — a retried cell must be **usable**, and its dose must be the
 * dose the plan promised.
 *
 * 背景（2026-12-03 真机，seed 11 的一对）：treatment 臂被配额打断（365/400 游戏日），
 * 按规则要**等配额恢复后重跑这一格**。那一次重跑会暴露三个缺陷：
 *
 *   ① **配对按开始时间取**：被排除的那次失败尝试排在前面 ⇒ 配对会把它和 control
 *      配上 ⇒ 那一对作废，而**跑成功的那次重试**被当成「没有配对对象」丢掉
 *      ⇒ 重跑白跑。⇒ 配对必须先分出「可用的」与「被排除的」，**被排除的那次不占用配对对象**。
 *   ② **记忆台账被失败的那次污染**：失败的那次在收尾时写了自己的 route facts /
 *      lessons ⇒ 重跑在同一 data dir 里会把**自己上一次失败尝试的产物**当成干预注入
 *      ⇒ 那一对的剂量不再是计划承诺的剂量。⇒ 重跑前必须把记忆台账**还原**到这一格开始前的样子。
 *   ③ **退出码**：被配额打断的局退出码是 0 ⇒ runner 以为这一格跑完了 ⇒ 不重试
 *      （见 test/unit/provider-failure-exit-code.test.ts）。
 *
 * 契约：**一次失败的尝试不留记忆**；**一次重试的剂量 = 计划承诺的剂量**；
 * **被排除的尝试不占用配对对象**。
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	snapshotMemoryLedger,
	restoreMemoryLedger,
	MEMORY_LEDGER_FILES,
} from "../../scripts/lib/memory-snapshot.js";
import { runCellWithRetry } from "../../scripts/lib/cell-retry.js";
import { EXIT_RATE_LIMITED } from "../../src/agent/provider-failure.js";

/** A data dir with an evolution ledger directory. */
function dirWithLedger(): string {
	const dir = mkdtempSync(join(tmpdir(), "mem-snap-"));
	mkdirSync(join(dir, "evolution"), { recursive: true });
	return dir;
}

describe("记忆台账的快照与还原", () => {
	it("还原之后，台账回到这一格开始前的样子", () => {
		const dir = dirWithLedger();
		try {
			writeFileSync(join(dir, "evolution", "lessons.jsonl"), "one\n");
			writeFileSync(join(dir, "evolution", "strategies.jsonl"), "two\n");

			const snap = snapshotMemoryLedger(dir);
			// The failed attempt writes its own facts.
			writeFileSync(join(dir, "evolution", "lessons.jsonl"), "one\nfailed-attempt\n");
			writeFileSync(join(dir, "evolution", "strategies.jsonl"), "two\nfailed-attempt\n");

			restoreMemoryLedger(dir, snap);
			expect(readFileSync(join(dir, "evolution", "lessons.jsonl"), "utf8")).toBe("one\n");
			expect(readFileSync(join(dir, "evolution", "strategies.jsonl"), "utf8")).toBe("two\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("开始前**不存在**的文件，重跑前要被删掉（不能凭空长出一份记忆）", () => {
		const dir = dirWithLedger();
		try {
			const snap = snapshotMemoryLedger(dir);
			// The failed attempt creates a route-facts file that did not exist.
			writeFileSync(join(dir, "evolution", "route-facts.jsonl"), "fact\n");
			expect(existsSync(join(dir, "evolution", "route-facts.jsonl"))).toBe(true);

			restoreMemoryLedger(dir, snap);
			expect(existsSync(join(dir, "evolution", "route-facts.jsonl"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("台账清单就是那三个文件（度量行不在里面：它是**记录**，不是记忆）", () => {
		expect(MEMORY_LEDGER_FILES).toEqual(["lessons.jsonl", "strategies.jsonl", "route-facts.jsonl"]);
	});
});

describe("一格的重跑：失败的那次不留记忆", () => {
	it("重跑前还原台账 ⇒ 重跑看到的剂量 = 这一格开始前的剂量", () => {
		const dir = dirWithLedger();
		try {
			writeFileSync(join(dir, "evolution", "lessons.jsonl"), "control's lesson\n");
			// The state this cell starts from (taken before the first attempt).
			const snapshot = snapshotMemoryLedger(dir);

			const seen: string[] = [];
			let attempt = 0;
			const result = runCellWithRetry({
				maxAttempts: 3,
				waitSeconds: 0,
				runAttempt: () => {
					attempt += 1;
					seen.push(readFileSync(join(dir, "evolution", "lessons.jsonl"), "utf8"));
					if (attempt === 1) {
						// The failed attempt writes its own lesson before dying.
						writeFileSync(join(dir, "evolution", "lessons.jsonl"), "control's lesson\nfailed\n");
						return EXIT_RATE_LIMITED;
					}
					return 0;
				},
				beforeRetry: () => restoreMemoryLedger(dir, snapshot),
			});

			expect(result.attempts).toBe(2);
			expect(result.code).toBe(0);
			expect(result.outcome).toBe("completed");
			// The retry must NOT see the failed attempt's lesson.
			expect(seen[0]).toBe("control's lesson\n");
			expect(seen[1]).toBe("control's lesson\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("不是限流的失败**不重跑**（重试一个坏 key 只是白等）", () => {
		let attempts = 0;
		const result = runCellWithRetry({
			maxAttempts: 3,
			waitSeconds: 0,
			runAttempt: () => {
				attempts += 1;
				return 1;
			},
		});
		expect(attempts).toBe(1);
		expect(result.code).toBe(1);
		expect(result.retried).toBe(false);
		expect(result.outcome).toBe("not-rate-limited");
	});

	it("重试用完 ⇒ 这一格保持**空白**（缺样本，不是坏样本）", () => {
		let attempts = 0;
		const result = runCellWithRetry({
			maxAttempts: 2,
			waitSeconds: 0,
			runAttempt: () => {
				attempts += 1;
				return EXIT_RATE_LIMITED;
			},
		});
		expect(attempts).toBe(2);
		expect(result.outcome).toBe("empty-sample");
		expect(result.code).toBe(EXIT_RATE_LIMITED);
	});
});
