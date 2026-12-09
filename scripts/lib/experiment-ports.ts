/**
 * 批量实验的**端口**（纯函数，无 IO）。
 *
 * 职责：算出这一批实验该用哪一对 admin / game 端口。
 *
 * 为什么需要它（2026-12-09 真机）：**同一台机器上有两个使用者**——
 *   ① 交互式 Dashboard（`pnpm run cli --serve`）⇒ 页面上点「开始」起游戏；
 *   ② 批量实验 runner（`scripts/run-experiment.ts`）⇒ 一批接一批地跑对照。
 * 两者**都**用 `loadConfig` 的默认端口（3977 / 3979）⇒ 只要有一个批次在跑，
 * Dashboard 的「开始」就必然失败 ⇒ 报错点名占用者（`.../pair-1-seed11/openttd`）
 * ⇒ 人以为自己撞上了别人的东西，其实撞上的是**自己的另一个使用者**。
 *
 * ⇒ 规则：**两个使用者各占一段端口**。Dashboard 的默认不动（那是操作者脚本里
 * 写着的地址，改了会打断现有用法）；实验默认用自己的段（4977 / 4979）。
 * 操作者**显式**设了 `OPENTTD_ADMIN_PORT` / `OPENTTD_GAME_PORT` 就尊重它
 * （那是他的选择；撞了时报错会点名持有者）。
 *
 * 禁止: 不要在这里「自动找一个空闲端口」——端口是**事实**（要写进 manifest、
 * 要能被 rcon 连上），静默换端口会让日志与现实对不上。
 */

/** 这一批实验用的两个端口。 */
export interface ExperimentPorts {
	/** The admin port the game listens on. */
	readonly adminPort: number;
	/** The game port the client connects to. */
	readonly gamePort: number;
}

/** The experiment runner's own port range (the dashboard keeps 3977/3979). */
export const EXPERIMENT_ADMIN_PORT = 4977;
export const EXPERIMENT_GAME_PORT = 4979;

/** Read one port from the environment, or fall back to the experiment default. */
function port(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
	const raw = env[key];
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
	return n;
}

/**
 * The ports this batch should use.
 *
 * 显式设置的环境变量优先；否则用实验自己的段（**不与** Dashboard 的默认相同）。
 */
export function experimentPorts(env: NodeJS.ProcessEnv = process.env): ExperimentPorts {
	return {
		adminPort: port(env, "OPENTTD_ADMIN_PORT", EXPERIMENT_ADMIN_PORT),
		gamePort: port(env, "OPENTTD_GAME_PORT", EXPERIMENT_GAME_PORT),
	};
}
