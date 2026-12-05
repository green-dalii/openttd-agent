import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readReflectionRecords, reflectionStats } from "../../src/evolution/reflection-stats.js";
import { listSessions } from "../../src/agent/session-store.js";
import { pairDirName } from "../../src/evolution/pair-layout.js";

/**
 * P0-2：**一个数据源范围**的守卫（2026-12-04）。
 *
 * 背景（真机事故，两次）：
 *   ① 会话索引只读实验**根目录** ⇒ `/api/sessions` 返回 0 局，而同屏的台账
 *      明明有 8 局 ⇒ 「同一屏两个真相」（A1/A2/A3）。
 *   ② 同一类漏洞还在产品代码里：`readReflectionRecords` 直接读
 *      `<dataDir>/sessions` ⇒ 实验 runner 自己的判决（`run-experiment.ts` 的
 *      `reflectionStats(args.dir)`）**看不见任何一局**。
 *
 * 根因不是「少读了一个目录」，是**每个读盘路径各自决定范围** ⇒
 * 规则必须落在**一份**范围（`src/evolution/pair-layout.ts::ledgerDirs`），
 * 并且**每个**读盘路径都得走它。
 *
 * 这道守卫有**两半**：
 *   ① **行为**：所有「列出这一批局」的读盘路径，对同一个实验根目录必须
 *      给出**同一份**局清单（行为断言 ⇒ 比 grep 源码强）。
 *   ② **形状**：`src/` 里任何 `readdirSync` 都必须在一个**导入了
 *      `ledgerDirs`** 的文件里（或在静态资源白名单里）⇒ 下一次有人新写一个
 *      读盘路径时会被当场抓住，而不是等真机再暴露一次。
 */

/** One run in a root: the session dir + the root's session index. */
function writeRun(root: string, id: string, rows: unknown[]): void {
	const dir = path.join(root, "sessions", id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, startedAt: 1_000, status: "completed" }));
	writeFileSync(
		path.join(dir, "audit.jsonl"),
		rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n",
		"utf8",
	);
	const index = path.join(root, "sessions", "index.json");
	mkdirSync(path.join(root, "sessions"), { recursive: true });
	writeFileSync(index, JSON.stringify({ sessions: [{ id, startedAt: 1_000, status: "completed" }] }));
}

/** An experiment root: one run in the root, one in each pair directory. */
function mkExperiment(): { root: string; ids: string[] } {
	const root = mkdtempSync(path.join(tmpdir(), "p0read-"));
	const ids: string[] = ["root-run"];
	writeRun(root, "root-run", [{ type: "reflection", ok: true, toolCalls: 1, retries: 0, lessonsSaved: 1 }]);
	for (const [i, seed] of [11, 22].entries()) {
		const pair = path.join(root, pairDirName(i + 1, seed));
		const id = `pair${i + 1}-run`;
		ids.push(id);
		writeRun(pair, id, [{ type: "reflection", ok: true, toolCalls: 2, retries: 0, lessonsSaved: 2 }]);
	}
	return { root, ids };
}

describe("P0-2：一个数据源范围（实验的每一对目录都在范围内）", () => {
	it("反思记录读**整批实验**：根目录 + 每一对目录", () => {
		const { root, ids } = mkExperiment();
		const records = readReflectionRecords(root);
		// 三个局（根 1 + 两对各 1）
		expect(records.length).toBe(ids.length);
		const stats = reflectionStats(root);
		expect(stats.runs).toBe(ids.length);
		expect(stats.toolCalls?.total).toBe(5);
	});

	it("会话索引与反思记录**看见同一批局**（同屏两个真相的老坑）", () => {
		const { root, ids } = mkExperiment();
		const sessions = listSessions(root).map((s) => s.id);
		const records = readReflectionRecords(root).length;
		expect(sessions.length).toBe(ids.length);
		expect(records).toBe(sessions.length);
	});

	it("不是实验根目录的 data dir **行为不变**（自己 + 没有对目录）", () => {
		const root = mkdtempSync(path.join(tmpdir(), "p0flat-"));
		writeRun(root, "only-run", [{ type: "reflection", ok: true, toolCalls: 1, retries: 0, lessonsSaved: 1 }]);
		expect(readReflectionRecords(root).length).toBe(1);
		expect(listSessions(root).length).toBe(1);
	});
});

describe("P0-2：形状守卫——src/ 里枚举目录的读盘路径必须走那份范围", () => {
	/** The static pages are not a ledger (the server serves its own assets). */
	const NOT_A_LEDGER = ["src/web/server.ts"];

	function tsFiles(dir: string): string[] {
		const out: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) out.push(...tsFiles(full));
			else if (entry.name.endsWith(".ts")) out.push(path.relative(process.cwd(), full));
		}
		return out;
	}

	it("任何 readdirSync 都在一个导入了 ledgerDirs 的文件里（或在白名单里）", () => {
		const offenders = tsFiles(path.join(process.cwd(), "src")).filter((file) => {
			const text = readFileSync(path.join(process.cwd(), file), "utf8");
			if (!text.includes("readdirSync")) return false;
			if (file === "src/evolution/pair-layout.ts") return false;
			if (NOT_A_LEDGER.includes(file)) return false;
			// The rule: the reader must take its scope from the shared range.
			return !text.includes("ledgerDirs");
		});
		expect(
			offenders,
			"枚举一个 data dir 的读盘路径必须走 `ledgerDirs`（src/evolution/pair-layout.ts）—— 否则它只读根目录，一批实验的局会静默消失",
		).toEqual([]);
	});
});
