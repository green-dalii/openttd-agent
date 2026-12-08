/**
 * 每一对的**剂量**必须是「计划承诺的那一份」——**包括重跑这一对的时候**。
 *
 * 现象（2026-12-08 复核「下一步：重跑 seed 22、44」这个动作能不能真的执行）：
 * 实验 runner 把每一对放在**自己的 data dir**里，剂量来自**同一目录**里上一局
 * （control 臂）的产物 ⇒ 重跑一对时，那个目录里**已经有一对的产物**了
 * （旧 control 的 route facts + 旧 treatment 的残留）⇒ 重跑的 treatment 臂会
 * 注入**旧的一对的记忆 + 新的 control 的记忆** ⇒ **剂量比第一遍大** ⇒
 * 这一对的 treatment 与其它对的 treatment **不是同一个东西** ⇒ 配对比较里
 * 混进了「剂量不同」这个变量。
 *
 * 规则：**每一对从零开始** ⇒ 跑这一对之前，**记忆台账归零**。
 * （度量行 `metrics.jsonl` **不在**归零范围内 —— 那是**记录**，
 * 「这一格发生过什么」必须留下并被具名排除，见 memory-snapshot.ts 的说明。）
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MEMORY_LEDGER_FILES,
	resetMemoryLedger,
	snapshotMemoryLedger,
} from "../../scripts/lib/memory-snapshot.js";

function dir(): string {
	const d = mkdtempSync(join(tmpdir(), "pair-dose-"));
	mkdirSync(join(d, "evolution"), { recursive: true });
	return d;
}

describe("每一对的剂量 = 计划承诺的那一份", () => {
	it("归零只清**记忆**台账，**度量行**必须留下（它是记录）", () => {
		const d = dir();
		try {
			for (const name of MEMORY_LEDGER_FILES) {
				writeFileSync(join(d, "evolution", name), "old\n");
			}
			writeFileSync(join(d, "evolution", "metrics.jsonl"), "{\"seed\":11}\n");
			resetMemoryLedger(d);
			for (const name of MEMORY_LEDGER_FILES) {
				expect(existsSync(join(d, "evolution", name)), `${name} 必须被清掉`).toBe(false);
			}
			expect(existsSync(join(d, "evolution", "metrics.jsonl")), "度量行是记录，不许删").toBe(true);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});

	it("归零之后这一对的剂量就是「这一对自己的 control 产出的」", () => {
		const d = dir();
		try {
			// 旧的一对的残留（重跑时目录里已经有的东西）。
			writeFileSync(join(d, "evolution", "lessons.jsonl"), "old lesson\n");
			writeFileSync(join(d, "evolution", "route-facts.jsonl"), "old fact\n");
			resetMemoryLedger(d);
			expect(existsSync(join(d, "evolution", "lessons.jsonl"))).toBe(false);
			expect(existsSync(join(d, "evolution", "route-facts.jsonl"))).toBe(false);
			// 归零之后，这一对的 control 写下的东西**就是**这一对的剂量。
			writeFileSync(join(d, "evolution", "route-facts.jsonl"), "new fact\n");
			const snap = snapshotMemoryLedger(d);
			expect(snap.files["route-facts.jsonl"]).toBe("new fact\n");
			expect(snap.files["lessons.jsonl"], "旧的教训不许复活").toBeNull();
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});
});
