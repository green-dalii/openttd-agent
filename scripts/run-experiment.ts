/**
 * Experiment matrix runner (Phase C-3).
 *
 * 职责: 把"M3 A/B"从手写 bash 循环变成一条命令：control 臂（--no-memory）与
 *   treatment 臂各跑 n 局，然后复用服务端规则（compareArms，src/evolution/metrics.ts）
 *   打印判定 —— 含 C-3 的 token/决策归一守卫。
 * 禁止: 在这里实现比较规则（唯一实现在 metrics.ts）；不自动清理 dataDir 之外的东西。
 *
 * 用法（实测模板）:
 *   pnpm exec tsx scripts/run-experiment.ts --dir /tmp/m3d --n 3 --demo-seconds 200 --seed 7
 *
 * 前置: <dir>/credentials.json + llm.json 已就位（复制自 /tmp/openttd-agent-data）。
 * 本脚本不做 preflight —— 它就是研究者自己跑的，失败会显式报错。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { cleanupGame } from "./lib/game-cleanup.js";
import { evolutionView, evolutionViewForDirs } from "../src/evolution/web-view.js";
import { ledgerDirs, pairDirs } from "../src/evolution/pair-layout.js";
import { degradationStats, deliveredOutcome, formatMetricStat, horizonIsComparable, MIN_COMPARABLE_HORIZON_DAYS , powerVerdict, learningCurve } from "../src/evolution/metrics.js";
import { reflectionStats } from "../src/evolution/reflection-stats.js";
import { formatPairedArmAxisReport, formatPairedArmReport } from "../src/evolution/paired-arms.js";
import { runTimeoutSeconds } from "./lib/run-timeout.js";
import { wallClockSecondsFor } from "../src/agent/wall-clock.js";
import { runCellWithRetry } from "./lib/cell-retry.js";
import { snapshotMemoryLedger, restoreMemoryLedger, resetMemoryLedger } from "./lib/memory-snapshot.js";
import { restorePairLedger, snapshotPairLedger, snapshotPairSessionMeta } from "./lib/ledger-snapshot.js";
import { experimentPorts } from "./lib/experiment-ports.js";
import { EXIT_RATE_LIMITED } from "../src/agent/provider-failure.js";
import { planPairs, plannedSeeds } from "./lib/pair-plan.js";

interface Args {
	dir: string;
	n: number;
	seconds: number;
	/** Simulated horizon in game days (G1); undefined = wall-clock only. */
	gameDays?: number;
	/** S1/G4 scenario; both arms MUST use the same one (comparability). */
	scenario?: "freeform" | "prebuilt";
	/**
	 * Token budget for the conversation (S6 knob). 0 = off.
	 *
	 * Why it is a knob and not a constant: it changes **what the model sees** ⇒
	 * it is part of the run's identity (manifest) ⇒ an A/B over budgets is only
	 * meaningful when both arms are told which budget they ran with.
	 */
	contextBudgetTokens?: number;
	/**
	 * The **action budget** (how many times the framework may ask the model).
	 *
	 * Why it travels to both arms: it decides how much each arm could act ⇒ two
	 * arms with different budgets are not comparable (D137). Same rule as the
	 * context budget: the knob is passed to **both** arms, so a comparison can
	 * say what budget it ran with.
	 */
	decisionBudget?: number;
	/**
	 * The **decision cadence** in game days (D152): the world stands still while
	 * the model thinks, so the decisions of two arms land on the same dates.
	 *
	 * Why it travels to both arms: the cadence decides **the window** each arm
	 * is measured over ⇒ two arms with different cadences are not comparable.
	 */
	decisionCadenceDays?: number;
	/**
	 * How long to wait before retrying a cell the provider's **quota** blocked
	 * (the preflight never started the game), and how many retries to spend.
	 *
	 * Why: the quota is a **rate limit** (it refills in ~20 minutes, measured) ⇒
	 * a blocked cell is a **lost slot**, not a broken sample ⇒ the batch waits.
	 */
	rateLimitWaitSeconds: number;
	rateLimitRetries: number;
	/**
	 * The hard wall-clock backstop per run (seconds). 0/unset = the run's own
	 * cap plus 10 minutes.
	 */
	runTimeoutSeconds?: number;
	seed: number;
	/**
	 * The seed of each pair (a shorter list cycles).
	 *
	 * 为什么每对一个 seed（D137）：配对比较的配对键是**同一张地图的两局** ⇒
	 * 同一个 seed 跑 n 对是「同一张地图的 n 次重复」，不是 n 张地图 ⇒ 方差里
	 * 混着「这张地图难不难」⇒ 配对差不是纯配对差。
	 */
	seeds: number[];
	/** 自变量（memory = 记忆注入 / freeze = 决策期冻结）——两臂只差这一个。 */
	vary: "memory" | "freeze";
	/** P2-3 预登记：声明效应量（相对提升，0.2 = +20%）。 */
	effect?: number;
	/** P2-3 预登记：假定 CV（保守默认 1.0）。 */
	cv?: number;
	/** P2-1/M5：ab（两臂对照，默认）/ sequential（同一 agent 连续 N 局、记忆累积）。 */
	mode: "ab" | "sequential";
	/** sequential 模式的局数（M5 预登记上限 10）。 */
	sessions?: number;
	/**
	 * **只测量，不下结论**（N1 的预登记用）。
	 *
	 * 为什么需要：功效闸会在 n 不足以检出**声明的效应**时拒绝开跑——那是给
	 * “比较”用的。可有些轮次问的**不是**“有没有效应”，而是“效应得有多大才
	 * 测得出来”（⇒ 报区间与离散度）。⇒ 这时必须**显式声明**本轮不声称任何
	 * 效应，而不是把声明的效应改小来绕过闸（那就是自欺）。
	 */
	measureOnly: boolean;
	/**
	 * 臂的顺序：`ctl-first`（默认，历史行为）/ `trt-first`。
	 *
	 * 为什么要有：控制臂总是先跑 ⇒ 第二局会吃到"热启动/限流"的便宜 ⇒ 不交替
	 * 的话，**正**结果可能只是"第二局更好"。⇒ 按 seed 交替 ⇒ 顺序效应在均值里抵消。
	 */
	armOrder: "ctl-first" | "trt-first";
}


