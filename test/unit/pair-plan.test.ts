/**
 * 配对实验的计划（纯函数）。
 *
 * 为什么测它（N1 的实测教训，D136 / D137）：
 *   ① 每对一个 data dir ⇒ 剂量不跨对（共用目录时剂量逐对变大 ⇒ 「记忆有用」与
 *      「剂量更大」分不开）；
 *   ② 每对一个 seed ⇒ 配对键是真的（同一张地图的两局）；
 *   ③ 记忆轮的 trt-first **具名拒绝**（静默产出什么都没测的对 ⇒ 白花配额）。
 */
import { describe, expect, it } from "vitest";
import { planPairs, plannedSeeds } from "../../scripts/lib/pair-plan.js";

describe("配对实验的计划", () => {
	it("每一对有自己的 data dir（剂量不跨对）", () => {
		const plan = planPairs({ root: "/tmp/x", n: 3, seeds: [11], armOrder: "ctl-first", vary: "memory" });
		const dirs = plan.pairs.map((p) => p.dir);
		expect(new Set(dirs).size).toBe(3);
		expect(dirs[0]).toBe("/tmp/x/pair-1-seed11");
	});

	it("每一对自己的 seed（配对键是真的）", () => {
		const plan = planPairs({
			root: "/tmp/x",
			n: 3,
			seeds: [11, 22, 33],
			armOrder: "ctl-first",
			vary: "memory",
		});
		expect(plannedSeeds(plan)).toEqual([11, 22, 33]);
		expect(plan.pairs.map((p) => p.dir)).toEqual([
			"/tmp/x/pair-1-seed11",
			"/tmp/x/pair-2-seed22",
			"/tmp/x/pair-3-seed33",
		]);
	});

	it("seed 列表比对数短时循环使用", () => {
		const plan = planPairs({ root: "/tmp/x", n: 4, seeds: [7, 9], armOrder: "ctl-first", vary: "memory" });
		expect(plannedSeeds(plan)).toEqual([7, 9, 7, 9]);
	});

	it("记忆轮：treatment 必须第二个跑（否则干预没到达）⇒ trt-first 具名拒绝", () => {
		const ok = planPairs({ root: "/tmp/x", n: 2, seeds: [11], armOrder: "ctl-first", vary: "memory" });
		expect(ok.refusal).toBeNull();
		expect(ok.pairs[0]!.first).toBe("control");
		expect(ok.pairs[0]!.second).toBe("treatment");

		const bad = planPairs({ root: "/tmp/x", n: 2, seeds: [11], armOrder: "trt-first", vary: "memory" });
		expect(bad.refusal).not.toBeNull();
		expect(bad.refusal).toContain("run second");
	});

	it("冻结轮：两臂都不注入记忆 ⇒ 干预不依赖臂序 ⇒ 允许交替", () => {
		const plan = planPairs({ root: "/tmp/x", n: 2, seeds: [11], armOrder: "trt-first", vary: "freeze" });
		expect(plan.refusal).toBeNull();
		expect(plan.pairs[0]!.first).toBe("treatment");
	});
});
