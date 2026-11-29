/**
 * N2：prebuilt 装置的**有效样本率**（零 token，不需要 provider）。
 *
 * 为什么先做这个：矩阵的每一格都用 prebuilt 给模型"同一种机会" ⇒ 装置失败 = 那一格不是有效测量
 * ⇒ 不知道有效样本率，就不知道矩阵的每个结论有多少概率踩在坏格子上。
 *
 * 跑法（10 个 seed，逐个独立 data dir）：
 *   pnpm exec tsx scripts/prebuilt-device-sweep.ts --seeds 11,22,33,44,55,66,77,88,99,110 \
 *     --game-days 60 --out /tmp/n2
 *
 * 装置本身不需要模型 ⇒ 用 `--offline-demo`（脚本脑，零 token）。
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	parseDeviceLog,
	summarizeDeviceOutcomes,
	type DeviceOutcome,
} from "../src/evolution/device-sweep.js";

interface Args {
	seeds: number[];
	gameDays: number;
	demoSeconds: number;
	out: string;
}

function parseArgs(argv: string[]): Args {
	const get = (flag: string): string | undefined => {
		const i = argv.indexOf(flag);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const seeds = (get("--seeds") ?? "11,22,33,44,55,66,77,88,99,110")
		.split(",")
		.map((s) => Number(s.trim()))
		.filter((n) => Number.isInteger(n) && n > 0);
	return {
		seeds,
		gameDays: Number(get("--game-days") ?? 60),
		demoSeconds: Number(get("--demo-seconds") ?? 600),
		out: get("--out") ?? "/tmp/n2",
	};
}

/** 读一局的度量行（最后一行 = 这一局）。 */
function readMetric(dir: string): Record<string, unknown> | null {
	const file = join(dir, "evolution", "metrics.jsonl");
	if (!existsSync(file)) return null;
	const rows = readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Record<string, unknown>);
	return rows.length ? (rows[rows.length - 1] ?? null) : null;
}

const args = parseArgs(process.argv.slice(2));
const outcomes: DeviceOutcome[] = [];

for (const seed of args.seeds) {
	const dir = join(args.out, `seed-${seed}`);
	mkdirSync(dir, { recursive: true });
	const logFile = join(dir, "run.log");
	console.log(`### seed ${seed} → ${dir}`);
	const r = spawnSync(
		"pnpm",
		[
			"run",
			"cli",
			"--agent",
			"--offline-demo",
			"--scenario",
			"prebuilt",
			"--seed",
			String(seed),
			"--game-days",
			String(args.gameDays),
			"--demo-seconds",
			String(args.demoSeconds),
		],
		{ stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, OPENTTD_DATA_DIR: dir } },
	);
	const log = `${r.stdout?.toString() ?? ""}\n${r.stderr?.toString() ?? ""}`;
	writeFileSync(logFile, log);
	const metric: Record<string, unknown> | null = readMetric(dir) ?? null;
	const parsed = parseDeviceLog(log);
	const reason = metric && typeof metric.scenarioReason === "string" ? metric.scenarioReason : null;
	const ready = reason === "ready";
	const outcome: DeviceOutcome = {
		seed,
		ready,
		reason,
		setupSeconds: parsed.setupSeconds,
		stations: typeof metric?.stations === "number" ? metric.stations : null,
		vehicles: typeof metric?.vehicles === "number" ? metric.vehicles : null,
		delivered: typeof metric?.deliveredRun === "number" ? metric.deliveredRun : null,
		durationMs: typeof metric?.durationMs === "number" ? metric.durationMs : null,
		note: parsed.note,
	};
	outcomes.push(outcome);
	console.log(
		`    ready=${ready} reason=${reason ?? "—"} setup=${parsed.setupSeconds ?? "—"}s ` +
			`stations=${outcome.stations ?? "—"} vehicles=${outcome.vehicles ?? "—"}`,
	);
}

const summary = summarizeDeviceOutcomes(outcomes);
console.log("");
console.log(`=== N2 device sweep (${args.out}) ===`);
console.log(`seeds: ${outcomes.map((o) => o.seed).join(", ")}`);
console.log(`valid samples: ${summary.ready}/${summary.total} (rate=${summary.validRate === null ? "—" : summary.validRate.toFixed(2)})`);
console.log(`reasons: ${JSON.stringify(summary.reasons)}`);
console.log(
	`setup seconds: median=${summary.setupSeconds.median ?? "—"} max=${summary.setupSeconds.max ?? "—"}`,
);
console.log(`dominant failure: ${summary.dominantFailure ?? "none"}`);
process.exit(0);