function parseArgs(argv: string[]): Args {
	const get = (flag: string): string | undefined => {
		const i = argv.indexOf(flag);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	/** **布尔**旗标：看 argv 里**有没有**它（不能用 `get`：它后面没有值 ⇒ get 返回 undefined）。 */
	const has = (flag: string): boolean => argv.includes(flag);
	const dir = get("--dir");
	if (!dir) {
		console.error(
		"usage: tsx scripts/run-experiment.ts --dir <dataDir> [--n 3] (--game-days 400 | --demo-seconds 900) [--scenario freeform|prebuilt (default prebuilt)] [--mode ab|sequential --sessions N]] [--seed 7] [--vary memory|freeze]",
	);
		process.exit(2);
	}
	if (!existsSync(join(dir, "credentials.json")) || !existsSync(join(dir, "llm.json"))) {
		console.error(`ERROR: ${dir} must contain credentials.json and llm.json (copy from the provider setup dir).`);
		process.exit(2);
	}
	// G7（SPEC §10.85）：**跑之前**就拦住退化配置。
	//
	// 判据 `deliveredRun` 由按季度重置的计数器积分而来（QUARTER_DAYS = 90）。实测：
	// horizon=30 的 19 局 deliveredRun **全部为 0**，horizon=300 的 6 局全部非 0。
	// 所以在短于 2 个季度的 horizon 上做 A/B，测的是一个**恒为常数**的判据——
	// 那不是"样本不足"，是"这个比较什么都测不出来"。真机时间很贵，不能这样花。
	const hz = get("--game-days") ? Number(get("--game-days")) : 300; // P2-1 预登记默认
	if (!horizonIsComparable(hz)) {
		console.error(
			`ERROR: --game-days ${hz ?? "(unset)"} cannot support a comparison.\n` +
				`  The outcome (deliveredRun) integrates a quarterly-reset counter, so horizons below\n` +
				`  ${MIN_COMPARABLE_HORIZON_DAYS} game days measure a constant 0 (measured: 19/19 runs at 30 days).\n` +
				`  Use --game-days ${MIN_COMPARABLE_HORIZON_DAYS} or more, or run a single smoke run via\n` +
				`  \`pnpm run cli --agent --game-days 30\` if you only need plumbing verification.`,
		);
		process.exit(2);
	}

	// D152：**两次决策的间隔**必须钉住，否则两臂量的不是同一个窗口。
	//
	// 事实：决策由事件触发 ⇒ 上一次想了多久，下一次就落在哪一天 ⇒ 同一 seed 的
	// 一对局曾跑出 **711 游戏日 vs 400** ⇒ “每游戏日”的读数分母都不一样 ⇒
	// 那不是比较，是拿两个不同长度的工作互比。
	//
	// ⇒ ⇒ 跑多个局之前就要有节拍（单局不需要：没有可比对象）。
	const cadenceRaw = get("--decision-cadence-days");
	const cadenceDays = cadenceRaw !== undefined ? Number(cadenceRaw) : 0;
	const plannedRuns =
		(get("--mode") ?? "ab") === "sequential"
			? Number(get("--sessions") ?? 10)
			: Number(get("--n") ?? 3) * 2;
	if (plannedRuns > 1 && !(cadenceDays > 0)) {
		console.error(
			`ERROR: this experiment runs ${plannedRuns} games, and without a decision cadence the\n` +
				`  games decide on different game days - each one is then measured over a different\n` +
				`  window (measured: the same seed produced 711 game days against 400).\n` +
				`  Pass --decision-cadence-days N (game days between two decisions; the world stands\n` +
				`  still while the model thinks, so the window is the same in every game).`,
		);
		process.exit(2);
	}

	// P2-3 统计预登记：跑前拒绝不够 n 的比较（G7 同型）。默认声明效应 +20%、
	// 假定 CV=100%（保守）。`--effect`/`--cv` 改的是**预登记**，不是事后口径。
	// sequential（M5）不受这道闸：它的预登记设计**接受**「该设计下不可判定」为
	// 正当结论（N 上限 10），拒绝开跑反而堵死学习曲线实验。
	if ((get("--mode") ?? "ab") !== "sequential") {
		const effect = Number(get("--effect") ?? 0.2);
		const cv = Number(get("--cv") ?? 1.0);
		const plannedN = Number(get("--n") ?? 3);
		const v = powerVerdict({ declaredEffect: effect, observedCv: cv, actualN: plannedN });
		if (v.detectable === false) {
			if (has("--measure-only")) {
				// **显式的测量轮**：不声称任何效应，但必须把"要多少对才测得出"写出来。
				console.log(`measure-only: ${v.message}`);
				console.log("  This run reports intervals and spread; it claims NO effect.");
			} else {
				console.error(v.message);
				console.error("  Refusing to start: this experiment cannot detect its declared effect.");
				process.exit(1);
			}
		}
	}
	return {
		dir,
		n: Number(get("--n") ?? 3),
		// G1 (SPEC §10.68): prefer a SIMULATED horizon. `--demo-seconds` stays as
		// the wall-clock safety cap so a stalled world cannot hang the round.
		// P2-1 预登记默认：300 游戏日短局（≥ MIN_COMPARABLE_HORIZON_DAYS=180，G7 可比）。
		gameDays: get("--game-days") ? Number(get("--game-days")) : 300,
		// The wall clock is only a **safety cap**: the measurement unit is the
		// simulated horizon (SPEC §10.68). A cap sized for the short runs
		// truncates a long one mid-way ⇒ that run is not comparable ⇒ the pair
		// is void ⇒ a whole run's quota wasted (2026-12-03: a 400-day run
		// stopped at day 77). ⇒ the cap follows the horizon unless the
		// operator set one explicitly (they may know their machine).
		seconds: wallClockSecondsFor({
			gameDays: get("--game-days") ? Number(get("--game-days")) : undefined,
			demoSeconds: get("--demo-seconds") ? Number(get("--demo-seconds")) : undefined,
		}),
		// P2-1 预登记默认：预建场景（方差更小；两臂同场景是可比性前提）。
		scenario: (get("--scenario") ?? "prebuilt") as "freeform" | "prebuilt" | undefined,
		seed: Number(get("--seed") ?? 7),
		// 每对一个 seed（`--seeds 11,22,33`）；不给就用 --seed 跑同一张地图。
		seeds: (get("--seeds") ?? "")
			.split(",")
			.map((s) => Number(s.trim()))
			.filter((n) => Number.isInteger(n)),
		// 自变量（2026-09-17）：memory = 记忆注入（默认）；freeze = 决策期冻结世界。
		// 两个臂必须只差这一个变量，否则比较又在撒谎。
		vary: (get("--vary") ?? "memory") as "memory" | "freeze",
		...(get("--effect") !== undefined ? { effect: Number(get("--effect")) } : {}),
		...(get("--cv") !== undefined ? { cv: Number(get("--cv")) } : {}),
		mode: (get("--mode") ?? "ab") as "ab" | "sequential",
		...(get("--sessions") !== undefined ? { sessions: Number(get("--sessions")) } : {}),
		measureOnly: has("--measure-only"),
		...(get("--context-budget-tokens") !== undefined
			? { contextBudgetTokens: Number(get("--context-budget-tokens")) }
			: {}),
		...(get("--decision-budget") !== undefined
			? { decisionBudget: Number(get("--decision-budget")) }
			: {}),
		...(get("--decision-cadence-days") !== undefined
			? { decisionCadenceDays: Number(get("--decision-cadence-days")) }
			: {}),
		armOrder: (get("--arm-order") ?? "ctl-first") as "ctl-first" | "trt-first",
		// The provider's quota is a rate limit (it refills in ~20 minutes) ⇒ a
		// cell that lost it at the preflight is worth retrying, not writing off.
		rateLimitWaitSeconds: Number(get("--rate-limit-wait-seconds") ?? 900),
		rateLimitRetries: Number(get("--rate-limit-retries") ?? 3),
	};
}


/**
 * 两臂的额外 CLI 参数。**唯一的区别必须只有自变量本身**（MEMORY D4）：
 *   memory: treatment = 注入记忆；control = --no-memory
 *   freeze: treatment = --freeze（决策期冻结世界）；control = 不冻结，且两臂
 *           都 --no-memory（记忆不是本轮的自变量，必须钉住）
 */
function controlFlags(_vary: "memory" | "freeze"): string[] {
	// control 永远不注入记忆；freeze 轮里它也钉住不冻结。
	return ["--no-memory"];
}
function treatmentFlags(vary: "memory" | "freeze"): string[] {
	// freeze 轮：两臂都 --no-memory（记忆不是本轮自变量），只差冻结。
	return vary === "freeze" ? ["--no-memory", "--freeze"] : [];
}

function runOne(
	label: string,
	dir: string,
	seed: number,
	seconds: number,
	gameDays: number | undefined,
	scenario: "freeform" | "prebuilt" | undefined,
	extra: string[],
	contextBudgetTokens?: number,
	decisionBudget?: number,
	decisionCadenceDays?: number,
): number {
	// The provider's quota is a **rate limit**: it refills on its own (measured:
	// about 20 minutes). A run that lost the quota at the preflight never started
	// => writing it off would throw away a 20-minute slot for a reason that is
	// not about the model (2026-12-02). ⇒ Wait and retry the same cell.
	const maxAttempts = Math.max(1, args.rateLimitRetries + 1);
	// The cell's **pre-attempt state**: the memory ledgers (lessons / strategies /
	// route facts). A failed attempt writes its own facts on the way out ⇒ a
	// retry in the same data dir would inject **its own failed attempt's** memory
	// ⇒ the dose would no longer be the one the plan promised (and it would
	// grow with every retry). ⇒ The retry starts from this snapshot.
	const memorySnapshot = snapshotMemoryLedger(dir);
	const result = runCellWithRetry({
		maxAttempts,
		waitSeconds: args.rateLimitWaitSeconds,
		runAttempt: () =>
			runOnce(label, dir, seed, seconds, gameDays, scenario, extra,
				contextBudgetTokens, decisionBudget, decisionCadenceDays),
		beforeRetry: () => {
			restoreMemoryLedger(dir, memorySnapshot);
			cleanupGame(dir);
		},
		wait: (seconds) => {
			spawnSync("sleep", [String(seconds)]);
		},
		log: (message) => console.log(`### ${label}: ${message}`),
	});
	return result.code;
}

function runOnce(
	label: string,
	dir: string,
	seed: number,
	seconds: number,
	gameDays: number | undefined,
	scenario: "freeform" | "prebuilt" | undefined,
	extra: string[],
	contextBudgetTokens?: number,
	decisionBudget?: number,
	decisionCadenceDays?: number,
): number {
	console.log(`### ${label} start ${new Date().toISOString()}`);
	// Per-run log files: the A/B verdict needs post-mortem access to each run's
	// stdout (reflection lines, RESULT, executor phases). inherit-only loses
	// them to the terminal scrollback (m3e lesson).
	const fd = openSync(join(dir, `${label}.log`), "a");
	const r = spawnSync("pnpm", ["run", "cli", "--agent", `--seed`, String(seed), "--demo-seconds", String(seconds),
		...(gameDays ? ["--game-days", String(gameDays)] : []),
		...(scenario ? ["--scenario", scenario] : []),
		...(contextBudgetTokens !== undefined
			? ["--context-budget-tokens", String(contextBudgetTokens)]
			: []),
		...(decisionBudget !== undefined ? ["--decision-budget", String(decisionBudget)] : []),
		...(decisionCadenceDays !== undefined
			? ["--decision-cadence-days", String(decisionCadenceDays)]
			: []),
		...extra], {
		stdio: ["ignore", fd, fd],
		// **端口是这一批自己的**（2026-12-09 真机）：实验与**交互式 Dashboard**
		// 是同一台机器上的两个使用者 ⇒ 共用默认端口时，只要有一个批次在跑，
		// Dashboard 的「开始」就必然失败 ⇒ 报错点名占用者 ⇒ 人误以为撞上了
		// 别人的东西。⇒ 实验用自己的段（操作者显式设了环境变量就尊重它）。
		env: {
			...process.env,
			OPENTTD_DATA_DIR: dir,
			OPENTTD_ADMIN_PORT: String(ports.adminPort),
			OPENTTD_GAME_PORT: String(ports.gamePort),
		},
		// The **hard** backstop: the run's own wall-clock cap is soft while a
		// decision is in flight (a throttled provider can hold a request open),
		// so the batch kills the run itself instead of waiting forever.
		timeout: runTimeoutSeconds(seconds, args.runTimeoutSeconds) * 1000,
	});
	const code = r.status ?? -1;
	console.log(`### ${label} done rc=${code}`);
	return code;
}

const args = parseArgs(process.argv.slice(2));
/** This batch's ports (its own range, so the dashboard can run at the same time). */
const ports = experimentPorts(process.env);
const codes: { control: number[]; treatment: number[] } = { control: [], treatment: [] };

// P2-2/M5（ROADMAP R5 预登记）：`--mode sequential --sessions N` = 同一 dataDir、
// 同一 seed、同一预建场景、固定 horizon，记忆随局累积（evolution 库在同一目录里
// 自然增长）。N 上限 10 是预登记；分析（Spearman + 斜率 + bootstrap CI）在
// src/evolution/metrics.ts `learningCurve`。
if (args.mode === "sequential") {
	const sessions = Math.min(args.sessions ?? args.n, 10);
	const seqCodes: number[] = [];
	for (let i = 1; i <= sessions; i++) {
		cleanupGame(args.dir);
		spawnSync("sleep", ["2"]);
		seqCodes.push(
			runOne(
				`seq${i}`,
				args.dir,
				args.seed,
				args.seconds,
				args.gameDays,
				args.scenario,
				[],
				args.contextBudgetTokens,
				args.decisionBudget,
				args.decisionCadenceDays,
			),
		);
	}
	cleanupGame(args.dir);
	const view = evolutionView(args.dir, "memory");
	const ordered = [...view.metrics]
		.filter((m) => Number.isFinite(Number(m.deliveredRun)) && m.blockedByPause !== true)
		.sort((a, b) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0));
	const curve = learningCurve(ordered.map((m, i) => ({ index: i, delivered: Number(m.deliveredRun) })));
	console.log("");
	console.log(`=== sequential verdict (${args.dir}) ===`);
	console.log(`runs rc: ${seqCodes.join(", ")}`);
	console.log(
		`learning curve: n=${curve.n} spearman=${curve.spearman?.toFixed(2) ?? "—"} ` +
			`slope=${curve.slopePerRun?.toFixed(2) ?? "—"}/run -> ${curve.verdict}`,
	);
	console.log(`  ${curve.message}`);
	process.exit(curve.verdict === "not determinable" ? 0 : 0);
}

