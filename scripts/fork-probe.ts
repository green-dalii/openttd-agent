/**
 * Fork probe — measure the paired CV under the fork design before anyone
 * commits to a full collection (2026-12-17, the N2 pivot).
 *
 * 职责：回答一个问题——**反事实 fork 的配对差方差比从零配对小多少？**
 *   从零配对（N1/N2）里，两臂从第 1 天起就走向不同的世界（treatment 的第一
 *   个决策就带着记忆）⇒ 差值里混着"早期分叉的放大"。Fork 把这部分消掉：
 *   一段**共享前缀**（同一存档）⇒ 同一决策点出发 ⇒ 只差记忆状态。
 *   探针先用少数几对量出 fork 的配对 CV：若明显低于从零配对的 42%，再由
 *   所有者决定收满；若不低于，这个问题在现有设计下买不起（见 ROADMAP N1 行）。
 *
 * 做法（每对一个 seed，四个目录：prefix / armA / armB）：
 *   1. prefix：无记忆跑 120 游戏日、只下 1 个决策 ⇒ 会话收尾时 runner 自己
 *      写存档（`save <session>`，与正式运行同一条路）。
 *   2. 把存档字节复制到 armA / armB（同一起点世界，脚本状态不随存档走是
 *      已知事实 ⇒ 两臂都从存档起步，#106）。
 *   3. armA：`--no-memory --savegame <copy>` 再跑 280 日、2 个决策。
 *      armB：同上，但记忆台账在开跑前灌入**固定剂量快照**（默认取
 *      /tmp/n1new/pair-1-seed77 的 evolution 台账——一局完成局的真实剂量；
 *      所有 fork 对用同一份快照 ⇒ 剂量本身不引入方差）。
 *   4. 两臂的度量行在各自目录 ⇒ 按目录标臂 ⇒ 交给产品配对代码
 *      （`pairedArmComparison`，deliveredRun 轴）算差值/CV/所需对数。
 *      探针自己不算统计量（一个实现，D187）。
 *
 * 禁止：碰用户实例（隔离 data dir + 实验端口段）；时钟截断模拟视界
 *   （墙钟只跟视界走，`wallClockSecondsFor`）；失败时假装成功（每对结果
 *   无论可用与否都具名写进报告）；把 fork 差值当成处理效应来声称
 *   （本脚本只量方差，效应结论要收满后按预注册读）。
 *
 * 用法:
 *   pnpm exec tsx scripts/fork-probe.ts [--root /tmp/forkprobe] \
 *     [--seeds 2001,2002,2003,2004] [--setup-dir /tmp/n1new] \
 *     [--dose-dir /tmp/n1new/pair-1-seed77]
 */
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

import { wallClockSecondsFor } from "../src/agent/wall-clock.js";
import { pairedArmComparison, formatPairedArmReport } from "../src/evolution/paired-arms.js";
import { metricExclusion } from "../src/evolution/metrics.js";
import { readMetricsWithCollisions } from "../src/evolution/store.js";
import type { GameMetric } from "../src/types.js";
import { runCellWithRetry } from "./lib/cell-retry.js";
import { experimentPorts } from "./lib/experiment-ports.js";
import { cleanupGame } from "./lib/game-cleanup.js";
import { restoreMemoryLedger, snapshotMemoryLedger } from "./lib/memory-snapshot.js";
import { runTimeoutSeconds } from "./lib/run-timeout.js";

/** 预注册设计（改这里等于改设计——先改 ROADMAP 再改这里）。 */
const PREFIX_DAYS = 120;
const PREFIX_DECISIONS = 1;
const ARM_DAYS = 280;
const ARM_DECISIONS = 2;
const CADENCE_DAYS = 30;

interface Args {
	root: string;
	seeds: number[];
	setupDir: string;
	doseDir: string;
}

function parseArgs(argv: string[]): Args {
	const get = (name: string): string | undefined => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const seedsRaw = get("seeds") ?? "2001,2002,2003,2004";
	return {
		root: get("root") ?? "/tmp/forkprobe",
		seeds: seedsRaw
			.split(",")
			.map((s) => Number(s.trim()))
			.filter((n) => Number.isInteger(n)),
		setupDir: get("setup-dir") ?? "/tmp/n1new",
		doseDir: get("dose-dir") ?? "/tmp/n1new/pair-1-seed77",
	};
}

const args = parseArgs(process.argv.slice(2));
const ports = experimentPorts(process.env);

for (const f of ["credentials.json", "llm.json"]) {
	if (!existsSync(path.join(args.setupDir, f))) {
		console.error(`ERROR: ${args.setupDir} must contain ${f} (the provider setup dir).`);
		process.exit(2);
	}
}

