/**
 * 每一对的**度量行快照** —— 度量行会丢，所以每跑完一对就复制一份。
 *
 * 现象（2026-12-13 实测，实验根目录 `/tmp/n1new`）：seed 55 那一对的
 * `evolution/metrics.jsonl` 与 session 产物**都不在了**（目录里只剩 `stages/`），
 * 而同一批的其它对**完好** ⇒ 度量行会**在仓库之外**被删掉（D179 的现象，
 * 根因至今未知）。后果很直接：那一对**无法参与配对统计**，于是
 * 「六对、均值 +12.71」这个结论**无法从盘上的账本复现**（盘上只有五对，
 * 均值 +8.23）⇒ 结论与数据对不上。
 *
 * 规则（防御性，不改口径）：**跑完一对就把它的度量行复制一份**到实验根目录的
 * `ledger-snapshots/<对名>/metrics.jsonl` ⇒ 原目录的行没了，快照还在 ⇒
 * 分析可以从快照重建。
 *
 * 边界：
 *   - 快照是**副本**，不是事实源：页面的读数仍然读活的账本（D137 的目录布局
 *     是产品事实），快照只用来**恢复**被删掉的行；
 *   - 快照**不参与**配对统计，除非有人显式从它重建账本（那一步要留痕）；
 *   - 没有度量行就不写快照（不制造空文件冒充"这一对跑过"）。
 */

import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { toGameMetric } from "../../src/evolution/metrics.js";

function writeFileAtomic(file: string, content: string): void {
	const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, file);
}

/** The snapshots live beside the pair directories, in their own namespace. */
export const LEDGER_SNAPSHOT_DIR = "ledger-snapshots";

/** The metric ledger of one data dir (a pair directory, or the root). */
export function ledgerFile(dataDir: string): string {
	return join(dataDir, "evolution", "metrics.jsonl");
}

/** Where a pair's ledger snapshot is kept inside the experiment root. */
export function snapshotPath(root: string, pairDir: string): string {
	return join(root, LEDGER_SNAPSHOT_DIR, basename(pairDir), "metrics.jsonl");
}

/**
 * Copy a pair's metric ledger into the snapshot area.
 *
 * Returns the snapshot path, or null when the pair has no ledger yet (nothing
 * to protect - and an empty snapshot would look like "this pair ran").
 */
export function snapshotPairLedger(root: string, pairDir: string): string | null {
	const source = ledgerFile(pairDir);
	if (!existsSync(source)) return null;
	const target = snapshotPath(root, pairDir);
	mkdirSync(join(root, LEDGER_SNAPSHOT_DIR, basename(pairDir)), { recursive: true });
	copyFileSync(source, target);
	return target;
}

/**
 * The metric rows of a pair's ledger (one object per line).
 *
 * Malformed lines are skipped rather than fatal: a snapshot is a **recovery
 * aid**, and a broken line must not stop the recovery of the rest.
 */
export function readLedgerRows(file: string): Record<string, unknown>[] {
	if (!existsSync(file)) return [];
	const rows: Record<string, unknown>[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const text = line.trim();
		if (!text) continue;
		try {
			const parsed = JSON.parse(text) as unknown;
			if (parsed && typeof parsed === "object") rows.push(parsed as Record<string, unknown>);
		} catch {
			// 一行坏了就跳过这一行（其余行仍然可用）
		}
	}
	return rows;
}

/** Where a pair's session metas are kept inside the snapshot area. */
export function metaSnapshotDir(root: string, pairDir: string): string {
	return join(root, LEDGER_SNAPSHOT_DIR, basename(pairDir), "meta");
}

/**
 * Copy a pair's **session metas** into the snapshot area.
 *
 * Why the metas too (2026-12-13 实测)：度量行会丢，但**每一局的 meta.json 里有
 * 这一局的全部读数**（`outcome.operatingProfitPerDay` / `deliveredRun` /
 * `simulatedDays` …）⇒ 度量行丢了，**读数还能从 meta 重建**（见
 * `rebuildPairLedgerFromMetas`）。⇒ 快照要同时留两样：行（省事）与 meta（能重建）。
 */
