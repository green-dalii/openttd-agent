/**
 * Unit tests — the CLI must actually **accept** every knob it advertises.
 *
 * 背景（2026-11-30）：`--context-budget-tokens` 被写在了 `--tool-budget` 的 case 里
 * （少了自己的 `case` 标签）⇒ 这个旗标**从来不是旗标**：用户敲它 ⇒
 * `FATAL: unknown option`；而 `--tool-budget 5` 会顺手把**下一个参数**当成上下文预算
 * 吃掉 ⇒ 两个旋钮互相污染。
 *
 * 为什么要有这个守卫：**旋钮写进帮助文本 ≠ 旋钮能用**。一个"能声明但不能用"的
 * 旋钮比没有旋钮更坏 —— 实验会"跑了"一个其实没生效的设置。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseArgs } from "../../src/cli/run.js";

const SRC = readFileSync(new URL("../../src/cli/run.ts", import.meta.url), "utf8");

describe("CLI 的旋钮旗标：声明了就要能用", () => {
	it("每个旋钮旗标都有自己的 case（不能寄生在别人的 case 里）", () => {
		for (const flag of [
			"--tool-budget",
			"--context-budget-tokens",
			"--thinking",
			"--llm-token-limit",
			"--savegame",
		]) {
			const cases = SRC.match(new RegExp(`case "${flag.replace(/-/g, "\\-")}":`, "g")) ?? [];
			expect(cases.length, `${flag} 没有自己的 case`).toBe(1);
		}
	});

	it("--context-budget-tokens 被解析成它自己的旋钮（不偷别人的参数）", () => {
		const args = parseArgs(["--agent", "--context-budget-tokens", "24000"]);
		expect(args.contextBudgetTokens).toBe(24000);
		expect(args.toolBudget).toBeUndefined();
		expect(args.decisionBudget).toBeUndefined();
	});

	it("--tool-budget 不再吃掉下一个参数", () => {
		const args = parseArgs(["--agent", "--tool-budget", "7"]);
		expect(args.toolBudget).toBe(7);
		expect(args.contextBudgetTokens).toBeUndefined();
	});

	it("--savegame 被解析成它自己的旋钮（fork 从存档开局）", () => {
		const args = parseArgs(["--agent", "--savegame", "/tmp/fork/arm-a.sav"]);
		expect(args.savegame).toBe("/tmp/fork/arm-a.sav");
		expect(args.seed).toBeUndefined();
	});

	it("--savegame 不传时是 undefined（默认新图）", () => {
		expect(parseArgs(["--agent"]).savegame).toBeUndefined();
	});

	it("非整数直接报错（静默回退会让『我们跑了预算 12』变成谎话）", () => {
		expect(() => parseArgs(["--agent", "--context-budget-tokens", "1.5"])).toThrow(/integer/);
	});
});
