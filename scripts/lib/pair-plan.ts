/**
 * 配对实验的**计划**（纯函数）：每一对跑什么、跑在哪、用哪个 seed、什么臂序。
 *
 * 职责: 把「一次对照实验」拆成**互不干扰**的配对，并给出**为什么不能这样跑**的
 *   具名拒绝。纯函数，无 IO ⇒ 可以离线测。
 *
 * 为什么需要它（N1 的实测教训，D136 / D137）：
 *   ① **每对一个 data dir** ⇒ 记忆（剂量）**不跨对**。共用一个目录时，第 i 对的
 *      treatment 臂会注入第 1..i-1 对攒下的教训 ⇒ 剂量随对数增长 ⇒ 「记忆有用」
 *      与「剂量更大」分不开（台账里的 `lessonsInjected` 会逐对变大 —— 那就是证据）。
 *   ② **每对一个 seed** ⇒ 配对比较的**配对键**是真的（同一张地图的两局）。
 *      同一个 seed 跑 n 对 ⇒ 那 n 对是同一张地图的重复，不是 n 张地图。
 *   ③ **臂序**：记忆 A/B 的 treatment 臂的剂量来自**本对的 control 局** ⇒ 它必须
 *      第二个跑 ⇒ **交替臂序会掏空干预本身**（D136）⇒ 记忆轮**具名拒绝**
 *      trt-first（除非给了底座局），而不是让人跑出一堆废对。
 *
 * 禁止: 在此决定「结论是什么」（那是对照统计的职责，见 `paired-arms.ts`）。
 */

/** The two arms of a comparison. */
export type Arm = "control" | "treatment";

/** One pair: the same seed, the same map, one run per arm. */
import { pairDirName } from "../../src/evolution/pair-layout.js";

export interface PlannedPair {
	/** 1-based pair index (the label suffix: ctl1/trt1). */
	index: number;
	/** The seed both runs of this pair use. */
	seed: number;
	/** The pair's own data dir (memory never crosses pairs). */
	dir: string;
	/** Which arm runs first inside this pair. */
	first: Arm;
	/** Which arm runs second. */
	second: Arm;
}

export interface PairPlan {
	pairs: PlannedPair[];
	/**
	 * A named refusal (null = the plan is fine).
	 *
	 * 为什么是「拒绝」而不是「跑完再说」：交替臂序在记忆轮里会**静默地**产出
	 * 什么都没测的对（D136）⇒ 跑完才发现 ⇒ 白花配额。
	 */
	refusal: string | null;
}

/** The variable an experiment varies. */
export type Vary = "memory" | "freeze";

export interface PlanPairsArgs {
	/** The root data dir (the pairs live under it). */
	root: string;
	/** How many pairs. */
	n: number;
	/** The seed per pair (a shorter list cycles). */
	seeds: number[];
	/** Which arm runs first. */
	armOrder: "ctl-first" | "trt-first";
	/** What the experiment varies. */
	vary: Vary;
}

/**
 * Plan the pairs of one comparison.
 *
 * The refusal is about the **memory** arm only: in a freeze comparison both arms
 * run `--no-memory`, so the intervention (the freeze) does not depend on the
 * arm order and the order may be alternated freely.
 */
export function planPairs(args: PlanPairsArgs): PairPlan {
	const pairs: PlannedPair[] = [];
	for (let i = 1; i <= args.n; i++) {
		const seed = args.seeds.length ? args.seeds[(i - 1) % args.seeds.length]! : 7;
		const first: Arm = args.armOrder === "trt-first" ? "treatment" : "control";
		const second: Arm = first === "control" ? "treatment" : "control";
		pairs.push({
			index: i,
			seed,
			// The directory name is the **product's** rule (src/evolution/pair-layout.ts):
			// the Dashboard reads the same layout, so it must not be a script's
			// private convention (C1 - two implementations of one concept drift).
			dir: `${args.root}/${pairDirName(i, seed)}`,
			first,
			second,
		});
	}
	let refusal: string | null = null;
	if (args.vary === "memory" && args.armOrder === "trt-first") {
		refusal =
			"the treatment arm of a memory comparison gets its dose from the PREVIOUS run in its " +
			"data dir, so it must run second; running it first leaves it with nothing to inject " +
			"and the pair measures nothing (MEMORY D136). Use --arm-order ctl-first, or compare a " +
			"variable that does not depend on the arm order (--vary freeze).";
	}
	return { pairs, refusal };
}

/**
 * The seeds a plan uses, in order (for the log line).
 *
 * 为什么单独一个函数：日志与测试都要「这一轮用的是哪几个 seed」⇒ 不能各写一份。
 */
export function plannedSeeds(plan: PairPlan): number[] {
	return plan.pairs.map((p) => p.seed);
}