/** 把 provider 的三个文件复制进一个新目录（密钥 0600，不进任何日志）。 */
function seedProviderFiles(dir: string): void {
	mkdirSync(dir, { recursive: true });
	for (const f of ["credentials.json", "llm.json", "models-cache.json"]) {
		const src = path.join(args.setupDir, f);
		if (!existsSync(src)) continue;
		writeFileSync(path.join(dir, f), readFileSync(src), {
			mode: f === "models-cache.json" ? 0o644 : 0o600,
		});
	}
}

function runCli(label: string, dir: string, cliArgs: string[], gameDays: number): number {
	const seconds = wallClockSecondsFor({ gameDays });
	console.log(`### ${label} start ${new Date().toISOString()} (${gameDays} game days)`);
	const fd = openSync(path.join(dir, `${label}.log`), "a");
	// 安全帽必须显式给（2026-12-17）：只给 spawn 超时不够——cli 自己的默认
	// 墙钟会在视界前截断（2003 armB 跑到第 277/280 天被截，整对作废）。
	// 余量按 provider 延迟的方差给，不按均值给。
	const cappedSeconds = seconds + 900;
	const r = spawnSync("pnpm", ["run", "cli", "--agent", "--demo-seconds", String(cappedSeconds), ...cliArgs], {
		stdio: ["ignore", fd, fd],
		timeout: runTimeoutSeconds(cappedSeconds) * 1000,
		env: {
			...process.env,
			OPENTTD_DATA_DIR: dir,
			OPENTTD_ADMIN_PORT: String(ports.adminPort),
			OPENTTD_GAME_PORT: String(ports.gamePort),
		},
	});
	const code = r.status ?? -1;
	console.log(`### ${label} done rc=${code}`);
	return code;
}

/** 一次尝试（带配额重试）：重试前恢复该臂的开跑前状态（剂量不被自己的失败改写）。 */
function runArmWithRetry(
	label: string,
	dir: string,
	cliArgs: string[],
	gameDays: number,
	resetBeforeRetry: () => void,
): number {
	const result = runCellWithRetry({
		maxAttempts: 4,
		waitSeconds: 900,
		runAttempt: () => runCli(label, dir, cliArgs, gameDays),
		beforeRetry: () => {
			cleanupGame(dir);
			resetBeforeRetry();
		},
		wait: (seconds) => {
			spawnSync("sleep", [String(seconds)]);
		},
		log: (m) => console.log(`### ${label}: ${m}`),
	});
	return result.code;
}

/** 取一个目录里最新一局的度量行（completed 优先；都没有就报空）。 */
function latestRow(dir: string): GameMetric | null {
	const rows = readMetricsWithCollisions(dir).rows as GameMetric[];
	const usable = rows.filter((r) => r.status === "completed");
	const pool = usable.length ? usable : rows;
	if (!pool.length) return null;
	return [...pool].sort((a, b) => Number(b.startedAt ?? 0) - Number(a.startedAt ?? 0))[0]!;
}

interface PairOutcome {
	seed: number;
	status: "measured" | "void";
	controlId: string | null;
	treatmentId: string | null;
	control: number | null;
	treatment: number | null;
	diff: number | null;
	doseB: number | null;
	reason: string | null;
	saveBytesEqual: boolean | null;
}

const doseSnapshot = snapshotMemoryLedger(args.doseDir);
const outcomes: PairOutcome[] = [];
const assembled: GameMetric[] = [];

