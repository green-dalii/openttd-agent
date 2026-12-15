/**
 * 度量行会丢 ⇒ 每跑完一对就留一份快照（scripts/lib/ledger-snapshot.ts）。
 *
 * 现象（2026-12-13 实测）：实验根目录里 seed 55 那一对的 `metrics.jsonl`
 * 与 session 产物**都不在了**（只剩截图），同一批的其它对完好 ⇒ 度量行会
 * 在仓库之外被删掉（D179）。后果：**「六对」这个结论无法从盘上的账本复现**
 * （盘上只有五对）⇒ 结论与数据对不上。
 *
 * 这条测试钉住三件事：
 *   ① 快照是**副本**，没有度量行就不写（不制造空文件冒充"跑过"）；
 *   ② 快照**不参与**统计（它是恢复工具，不是第二个事实源）；
 *   ③ 恢复时**不丢**活账本里已有的行（重跑会追加 ⇒ 恢复只能补，不能覆盖）。
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LEDGER_SNAPSHOT_DIR,
	readLedgerRows,
	rebuildPairLedgerFromMetas,
	restorePairLedger,
	snapshotPairLedger,
	snapshotPairSessionMeta,
	snapshotPath,
} from "../../scripts/lib/ledger-snapshot.js";

function dirs(): { root: string; pair: string } {
	const root = mkdtempSync(join(tmpdir(), "ledger-snap-"));
	const pair = join(root, "pair-1-seed77");
	mkdirSync(join(pair, "evolution"), { recursive: true });
	return { root, pair };
}

function writeRows(pair: string, rows: Record<string, unknown>[]): void {
	writeFileSync(
		join(pair, "evolution", "metrics.jsonl"),
		rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
		"utf8",
	);
}

describe("度量行快照（度量行会丢，所以每对留一份）", () => {
	it("跑完一对就把它的度量行复制到实验根目录的快照区", () => {
		const { root, pair } = dirs();
		writeRows(pair, [{ id: "a", seed: 77 }, { id: "b", seed: 77 }]);
		const target = snapshotPairLedger(root, pair);
		expect(target).not.toBeNull();
		expect(existsSync(snapshotPath(root, pair))).toBe(true);
		// The snapshot lives in its own namespace (a pair dir named like this
		// must not be mistaken for a pair by `pairDirs`).
		expect(snapshotPath(root, pair).includes(LEDGER_SNAPSHOT_DIR)).toBe(true);
		expect(readLedgerRows(snapshotPath(root, pair)).length).toBe(2);
		rmSync(root, { recursive: true, force: true });
	});

	it("没有度量行就不写快照（空快照会冒充「这一对跑过」）", () => {
		const { root, pair } = dirs();
		expect(snapshotPairLedger(root, pair)).toBeNull();
		expect(existsSync(snapshotPath(root, pair))).toBe(false);
		rmSync(root, { recursive: true, force: true });
	});

	it("恢复时补回缺的行，但不丢活账本里已有的行", () => {
		const { root, pair } = dirs();
		writeRows(pair, [{ id: "a", seed: 77 }]);
		snapshotPairLedger(root, pair);
		// The live ledger loses a row (the phenomenon), and gains another one
		// (a rerun appends).
		writeRows(pair, [{ id: "b", seed: 77 }]);
		const count = restorePairLedger(root, pair);
		// 补回的是**缺的那一行**（活账本已有的那行不算）。
		expect(count).toBe(1);
		const ids = readLedgerRows(join(pair, "evolution", "metrics.jsonl")).map((r) => r.id);
		expect(ids.sort()).toEqual(["a", "b"]);
		// **同一个 id 只能有一行**（2026-12-13 真机）：两行同名 ⇒ 读者按
		// "同 id 取最新"挑哪一行是不确定的 ⇒ 配对可能悄悄换掉一对。
		expect(new Set(ids).size).toBe(ids.length);
		rmSync(root, { recursive: true, force: true });
	});

	it("坏行只跳过它自己（快照是恢复工具，不能因为一行坏了就全废）", () => {
		const { root, pair } = dirs();
		writeRows(pair, [{ id: "a" }]);
		snapshotPairLedger(root, pair);
		const file = join(pair, "evolution", "metrics.jsonl");
		writeFileSync(file, '{bad json\n' + readFileSync(file, "utf8"), "utf8");
		expect(readLedgerRows(file).length).toBe(1);
		rmSync(root, { recursive: true, force: true });
	});

	it("会话 meta 也要留一份：度量行丢了，读数还能从 meta 重建", () => {
		const { root, pair } = dirs();
		// A session meta (the shape the server writes).
		const meta = {
			id: "run-a",
			seed: 77,
			mode: "agent",
			status: "completed",
			startedAt: 1000,
			endedAt: 2000,
			appVersion: "0.6.0",
			llm: { kind: "real", model: "MiniMax-M3.1-Flash" },
			arm: "treatment",
			totals: { decisions: 3, toolCalls: 9, usage: { totalTokens: 1000 } },
			outcome: { money: 1000, operatingProfitPerDay: 12.5, deliveredRun: 400, simulatedDays: 400 },
		};
		mkdirSync(join(pair, "sessions", "run-a"), { recursive: true });
		writeFileSync(join(pair, "sessions", "run-a", "meta.json"), JSON.stringify(meta), "utf8");
		expect(snapshotPairSessionMeta(root, pair)).toBe(1);

		// The metric row is gone (the phenomenon) ⇒ rebuild it from the meta.
		writeFileSync(join(pair, "evolution", "metrics.jsonl"), "", "utf8");
		expect(rebuildPairLedgerFromMetas(root, pair)).toBe(1);
		const rows = readLedgerRows(join(pair, "evolution", "metrics.jsonl"));
		expect(rows).toHaveLength(1);
		expect(rows[0]!.id).toBe("run-a");
		// The arm survives ⇒ the pairing still knows which arm the run was.
		expect(rows[0]!.arm).toBe("treatment");
		expect(rows[0]!.operatingProfitPerDay).toBe(12.5);
		rmSync(root, { recursive: true, force: true });
	});

	it("从 meta 重建的行带着**剂量**（剂量不在行里 ⇒ 重建出来的行会说「没注入」⇒ 那一对作废）", () => {
		const { root, pair } = dirs();
		const meta = {
			id: "run-a",
			seed: 77,
			mode: "agent",
			status: "completed",
			startedAt: 1,
			endedAt: 2,
			appVersion: "0.6.0",
			llm: { kind: "real", model: "MiniMax-M3.1-Flash" },
			arm: "treatment",
			// 剂量进 meta（2026-12-13）：meta 是事实，行是它的投影 ⇒ 重建的行
			// 必须带同一个剂量，否则它**不是同一行**（剂量 0 ⇒ treatment 臂被
			// 当成 control 臂 ⇒ 配对作废 ⇒ 样本悄悄变小）。
			memoryInjected: { lessonsInjected: 8, strategiesInjected: 0, routeFactsInjected: 15 },
			totals: { decisions: 3, toolCalls: 9, usage: { totalTokens: 1000 } },
			outcome: { money: 1000, operatingProfitPerDay: 12.5, deliveredRun: 400, simulatedDays: 400 },
		};
		mkdirSync(join(pair, "sessions", "run-a"), { recursive: true });
		writeFileSync(join(pair, "sessions", "run-a", "meta.json"), JSON.stringify(meta), "utf8");
		snapshotPairSessionMeta(root, pair);
		writeFileSync(join(pair, "evolution", "metrics.jsonl"), "", "utf8");
		expect(rebuildPairLedgerFromMetas(root, pair)).toBe(1);
		const rows = readLedgerRows(join(pair, "evolution", "metrics.jsonl"));
		expect(rows[0]!.arm).toBe("treatment");
		expect((rows[0]!.memory as { lessonsInjected: number }).lessonsInjected).toBe(8);
		expect((rows[0]!.memory as { routeFactsInjected: number }).routeFactsInjected).toBe(15);
		rmSync(root, { recursive: true, force: true });
	});

	it("重建**不覆盖**活账本里已有的行（重跑会追加）", () => {
		const { root, pair } = dirs();
		const meta = { id: "run-a", seed: 77, mode: "agent", status: "completed", startedAt: 1, outcome: {} };
		mkdirSync(join(pair, "sessions", "run-a"), { recursive: true });
		writeFileSync(join(pair, "sessions", "run-a", "meta.json"), JSON.stringify(meta), "utf8");
		snapshotPairSessionMeta(root, pair);
		writeRows(pair, [{ id: "run-a", seed: 77, money: 999 }]);
		rebuildPairLedgerFromMetas(root, pair);
		const rows = readLedgerRows(join(pair, "evolution", "metrics.jsonl"));
		expect(rows).toHaveLength(1);
		expect(rows[0]!.money).toBe(999);
		rmSync(root, { recursive: true, force: true });
	});
});

