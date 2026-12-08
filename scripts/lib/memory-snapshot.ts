/**
 * The memory ledger of a data dir — snapshot & restore.
 *
 * 职责: 让「一格的重跑」从**这一格开始前的样子**开始。
 *
 * 为什么需要它（2026-12-03 真机，seed 11 的一对）：记忆 A/B 的 treatment 臂
 * 的**剂量**来自同一 data dir 的**上一局**（control 臂写下的 lessons /
 * strategies / route facts）⇒ 剂量必须是**计划承诺的那一份**。
 * 但一局被 provider 的配额打断时，它**收尾时仍然写了东西**（route facts 是
 * 从账本推导的，不需要模型；lessons/strategies 是反思写的）⇒ 重跑在同一 data dir
 * 里会把**自己上一次失败尝试的产物**当成干预注入进去 ⇒ 那一对的剂量已经不是
 * 计划承诺的剂量了（而且每重跑一次就多一份）。
 *
 * ⇒ 规则：**一次失败的尝试不留记忆**。重跑之前把记忆台账还原到这一格开始前。
 *
 * 只管**记忆**（会变成注入内容的三份台账）；**度量行**（metrics.jsonl）不在里面
 * —— 那是**记录**（"这一格发生过什么"），失败的那次必须留在账本里并被具名排除。
 *
 * 禁止: 不用这个去"清理"别人的实验目录；它只服务于**同一格的重跑**。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The three ledgers that become **injected memory**.
 *
 * 少一个就会让重跑的剂量悄悄变掉；多一个就会把**记录**当成记忆去删。
 */
export const MEMORY_LEDGER_FILES = ["lessons.jsonl", "strategies.jsonl", "route-facts.jsonl"] as const;

/** One file's content, or null when the file did not exist. */
export type LedgerContent = string | null;

/** The state of the memory ledgers at one moment. */
export interface MemoryLedgerSnapshot {
	/** The file's content, or null when it did not exist. */
	readonly files: Readonly<Record<string, LedgerContent>>;
}

/** Where the ledgers live inside a data dir. */
function ledgerPath(dataDir: string, name: string): string {
	return join(dataDir, "evolution", name);
}

/**
 * Capture the current state of the memory ledgers.
 *
 * Missing files are recorded as **null** (not as "") ⇒ restoring deletes them
 * again: a failed attempt must not leave a file where there was none.
 */
export function snapshotMemoryLedger(dataDir: string): MemoryLedgerSnapshot {
	const files: Record<string, LedgerContent> = {};
	for (const name of MEMORY_LEDGER_FILES) {
		const path = ledgerPath(dataDir, name);
		files[name] = existsSync(path) ? readFileSync(path, "utf8") : null;
	}
	return { files };
}

/**
 * Put the memory ledgers back to a snapshot.
 *
 * A file that was absent in the snapshot is **removed** (the failed attempt
 * created it); a file that was present is written back verbatim.
 */
export function restoreMemoryLedger(dataDir: string, snapshot: MemoryLedgerSnapshot): void {
	for (const name of MEMORY_LEDGER_FILES) {
		const path = ledgerPath(dataDir, name);
		const content = snapshot.files[name];
		if (content === null || content === undefined) {
			if (existsSync(path)) rmSync(path, { force: true });
			continue;
		}
		mkdirSync(join(dataDir, "evolution"), { recursive: true });
		writeFileSync(path, content);
	}
}

/**
 * Put the memory ledgers back to **zero** (every pair starts from zero).
 *
 * Why this is separate from `restoreMemoryLedger` (2026-12-08): the snapshot
 * restores **one cell's** pre-attempt state ⇒ a *retry* of that cell starts
 * from the same dose the plan promised. But **re-running a whole pair** in a
 * directory that already holds a pair's output is a different thing: the
 * directory still has the **old** pair's lessons / route facts ⇒ the treatment
 * arm would inject *those* **plus** the new control's ⇒ **the dose would be
 * bigger than the first attempt's** ⇒ that pair's treatment is not the same
 * treatment as the other pairs' ⇒ the comparison would mix in "more memory".
 *
 * ⇒ **Every pair starts from zero**: the pair's dose is exactly what **this
 * pair's** control arm produced.
 *
 * Only the **memory** ledgers are cleared — `metrics.jsonl` is a **record**
 * ("what happened in this cell") and must survive, so an excluded attempt
 * stays visible and named.
 */
export function resetMemoryLedger(dataDir: string): void {
	for (const name of MEMORY_LEDGER_FILES) {
		const path = ledgerPath(dataDir, name);
		if (existsSync(path)) rmSync(path, { force: true });
	}
}
