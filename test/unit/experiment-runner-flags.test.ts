/**
 * The experiment runner's two **honesty flags** (N1's pre-registration).
 *
 * ① `--measure-only`: a run that asks "how big would the effect have to be?"
 *    instead of "is there an effect?". The power gate must still REPORT the
 *    required n - but it must not refuse to start, and the output must say
 *    that no effect is claimed (otherwise the reader takes the CI for a verdict).
 * ② `--arm-order trt-first`: the control arm always ran first, so the second
 *    run of a pair enjoyed the warm start (and the provider's rate limit was
 *    spent by the first run) => a positive result could be an order effect.
 *    Alternating the order per seed cancels it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** A data dir that passes the runner's credential preflight. */
function dirWithProvider(): string {
	const dir = mkdtempSync(join(tmpdir(), "n1-flags-"));
	writeFileSync(join(dir, "credentials.json"), "{}");
	writeFileSync(join(dir, "llm.json"), "{}");
	return dir;
}

describe("实验 runner 的诚实旗标", () => {
	it("不加 --measure-only 时，功效不够就**拒绝开跑**（闸不被绕过）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"1",
				"--game-days",
				"200",
				// D152: 可比性先过关（节拍），才轮到功效闸说话。
				"--decision-cadence-days",
				"30",
			],
			{ cwd: process.cwd(), encoding: "utf8" },
		);
		expect(r.status).toBe(1);
		expect(r.stderr + r.stdout).toContain("Refusing to start");
		expect(r.stderr + r.stdout).toContain("UNDERPOWERED");
	});

	it("--measure-only ⇒ 照跑，但打印“需要多少对”与“不声称任何效应”", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				// --n 0 ⇒ **不真的开跑**（闸与旗标照样被检验）⇒ 单测不碰真机。
				"--n",
				"0",
				"--game-days",
				"200",
				"--measure-only",
				"--arm-order",
				"trt-first",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		const out = r.stdout + r.stderr;
		expect(out).toContain("measure-only");
		expect(out).toContain("claims NO effect");
		expect(out).not.toContain("Refusing to start");
	});

	it("披露交付量的**口径**（run = 整局累计 / raw = admin 当季计数，跨局不可比）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"0",
				"--game-days",
				"200",
				"--measure-only",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		const out = r.stdout + r.stderr;
		// D126：两个口径都在时，比较会自动回落；不披露 ⇒ 读者会把季度计数当交付量。
		expect(out).toContain("delivered source:");
		expect(out).toMatch(/run \(whole-run total|raw \(admin quarterly counter/);
	});
});

describe("上下文预算旋钮（成本实验用）", () => {
	it("--context-budget-tokens 被解析并传给每一局（两臂同值 ⇒ 可比）", () => {
		const src = readFileSync(
			new URL("../../scripts/run-experiment.ts", import.meta.url).pathname,
			"utf8",
		);
		expect(src).toContain('"--context-budget-tokens"');
		expect(src).toContain("args.contextBudgetTokens");
	});
});

describe("D136：记忆轮不得用会掏空干预的臂序", () => {
	it("记忆 A/B 用 trt-first ⇒ **跑之前**就被具名拒绝（省下整轮配额）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"2",
				"--game-days",
				"200",
				"--decision-cadence-days",
				"30",
				"--measure-only",
				"--arm-order",
				"trt-first",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		expect(r.status).toBe(2);
		const out = r.stderr + r.stdout;
		expect(out).toContain("run second");
		expect(out).toContain("D136");
	});

	it("冻结轮可以交替臂序（干预不依赖臂序）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"0",
				"--game-days",
				"200",
				"--measure-only",
				"--vary",
				"freeze",
				"--arm-order",
				"trt-first",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		const out = r.stderr + r.stdout;
		expect(out).not.toContain("run second");
	});
});

describe("D137：每一对有自己的 seed 与 data dir", () => {
	it("--seeds 给每一对一个 seed，且每对一个目录（剂量不跨对）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"0",
				"--game-days",
				"200",
				"--measure-only",
				"--decision-cadence-days",
				"30",
				"--seeds",
				"11,22,33",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		const out = r.stderr + r.stdout;
		expect(out).toContain("pair(s)");
	});

	it("计划行列出每一对的 seed 与「每对一个目录」的事实", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"0",
				"--game-days",
				"200",
				"--measure-only",
				"--decision-cadence-days",
				"30",
				"--seeds",
				"11,22",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		const out = r.stderr + r.stdout;
		expect(out).toContain("one data dir per pair");
	});
});

describe("D152：跑多个局之前要有决策节拍", () => {
	it("没有节拍 ⇒ 拒绝开跑（两臂量的不是同一个窗口）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			["exec", "tsx", "scripts/run-experiment.ts", "--dir", dir, "--n", "2", "--game-days", "200"],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		expect(r.status).toBe(2);
		const out = r.stderr + r.stdout;
		expect(out).toContain("--decision-cadence-days");
		expect(out).toContain("different game days");
	});

	it("给了节拍 ⇒ 闸过了这一关（下一关仍是功效闸）", () => {
		const dir = dirWithProvider();
		const r = spawnSync(
			"pnpm",
			[
				"exec",
				"tsx",
				"scripts/run-experiment.ts",
				"--dir",
				dir,
				"--n",
				"0",
				"--game-days",
				"200",
				"--measure-only",
				"--decision-cadence-days",
				"30",
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 20000 },
		);
		const out = r.stderr + r.stdout;
		expect(out).not.toContain("different game days");
	});
});
