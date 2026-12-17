/**
 * Fork wiring guards (2026-12-17): the counterfactual fork must start **both**
 * arms from the same savegame, and only the memory state may differ.
 *
 * Why a guard: the fork's whole premise is "same world, same decision point,
 * only the model/memory changed" (#106: the engine side is reproducible, but
 * a script's own state does not travel in a savegame - so both arms must
 * load it). If a future refactor drops the `-g` pass-through, silently starts
 * a fresh map, or injects the dose into the wrong arm, the probe would
 * measure two unrelated games and call it a fork.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const runner = readFileSync(path.join(repo, "src/agent/runner.ts"), "utf8");
const probe = readFileSync(path.join(repo, "scripts/fork-probe.ts"), "utf8");

describe("fork 接线：两臂必须从同一存档起步", () => {
	it("agent runner 把 cfg.savegame 传成 -g（唯一的传参处）", () => {
		expect(runner).toContain('cfg.savegame ? ["-g", cfg.savegame] : []');
	});

	it("探针：prefix 用 --no-memory 跑出共享前缀，两臂都从存档副本起步", () => {
		expect(probe).toContain('"--savegame"');
		expect(probe).toContain('"--no-memory"');
		// 同一份存档复制到两臂（字节相同 ⇒ 同一起点世界）。
		expect(probe).toContain("copyFileSync");
	});

	it("探针：剂量只进 treatment 臂（同一个快照），control 臂保持零记忆", () => {
		expect(probe).toContain("restoreMemoryLedger(armBDir");
		expect(probe).toContain("snapshotMemoryLedger");
	});

	it("探针：每段都显式给墙钟安全帽（只给超时不够——2003 的 armB 差 3 日被截断整对作废）", () => {
		expect(probe).toContain('"--demo-seconds"');
	});

	it("探针：判决走产品配对代码（deliveredRun 轴），不自己算 CV", () => {
		expect(probe).toContain("pairedArmComparison");
		expect(probe).toContain('"deliveredRun"');
	});
});