// The plan decides **what** runs where: one data dir per pair (so the memory
// dose never crosses pairs), one seed per pair (so the pairing key is a real
// map), and the arm order inside a pair.
//
// 为什么每对一个 data dir（D137）：共用一个目录时，第 i 对的 treatment 臂会
// 注入第 1..i-1 对攒下的教训 ⇒ 剂量随对数增长 ⇒ 「记忆有用」与「剂量更大」
// 分不开。
const plan = planPairs({
	root: args.dir,
	n: args.n,
	seeds: args.seeds.length ? args.seeds : [args.seed],
	armOrder: args.armOrder,
	vary: args.vary,
});
if (plan.refusal) {
	console.error(`ERROR: ${plan.refusal}`);
	process.exit(2);
}
console.log(
	`plan: ${plan.pairs.length} pair(s), seed(s) ${plannedSeeds(plan).join(",") || "(none)"}, ` +
		`one data dir per pair (the memory dose never crosses pairs)`,
);

// **先修好整个实验的账本**（2026-12-13 真机）：度量行会**在仓库之外**没了
// （今晚 seed 33 那一对的两行就没了 ⇒ 盘上从六对掉到四对 ⇒ 判决跟着变）。
// 快照是那份行的备份 ⇒ 批次开始前把**缺的行**补回去（只补缺的，活账本
// 已有的行不动 ⇒ 同一个 id 永远只有一行 ⇒ 读者挑哪一行是确定的）。
{
	let repaired = 0;
	for (const dir of pairDirs(args.dir)) {
		const n = restorePairLedger(args.dir, dir);
		if (n > 0) {
			repaired += n;
			console.log(`### repaired ${dir.split("/").pop()}: ${n} row(s) restored from the snapshot`);
		}
	}
	if (repaired > 0) console.log(`### repaired ${repaired} row(s) in total (the ledger had lost them)`);
}
for (const pair of plan.pairs) {
	// Each pair's dir needs the provider's own files (the key must stay out of
	// the repository, and the provider's model list lives in the setup dir).
	mkdirSync(pair.dir, { recursive: true });
	for (const file of ["credentials.json", "llm.json", "models-cache.json"]) {
		const source = join(args.dir, file);
		if (!existsSync(source)) continue;
		copyFileSync(source, join(pair.dir, file));
		chmodSync(join(pair.dir, file), 0o600);
	}
	// **每一对从零开始**（2026-12-08）：重跑这一对时，这个目录里**已经有一对的
	// 产物**了（上一对的 route facts / lessons）⇒ 不归零的话，treatment 臂会
	// 注入「上一对的记忆 + 这一对的 control 的记忆」⇒ **剂量比第一遍大** ⇒
	// 这一对的 treatment 与其它对的 treatment 不是同一个东西 ⇒ 配对比较里混进
	// 了「剂量不同」这个变量。⇒ 归零的**只有记忆台账**；度量行（metrics.jsonl）
	// 是**记录**，必须留下（被排除的那一次尝试要能被具名看到）。
	resetMemoryLedger(pair.dir);
	// **先把快照里的行补回活账本**（度量行会丢 ⇒ 快照是备份）：重跑这一对时，
	// 活账本里缺的那些行（上一遍的行）会被补回来 ⇒ 那一对的**历史**不丢。
	// 剂量（`lessonsInjected`）只在**行**里 ⇒ 补回行才补回剂量；只有 meta 的
	// 备份补不回剂量（那一对只能作废）。
	const restored = restorePairLedger(args.dir, pair.dir);
	if (restored > 0) console.log(`### pair ${pair.index}: ${restored} row(s) in the ledger (restored from the snapshot)`);
	for (const arm of [pair.first, pair.second]) {
		cleanupGame(pair.dir);
		spawnSync("sleep", ["2"]);
		const code = runOne(
			arm === "control" ? `ctl${pair.index}` : `trt${pair.index}`,
			pair.dir,
			pair.seed,
			args.seconds,
			args.gameDays,
			args.scenario,
			arm === "control" ? controlFlags(args.vary) : treatmentFlags(args.vary),
			args.contextBudgetTokens,
			args.decisionBudget,
			args.decisionCadenceDays,
		);
		if (arm === "control") codes.control.push(code);
		else codes.treatment.push(code);
	}
	// **这一对的度量行留一份快照**（2026-12-13 实测：seed 55 那一对的度量行与
	// session 产物在仓库之外**没了**，只剩截图 ⇒ 「六对」这个结论无法从盘上的
	// 账本复现 ⇒ 每跑完一对就把度量行复制一份到 `ledger-snapshots/`。
	// 快照是**副本**：页面的读数仍然读活的账本（目录布局是产品事实）。
	const snapshot = snapshotPairLedger(args.dir, pair.dir);
	// **会话 meta 也要留一份**：度量行丢了，读数还能从 meta 重建
	// （`rebuildPairLedgerFromMetas`，行是由 meta 投影出来的）。
	const metas = snapshotPairSessionMeta(args.dir, pair.dir);
	console.log(
		snapshot
			? `### pair ${pair.index} (seed ${pair.seed}): metric ledger snapshotted to ${snapshot} (${metas} session meta(s))`
			: `### pair ${pair.index} (seed ${pair.seed}): no metric ledger to snapshot (${metas} session meta(s))`,
	);
}
cleanupGame(args.dir);

