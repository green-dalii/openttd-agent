/**
 * Unit tests — a **failed** run must not leave the game process behind.
 *
 * 背景（2026-11-29，用户报告的真机事故）：
 *   ① 页面上点 Start ⇒ serve 起了一局 ⇒ **游戏进程已经起来了**；
 *   ② 这一局随后因为"模型不认识"而失败（`runAgent` 在建 brain 时抛错）；
 *   ③ 但失败路径**没有停游戏进程** ⇒ 进程继续占着 admin/game 端口；
 *   ④ 于是用户的**下一次** e2e 看到的是
 *      `Could not start: ports: already in use: 3977, 3979` ——
 *      一个**和真正原因无关**的错误（真正原因是上一局失败了）。
 *
 * 也就是说：**失败的局必须收尾**（把进程停掉），否则下一局会被"端口占用"
 * 这个假症状挡住，用户会去查一个根本没问题的地方。
 *
 * 契约（本文件锁住）：
 *   - `runAgent` 的游戏生命周期被 try/finally 包住（finally 里停进程）；
 *   - finally 里一定调 `mgr.stop()`；
 *   - `teardown()` 用**自己的**幂等标志，而不是 `stopRequested`（后者由 Ctrl-C
 *     也会置位 ⇒ 用它做守卫会让"用户按了 Ctrl-C"这条路径整个跳过收尾）。
 *
 * 为什么用静态守卫：这一步在真机上才看得见（进程真的还在），
 * 而单测跑不到 Squirrel ⇒ 锁住"失败路径必须收尾"这件事的**形状**。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const RUNNER = "src/agent/runner.ts";

/** 去掉注释（注释里会故意提到被禁的写法 —— 那是给下一个读者的说明）。 */
function stripComments(src: string): string {
	return src.replace(/\/\*[\*\/][\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** 某个函数的函数体（大括号配平）。 */
function functionBody(src: string, signature: string): string {
	const start = src.indexOf(signature);
	expect(start, `runner.ts 里找不到 ${signature}`).toBeGreaterThan(-1);
	// Skip the parameter list first: a default value like `= {}` would
	// otherwise be mistaken for the body.
	let p = src.indexOf("(", start);
	let parens = 0;
	for (; p < src.length; p++) {
		if (src[p] === "(") parens++;
		else if (src[p] === ")") {
			parens--;
			if (parens === 0) break;
		}
	}
	let i = src.indexOf("{", p);
	let depth = 0;
	for (; i < src.length; i++) {
		if (src[i] === "{") depth++;
		else if (src[i] === "}") {
			depth--;
			if (depth === 0) return src.slice(start, i + 1);
		}
	}
	throw new Error(`${signature} 的函数体没有配平`);
}

describe("失败的局必须收尾（否则下一局被'端口占用'挡住）", () => {
	const src = stripComments(readFileSync(RUNNER, "utf8"));
	const wrapper = functionBody(src, "export async function runAgent(");
	const episode = functionBody(src, "async function runEpisode(");

	it("runAgent 把这一局包在 try/finally 里（finally 是唯一能保证'每条路径都收尾'的结构）", () => {
		expect(wrapper, "runAgent 里没有 try/finally —— 失败路径会漏掉进程").toMatch(
			/try\s*\{[\s\S]*\}\s*finally\s*\{/,
		);
	});

	it("finally 里停掉游戏进程", () => {
		const finallyBlock = wrapper.slice(wrapper.lastIndexOf("finally"));
		expect(finallyBlock, "finally 里没有停进程").toMatch(/mgr\.stop\(\)/);
	});

	it("teardown() 用自己的幂等标志，不复用 stopRequested（Ctrl-C 会跳过收尾）", () => {
		expect(episode, "teardown 还在用 stopRequested 做幂等守卫").not.toMatch(
			/if\s*\(stopRequested\s*&&\s*!web\)\s*return/,
		);
		expect(episode, "teardown 没有自己的幂等标志").toMatch(/if\s*\(tornDown\)\s*return/);
	});

	it("buildBrain 在游戏起来之后调用（所以它失败时进程已经在跑）", () => {
		// This is why the leak was possible at all: the brain is built AFTER
		// the game booted. A failure there must not strand the process.
		const brainAt = episode.indexOf("buildBrain(");
		const gameAt = episode.indexOf("mgr.start()");
		expect(brainAt, "runEpisode 里找不到 buildBrain").toBeGreaterThan(-1);
		expect(gameAt, "runEpisode 里找不到 mgr.start()").toBeGreaterThan(-1);
		expect(brainAt, "buildBrain 在游戏启动之前（那这次泄漏就不成立）").toBeGreaterThan(gameAt);
	});
});
