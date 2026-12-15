import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 批次日志与 Dashboard 必须说的是**同一批账本**（2026-12-13）。
 *
 * 背景：跑完一批实验后，runner 的末尾判决只算**这一批**的对，而 Dashboard 读
 * **整个实验根目录**（`ledgerDirs`）⇒ 读者手上出现**两个数**：日志里的
 * 「2 对 / CV 182% / 需 1319 对」与页面上的「6 对 / CV 85% / 需 290 对」。
 * 两个数**都能从盘上重算**（D187 的要求），但它们是**两个范围** ⇒ 读者不知道
 * 自己看的是哪个 ⇒ 「同一屏两个事实真相」的一个新变体。
 *
 * 规则：**两个范围都写出来，各自标明范围**。不是"多报一个数"，是让读者能对上
 * 页面上的那个数。
 *
 * 这道守卫是**形状**守卫（读源码）：runner 的末尾判决必须走**那份共享范围**
 * （`ledgerDirs`），下一次有人把它改回「只算这一批」时会被当场抓住。
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const runner = readFileSync(path.join(repo, "scripts/run-experiment.ts"), "utf8");

describe("批次日志与页面的口径", () => {
	it("末尾判决走的是整个实验根目录（与 Dashboard 同一份账本）", () => {
		expect(runner).toContain("evolutionViewForDirs(ledgerDirs(args.dir), args.vary)");
	});

	it("两个范围各自标明自己是哪个范围", () => {
		expect(runner).toContain("scope: this batch only");
		expect(runner).toContain("scope: every pair in the experiment root");
	});
});

describe("批次日志：整个实验口径下，每根轴都报一行", () => {
	it("whole-experiment 段打印 pairedByAxis（否则日志只看得到最贵的主轴就误判买不起）", () => {
		expect(runner).toContain("whole.pairedByAxis");
		expect(runner).toContain("formatPairedArmAxisReport");
	});
});

describe("批次开始前，账本先修好", () => {
	it("整个实验的每一对都从快照补回缺的行（度量行会丢 ⇒ 盘上会少掉一对）", () => {
		// 2026-12-13 真机：seed 33 那一对的两行在仓库之外没了 ⇒ 盘上从**六对**
		// 掉到**四对** ⇒ 判决（均值、CI、所需对数）全变了 ⇒ 而页面上看不出
		// 少了什么。⇒ 快照是那份行的备份 ⇒ 批次开始前把缺的行补回去。
		expect(runner).toContain("pairDirs(args.dir)");
		expect(runner).toContain("restorePairLedger(args.dir, dir)");
		expect(runner).toContain("restored from the snapshot");
	});
});