export function snapshotPairSessionMeta(root: string, pairDir: string): number {
	const sessions = join(pairDir, "sessions");
	if (!existsSync(sessions)) return 0;
	const target = metaSnapshotDir(root, pairDir);
	let copied = 0;
	for (const entry of readdirSync(sessions)) {
		const meta = join(sessions, entry, "meta.json");
		if (!existsSync(meta)) continue;
		mkdirSync(target, { recursive: true });
		copyFileSync(meta, join(target, `${entry}.json`));
		copied += 1;
	}
	return copied;
}

/**
 * Rebuild the metric rows of a pair from its snapshotted session metas.
 *
 * Why: the metric row is **derived** from the session meta (`toGameMetric` is
 * the one implementation of that projection) ⇒ the meta is enough to rebuild
 * the row **exactly** ⇒ a lost ledger is a lost *file*, not lost *facts*.
 *
 * The rebuilt row carries the same `arm` as the meta ⇒ the pairing still sees
 * which arm the run was (the injection counts are not in the meta, but the
 * pairing uses the arm when the row has one).
 *
 * Returns the number of rows written.
 */
export function rebuildPairLedgerFromMetas(root: string, pairDir: string): number {
	const dir = metaSnapshotDir(root, pairDir);
	if (!existsSync(dir)) return 0;
	const live = ledgerFile(pairDir);
	const byId = new Map<string, Record<string, unknown>>();
	for (const row of readLedgerRows(live)) {
		const id = typeof row.id === "string" ? row.id : JSON.stringify(row);
		byId.set(id, row);
	}
	let added = 0;
	for (const entry of readdirSync(dir)) {
		if (!entry.endsWith(".json")) continue;
		let meta: unknown;
		try {
			meta = JSON.parse(readFileSync(join(dir, entry), "utf8"));
		} catch {
			continue;
		}
		if (!meta || typeof meta !== "object") continue;
		const id = String((meta as { id?: unknown }).id ?? "");
		if (!id || byId.has(id)) continue;
		const row = toGameMetric(meta as never) as unknown as Record<string, unknown>;
		byId.set(id, row);
		added += 1;
	}
	if (added === 0) return 0;
	const body = [...byId.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
	mkdirSync(join(pairDir, "evolution"), { recursive: true });
	writeFileAtomic(live, body);
	return added;
}

/**
 * Put a snapshot back into a pair's ledger, **without** losing what is there.
 *
 * Why "without losing": the ledger is a **record**; restoring must not drop
 * rows that the live ledger has and the snapshot does not (a rerun appends).
 * ⇒ rows are merged by their `id` (the ledger's own identity). The **live**
 *   row wins for the same id (it carries the dose and the arm; a snapshot
 *   taken from a rebuilt meta may not) ⇒ the merge never **appends** a second
 *   row with an id the ledger already has (two rows with one id ⇒ the reader's
 *   tie-break decides which one the pairing sees ⇒ the measurement changes
 *   silently).
 *
 * Returns the number of rows **restored** (0 = the ledger was complete).
 */
export function restorePairLedger(root: string, pairDir: string): number {
	const snapshot = snapshotPath(root, pairDir);
	if (!existsSync(snapshot)) return 0;
	const live = ledgerFile(pairDir);
	const byId = new Map<string, Record<string, unknown>>();
	for (const row of readLedgerRows(live)) {
		const id = typeof row.id === "string" ? row.id : JSON.stringify(row);
		byId.set(id, row);
	}
	let restored = 0;
	for (const row of readLedgerRows(snapshot)) {
		const id = typeof row.id === "string" ? row.id : JSON.stringify(row);
		if (byId.has(id)) continue;
		byId.set(id, row);
		restored += 1;
	}
	if (restored === 0) return 0;
	const body = [...byId.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
	mkdirSync(join(pairDir, "evolution"), { recursive: true });
	writeFileAtomic(live, body);
	return restored;
}