// The runs live in one dir **per pair** (the memory dose never crosses pairs)
// ⇒ the verdict reads all of them (one construction, the same as the page's).
const view = evolutionViewForDirs(plan.pairs.map((p) => p.dir), args.vary);
console.log("");
console.log(`=== verdict (${args.dir}) ===`);
console.log(
	`vary: ${args.vary}  (${
		args.vary === "freeze"
			? "treatment = frozen decisions; control = snapshots only; BOTH --no-memory"
			: "treatment = memory injected; control = --no-memory"
	})`,
);
// 降级披露必须在任何收益主张之前：GS 通道错误与"工具封顶"都意味着本局的数字
// 来自一个被削弱的 agent（SPEC §10.66 + R1/ADR §10.74）。缺报 ≠ 0。
{
	const d = degradationStats(view.metrics);
	// G7：判据能不能动，先于任何"有无效果"的主张。
	{
		const dep = deliveredOutcome(view.metrics);
		if (dep.degenerate) {
			console.log(
				`!! OUTCOME IS CONSTANT: ${dep.measured} of ${view.metrics.length} run(s) measured, ` +
					`none delivered anything. This comparison cannot detect an effect - it is NOT ` +
					`evidence of "no effect" (SPEC §10.85).`,
			);
		}
	}
	console.log(
		`channel health: GS errors/run ${formatMetricStat(d.gsErrors)}  ` +
			`tool budget refusals/run ${formatMetricStat(d.toolBudgetBlocks)}  ` +
			// G6：累计 token 回答不了"离上下文窗口还有多远"，单次请求峰值才能。
			`peak request tokens: ${formatMetricStat(d.peakRequestTokens)}`,
	);
	// M1：反思到底有没有干活。0 调用的局**必须**与"这局没什么可学"分开看。
	const refl = reflectionStats(args.dir);
	if (refl.runs > 0) {
		console.log(
			`reflection: ${refl.runs} run(s) recorded (${refl.failedRuns} failed), ` +
				`zero-tool-call runs ${refl.zeroCallRuns}, retried ${refl.runsWithRetry}  ` +
				`tool calls/run ${formatMetricStat(refl.toolCalls)}  ` +
				`observations/run ${formatMetricStat(refl.lessonsSaved)}`,
		);
		// 两种成因分开报：协议/接线信号 ≠ 基础设施故障（曾把后者报成前者）
		if (refl.failedRuns > 0) {
			console.log(
				`WARNING: ${refl.failedRuns} reflection run(s) FAILED before recording anything` +
					(refl.firstError ? ` (first: ${refl.firstError})` : "") +
					" - that is an infrastructure signal, not a protocol one.",
			);
		}
		if (refl.zeroCallRuns > 0) {
			console.log(
				"WARNING: at least one run's reflection called NO recording tool - that is a " +
					"protocol/wiring signal, not 'nothing to record' (see M1 / SPEC §10.78).",
			);
		}
	}
}
if (args.measureOnly) {
	// **测量轮的头部**：不声称任何效应（不绕过功效闸，而是显式声明本轮不判胜负）。
	console.log("");
	console.log("=== MEASUREMENT (no verdict claimed) ===");
	console.log(
		"  This run reports intervals and spread only. It does NOT claim an effect, and a CI " +
			"that excludes 0 here is not a verdict: the sample is too small for the pre-registered effect.",
	);
}
console.log(`runs: ${view.metrics.length}  conclusive: ${view.arms.conclusive}`);
console.log(`note: ${view.arms.note || "(none)"}`);
const fmt = (label: string, a: typeof view.arms.withLessons) =>
	console.log(
		`${label.padEnd(12)} n=${a.count} money=${a.meanMoney?.toFixed(0) ?? "—"} ` +
			`tokens=${a.meanTokens?.toFixed(0) ?? "—"} tok/dec=${a.tokensPerDecision?.toFixed(0) ?? "—"} ` +
			`built=${a.builtRate?.toFixed(2) ?? "—"} stations=${a.meanStations?.toFixed(2) ?? "—"} ` +
			`income=${a.meanIncome?.toFixed(0) ?? "—"}(n=${a.incomeReported}) ` +
			`delivered=${a.meanDelivered?.toFixed(0) ?? "—"}(n=${a.deliveredReported}) ` +
			`med=${a.medianDelivered ?? "—"} zero=${fmtRate(a.zeroDeliveredRate)} ` +
			// 障碍率 = 非零局占比，DGP 的参数本体（力量模拟里最有力量的那个）
			`deliveryRate=${fmtRate(a.deliveryRate)}`,
	);
