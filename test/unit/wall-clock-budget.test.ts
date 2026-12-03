/**
 * The experiment runner's **wall clock** must not truncate a declared horizon.
 *
 * 现象（2026-12-03 真机）：`--game-days 400` 的一局在**第 77 个游戏日**被墙钟上限
 * 截断（"wall-clock cap reached after 77 game days (horizon 400 NOT reached)"）
 * ⇒ 这一局**不可比**（`reachedHorizon=false` ⇒ `metricExclusion` 具名排除）
 * ⇒ 整对作废 ⇒ **一整局的配额白花**。
 *
 * 根因：runner 的 `--demo-seconds` 默认 **900 秒**，而这个上限是**为 180/300 日短局
 * 定的**；400 日 + 决策节拍（模型思考时世界冻结 ⇒ 墙钟被冻结吃掉）需要的是它的
 * **好几倍**。⇒ 墙钟默认值必须**跟着视界走**，否则「声明的视界」只是一个愿望。
 *
 * 规则：① 声明了 `--game-days` 时，墙钟默认按**视界**推（每天多少秒）；
 * ② 显式给了 `--demo-seconds` 时**听用户的**（他可能知道自己的机器多快）；
 * ③ 没有视界（`--demo-seconds` 模式）⇒ 900 秒不变。
 */

import { describe, expect, it } from "vitest";
import {
	DEFAULT_WALL_SECONDS,
	wallClockSecondsFor,
} from "../../src/agent/wall-clock.js";

describe("墙钟上限必须跟着视界走（D160）", () => {
	it("声明了视界 ⇒ 墙钟按视界推，而不是那个为短局定的 900 秒", () => {
		// 400 日的一局实测需要 1057–1466 秒（/tmp/d154b 的三局）。
		const s = wallClockSecondsFor({ gameDays: 400 });
		expect(s).toBeGreaterThan(1400);
		expect(s).toBeGreaterThan(DEFAULT_WALL_SECONDS);
	});

	it("视界更长 ⇒ 墙钟更长（单调）", () => {
		expect(wallClockSecondsFor({ gameDays: 400 })).toBeGreaterThan(
			wallClockSecondsFor({ gameDays: 200 }),
		);
	});

	it("用户显式给了墙钟 ⇒ 听用户的（他可能知道自己的机器多快）", () => {
		expect(wallClockSecondsFor({ gameDays: 400, demoSeconds: 60 })).toBe(60);
	});

	it("没有视界 ⇒ 900 秒不变（短局模式的老行为）", () => {
		expect(wallClockSecondsFor({})).toBe(900);
	});
});
