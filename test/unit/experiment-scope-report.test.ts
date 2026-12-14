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
