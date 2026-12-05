/**
 * The layout of an experiment on disk.
 *
 * 职责: 回答两个问题，各只有**一份**答案：
 *   ① 实验 runner 给**每一对**建的那个目录叫什么（`pair-<序号>-seed<种子>`）；
 *   ② 一个 data dir 的**台账**散在哪些目录里（它自己 + 它下面的每一对目录）。
 *
 * 为什么需要它（2026-12-03 真机）：D137 起，实验 runner 给每一对一个自己的
 * data dir（**剂量不能跨对**）⇒ 一个实验的度量行**散在那些子目录里**。
 * 而 Dashboard 的 evolution hook 只读**一个** dir ⇒ 指着实验根目录时页面读到
 * **0 局、0 对** ⇒ 「配对面板」在一整批实验上永远是空的。
 *
 * 为什么放在 `src/` 而不是 `scripts/`：**runner 与服务端都要用**这份规则
 * ⇒ 它是产品事实，不是脚本的私有约定 ⇒ 放在产品代码里，脚本 import 它
 * （C1：两份实现同一个概念 = 会漂移）。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The directory name of one pair: `pair-<index>-seed<seed>`. */
export function pairDirName(index: number, seed: number): string {
	return `pair-${index}-seed${seed}`;
}

/** The pair directories under an experiment root (sorted, existing ones only). */
export function pairDirs(root: string): string[] {
	let names: string[] = [];
	try {
		names = readdirSync(root);
	} catch {
		return [];
	}
	return names
		.filter((name) => /^pair-\d+-seed-?\d+$/.test(name))
		.sort()
		.map((name) => join(root, name))
		.filter((dir) => existsSync(dir));
}

/**
 * The **inverse** of `pairDirName`: what a pair directory's name says.
 *
 * 为什么需要（2026-12-04）：Dashboard 要把一批实验的局**按对分组**，而「一对」
 * 的身份就是这个目录名（**不是种子** —— 同一张地图可以被重跑成另一对）。
 * 命名规则只有一份 ⇒ 解析也得只有一份（否则 runner 改了命名，页面就认不出对）。
 */
export function parsePairDirName(name: string): { index: number; seed: number } | null {
	const m = /^pair-(\d+)-seed(-?\d+)$/.exec(name);
	if (!m) return null;
	return { index: Number(m[1]), seed: Number(m[2]) };
}

/**
 * The dirs whose ledgers belong to one data dir: **itself** plus every pair
 * directory under it.
 *
 * The root comes first: a data dir that holds its own runs (not an experiment
 * root) keeps behaving exactly as before.
 */
export function ledgerDirs(dataDir: string): string[] {
	return [dataDir, ...pairDirs(dataDir)];
}
