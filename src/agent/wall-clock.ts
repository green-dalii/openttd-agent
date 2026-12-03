/**
 * The experiment runner's **wall clock** — how long one run may take.
 *
 * 职责: 算出「一局实验的墙钟上限」。**为什么它要跟着视界走**：墙钟只是**安全
 *   上限**，真正的测量单位是**模拟游戏日**（SPEC §10.68/§10.69）。但一个**为短局
 *   定的**墙钟会把长视界的一局**截断**在途中 ⇒ 那一局不可比（`reachedHorizon=
 *   false` ⇒ 具名排除）⇒ 整对作废 ⇒ 一整局的配额白花。
 *
 * 现象（2026-12-03 真机）：`--game-days 400` 的一局在**第 77 个游戏日**被截断
 * （runner 的默认是 900 秒 —— 那是为 180/300 日短局定的；400 日 + 决策节拍实测
 * 需要 1057–1466 秒，`/tmp/d154b` 的三局）。
 *
 * 规则：① 声明了视界 ⇒ 墙钟按**视界**推（每天多少秒 + 一点余量）；
 * ② 用户显式给了 `--demo-seconds` ⇒ **听用户的**（他可能知道自己的机器多快）；
 * ③ 没有视界 ⇒ 900 秒不变（短局模式的老行为）。
 * 禁止: 不用这个数去判断「一局的数据好不好」—— 那是视界（游戏日）的事。
 */

/** The wall-clock cap for a run with no declared horizon (the old default). */
export const DEFAULT_WALL_SECONDS = 900;

/**
 * How many wall-clock seconds one simulated game day is worth.
 *
 * Measured (2026-12-02/03, seed 11, 400-day horizon, 3 decisions, 30-day
 * cadence): 1057 / 1419 / 1466 seconds for 400 game days ⇒ 2.6–3.7 s/day.
 * 4 s/day is the round number above the measured maximum, and the extra
 * headroom matters because the **decision pauses** (the world is frozen while
 * the model thinks) eat wall clock that the day count does not show.
 */
export const WALL_SECONDS_PER_GAME_DAY = 4;

/** Extra wall clock on top of the per-day estimate (the pauses, the start-up). */
export const WALL_SECONDS_MARGIN = 300;

export interface WallClockInput {
	/** The declared simulated horizon (undefined = no horizon). */
	gameDays?: number;
	/** The operator's explicit wall clock (wins when set). */
	demoSeconds?: number;
}

/**
 * The wall-clock cap for one run (seconds).
 *
 * `demoSeconds` wins when it is set: the operator may know their machine is
 * faster or slower than the measured default. Otherwise the cap follows the
 * declared horizon, so a run can actually reach the horizon it declares.
 */
export function wallClockSecondsFor(input: WallClockInput): number {
	const explicit = Number(input.demoSeconds);
	if (Number.isFinite(explicit) && explicit > 0) return explicit;
	const days = Number(input.gameDays);
	if (Number.isFinite(days) && days > 0) {
		return Math.ceil(days * WALL_SECONDS_PER_GAME_DAY + WALL_SECONDS_MARGIN);
	}
	return DEFAULT_WALL_SECONDS;
}