for (const seed of args.seeds) {
	const base = path.join(args.root, `seed-${seed}`);
	const prefixDir = path.join(base, "prefix");
	const armADir = path.join(base, "armA");
	const armBDir = path.join(base, "armB");
	for (const d of [prefixDir, armADir, armBDir]) seedProviderFiles(d);

	const voidPair = (reason: string, saveBytesEqual: boolean | null = null): void => {
		outcomes.push({
			seed,
			status: "void",
			controlId: null,
			treatmentId: null,
			control: null,
			treatment: null,
			diff: null,
			doseB: null,
			reason,
			saveBytesEqual,
		});
		console.log(`### seed ${seed}: VOID (${reason})`);
	};

	// 1) 共享前缀：无记忆、1 个决策、跑满前缀视界（收尾存档）。
	const prefixCode = runArmWithRetry(
		"prefix",
		prefixDir,
		[
			"--seed", String(seed),
			"--no-memory",
			"--game-days", String(PREFIX_DAYS),
			"--decision-budget", String(PREFIX_DECISIONS),
			"--decision-cadence-days", String(CADENCE_DAYS),
			"--scenario", "prebuilt",
		],
		PREFIX_DAYS,
		() => undefined,
	);
	if (prefixCode !== 0) {
		voidPair(`prefix run failed rc=${prefixCode}`);
		continue;
	}
	const saveDir = path.join(prefixDir, "save");
	const saves = existsSync(saveDir)
		? readdirSync(saveDir)
				.filter((f) => f.endsWith(".sav"))
				.map((f) => path.join(saveDir, f))
				.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
		: [];
	const savePath = saves[0];
	if (!savePath) {
		voidPair("prefix produced no savegame (the fork cannot start)");
		continue;
	}

	// 2) 同一份存档字节复制到两臂（同一起点世界）。
	const saveName = path.basename(savePath);
	const copyA = path.join(armADir, "save", saveName);
	const copyB = path.join(armBDir, "save", saveName);
	mkdirSync(path.dirname(copyA), { recursive: true });
	mkdirSync(path.dirname(copyB), { recursive: true });
	copyFileSync(savePath, copyA);
	copyFileSync(savePath, copyB);
	const bytesEqual = readFileSync(copyA).equals(readFileSync(copyB));
	if (!bytesEqual) {
		voidPair("the two savegame copies differ (copy failed)", false);
		continue;
	}

	// 3) 剂量只进 armB（固定快照）；armA 保持零记忆。
	mkdirSync(path.join(armBDir, "evolution"), { recursive: true });
	restoreMemoryLedger(armBDir, doseSnapshot);

	const armArgs = (saveCopy: string, memory: boolean): string[] => [
		"--seed", String(seed),
		"--savegame", saveCopy,
		...(!memory ? ["--no-memory"] : []),
		"--game-days", String(ARM_DAYS),
		"--decision-budget", String(ARM_DECISIONS),
		"--decision-cadence-days", String(CADENCE_DAYS),
		"--scenario", "prebuilt",
	];

	const codeA = runArmWithRetry("armA", armADir, armArgs(copyA, false), ARM_DAYS, () => undefined);
	const codeB = runArmWithRetry("armB", armBDir, armArgs(copyB, true), ARM_DAYS, () => {
		restoreMemoryLedger(armBDir, doseSnapshot);
	});
	if (codeA !== 0 || codeB !== 0) {
		voidPair(`arm run failed (armA rc=${codeA}, armB rc=${codeB})`, bytesEqual);
		continue;
	}

	const rowA = latestRow(armADir);
	const rowB = latestRow(armBDir);
	if (!rowA || !rowB) {
		voidPair("an arm produced no metric row", bytesEqual);
		continue;
	}
	const taggedA = { ...rowA, arm: "control" as const };
	const taggedB = { ...rowB, arm: "treatment" as const };
	assembled.push(taggedA, taggedB);
	const doseB =
		(rowB.memory?.lessonsInjected ?? 0) +
		(rowB.memory?.strategiesInjected ?? 0) +
		(rowB.memory?.routeFactsInjected ?? 0);
	outcomes.push({
		seed,
		status: "measured",
		controlId: String(rowA.id),
		treatmentId: String(rowB.id),
		control: typeof rowA.deliveredRun === "number" ? rowA.deliveredRun : null,
		treatment: typeof rowB.deliveredRun === "number" ? rowB.deliveredRun : null,
		diff:
			typeof rowA.deliveredRun === "number" && typeof rowB.deliveredRun === "number"
				? rowB.deliveredRun - rowA.deliveredRun
				: null,
		doseB,
		reason: metricExclusion(taggedA) || metricExclusion(taggedB)
			? `excluded: ${metricExclusion(taggedA) ?? metricExclusion(taggedB)}`
			: null,
		saveBytesEqual: bytesEqual,
	});
	console.log(
		`### seed ${seed}: measured diff=${outcomes[outcomes.length - 1]!.diff} doseB=${doseB}`,
	);
}

// 4) 统计走产品代码（一个实现）：探针只报方差，不声称效应。
const comparison = pairedArmComparison(assembled, { metric: "deliveredRun" });
const report = {
	design: {
		prefixDays: PREFIX_DAYS,
		prefixDecisions: PREFIX_DECISIONS,
		armDays: ARM_DAYS,
		armDecisions: ARM_DECISIONS,
		cadenceDays: CADENCE_DAYS,
		doseDir: args.doseDir,
		seeds: args.seeds,
	},
	pairs: outcomes,
	comparison: {
		pairs: comparison.pairs.length,
		meanDiff: comparison.meanDiff,
		diffCi95: comparison.diffCi95,
		pairedCv: comparison.pairedCv,
		requiredN: comparison.requiredN,
		verdict: comparison.verdict,
	},
	exclusions: comparison.exclusions.map((e) => ({
		seed: e.seed,
		runId: e.runId,
		reasonId: e.reasonId,
		reason: e.reason,
	})),
};
mkdirSync(args.root, { recursive: true });
writeFileSync(path.join(args.root, "fork-report.json"), `${JSON.stringify(report, null, "\t")}\n`);
console.log("\n=== fork probe: paired comparison on deliveredRun (variance measurement) ===");
console.log(formatPairedArmReport(comparison));
console.log(`report: ${path.join(args.root, "fork-report.json")}`);