const armLabel = args.vary === "freeze" ? ["frozen", "not frozen"] : ["with lessons", "without"];
const fmtRate = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(0)}%`);
fmt(armLabel[0]!, view.arms.withLessons);
fmt(armLabel[1]!, view.arms.withoutLessons);
// **口径必须披露**（D126）：`delivered` 有两个口径——`run`（整局累计，**跨局可比**）
// 与 `raw`（admin 的**当季**计数，跨局不可比）。样本太小（新行没有 `deliveredRun`）
// 时比较会**自动回落到 raw** ⇒ 不披露的话，读者会把两局的季度计数当成交付量来比。
console.log(
	`delivered source: ${view.arms.deliveredSource === "run" ? "run (whole-run total - comparable across runs)" : "raw (admin quarterly counter - NOT comparable across runs; the sample was too small for the run total)"}`,
);
if (view.arms.treatmentWithoutInjection > 0) {
	console.log(
		`WARNING: ${view.arms.treatmentWithoutInjection} treatment run(s) received NO memory at all` +
			" - the intervention did not arrive (fresh data dir?), so those runs dilute the arm.",
	);
}
console.log(
	`hurdle stats: Fisher p=${view.arms.deliveryPValue?.toFixed(4) ?? "—"} ` +
		`MannWhitney p=${view.arms.mannWhitneyPValue?.toFixed(4) ?? "—"} ` +
		`meanDiff 95%CI=[${view.arms.meanDiffCi ? `${view.arms.meanDiffCi[0].toFixed(1)}, ${view.arms.meanDiffCi[1].toFixed(1)}` : "—"}]`,
);
console.log(
	`delivered conclusion: ${
		view.arms.deliveredConclusive ? "DECIDABLE (both arms at sample floor)" : "not decidable (sample below floor)"
	}`,
);
if (view.arms.deliveredNote) console.log(`NOTE: ${view.arms.deliveredNote}`);
console.log(
	`money delta: ${view.arms.moneyDelta?.toFixed(0) ?? "—"}` +
		// N2-4: money is spending-dominated (building costs money), so the flow
		// metric is the one that can say whether the lines earn anything.
		`  income delta: ${view.arms.incomeDelta?.toFixed(0) ?? "—"}` +
		`  delivered delta: ${view.arms.deliveredDelta?.toFixed(0) ?? "—"}`,
);
// The exit codes say what the **batch** did with each cell. Code 3 is not a
// broken cell: it is "the provider's quota ran out" ⇒ a **missing sample**
// (the runner waited and retried; if the retries ran out, the cell stays empty).
const explainCode = (code: number): string =>
	code === EXIT_RATE_LIMITED
		? `${code} (the provider's quota ran out - a missing sample, not a broken one)`
		: code === 0
			? "0"
			: `${code} (a real failure)`;
console.log(
	`exit codes: control=${codes.control.map(explainCode).join(",")} ` +
		`treatment=${codes.treatment.map(explainCode).join(",")}`,
);

// The **paired** comparison: the statistic the memory question is asked with
// (same seed, one pair per map). The unpaired arm means above stay, because
// they answer a different question ("what do the arms average to") - but the
// paired verdict is the one that can decide, and it names the pairs that were
// voided (the intervention never arrived) instead of counting them as zero
// differences (D136).
console.log("");
console.log("=== paired comparison (same seed, one pair per map) ===");
console.log(`scope: this batch only (${plan.pairs.length} pair(s))`);
console.log(formatPairedArmReport(view.paired));
console.log(formatPairedArmReport(view.pairedPerDecision));
if (view.paired.exclusions.length > 0) {
	console.log(
		`excluded: ${view.paired.exclusions.length} run(s)/pair(s) - ` +
			view.paired.exclusions
				.slice(0, 8)
				.map((e) => `${e.seed !== null ? `seed ${e.seed}` : "?"}: ${e.reason}`)
				.join("; "),
	);
}

// **整个实验的账本**（Dashboard 读的那一份，2026-12-13）：批次日志里的数字如果
// 只算**这一批**，读者手上的两个数（日志 vs 页面）就不一样 ⇒ 数字必须能从盘上
// 的账本重算（D187）⇒ **两个口径都写出来**，而且各自标明范围。
// 这不是"多报一个数"：这是**同一个问题的两个范围**，读者必须知道自己看的是哪个。
const whole = evolutionViewForDirs(ledgerDirs(args.dir), args.vary);
console.log("");
console.log(`=== paired comparison (whole experiment under ${args.dir}) ===`);
console.log("scope: every pair in the experiment root (the same ledger the dashboard reads)");
console.log(formatPairedArmReport(whole.paired));
// 每根轴一行（2026-12-15）：问题「买不买得起」取决于轴 ⇒ 只打主轴会误读。
for (const axis of whole.pairedByAxis) {
	console.log(formatPairedArmAxisReport(axis));
}
const need = whole.paired.nextStep;
if (need && need.count !== null && need.count > 0) {
	console.log(
		`next: collect ${need.count} more ${need.unit ?? "pair(s)"} (the pre-registered rule decides, not this log)`,
	);
}