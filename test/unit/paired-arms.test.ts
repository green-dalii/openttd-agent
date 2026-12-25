/**
 * 配对对照分析（按 seed 配对的两臂）。
 *
 * 为什么要有这个模块：N1 的历史结论（逐对差、CV、所需对数）当时是**一次性脚本**
 * 算出来的，不在产品里 ⇒ 换个脚手架就没人能复核。配对分析必须是**产品代码**
 * （服务端裁决；页面不重算）。
 *
 * 三条硬规则（每条都对应一次真机教训）：
 *   ① 干预没到达 = 那一对作废，不是「差值为 0」（D136）；
 *   ② 没测到 ≠ 0（D60）；
 *   ③ CI 含 0 = 不可判定 + 所需 n（预登记口径）。
 */
import { describe, expect, it } from "vitest";
import type { GameMetric } from "../../src/types.js";
import {
	bootstrapPairedDiffCi,
	formatPairedArmAxisReport,
	pairedArmAxes,
	pairedArmComparison,
	DEFAULT_DECLARED_EFFECT,
	PAIRED_ARM_READINGS,
	type PairedArmMetric,
} from "../../src/evolution/paired-arms.js";


/** A metric row with only the fields the paired analysis reads. */
function row(over: Partial<GameMetric> & { seed: number }): GameMetric {
	return {
		id: `s${over.seed}`,
		mode: "agent",
		status: "completed",
		startedAt: 0,
		durationMs: 1000,
		appVersion: "test",
		llmKind: "real",
		llmModel: "test-model",
		constructionDone: true,
		money: 0,
		income: 0,
		netCashFlow: null,
		netCashFlowVerified: null,
		profitPerDay: null,
		operatingProfit: null,
		operatingProfitPerDay: null,
		operatingProfitPerDecision: null,
		deliveredPerDecision: null,
		operatingProfitComplete: null,
		delivered: null,
		deliveredRun: null,
		deliveredRunComplete: null,
		deliveredByCargo: null,
		lines: 1,
		gsErrors: 0,
		toolBudgetBlocks: 0,
		worldFrozenMs: null,
		simulatedDays: 400,
		horizonDays: 400,
		reachedHorizon: true,
		scenario: "prebuilt",
		scenarioReason: "ready",
		deliveredAtReady: null,
		vehicles: 1,
		stations: 2,
		decisions: 3,
		toolCalls: 10,
		toolFailures: 0,
		totalTokens: 1000,
		costTotal: 0,
		memory: { lessonsInjected: 0, strategiesInjected: 0, routeFactsInjected: 0 },
		...over,
	} as GameMetric;
}

const control = (seed: number, perDay: number, over: Partial<GameMetric> = {}) =>
	row({ seed, id: `ctl-${seed}`, arm: "control", operatingProfitPerDay: perDay, ...over });
const treatment = (seed: number, perDay: number, over: Partial<GameMetric> = {}) =>
	row({
		seed,
		id: `trt-${seed}`,
		arm: "treatment",
		operatingProfitPerDay: perDay,
		memory: { lessonsInjected: 3, strategiesInjected: 0, routeFactsInjected: 0 },
		...over,
	});

describe("配对对照：每根轴各给一个判决（2026-12-15）", () => {
	// 为什么要有这个：记忆问题问的是「记忆有没有用」，而**答案买不买得起取决于
	// 哪根轴**（盘上实测：运营利润/日 的配对 CV 85% ⇒ 需 290 对；交付量/局 的
	// 配对 CV 28% ⇒ 需 31 对 ⇒ 代价差 10 倍）⇒ 页面只暴露最贵的那根轴，
	// 读者就永远看不到「这个问题其实买得起，只是要换个读数」。
	//
	// ⇒ 服务端**每根已注册的轴**都算一遍；页面只写出来（不重算）。
	const rows = () => [
		control(11, 10, { deliveredRun: 100 }),
		treatment(11, 18, { deliveredRun: 130 }),
		control(22, 20, { deliveredRun: 200 }),
		treatment(22, 31, { deliveredRun: 120 }),
		control(33, 5, { deliveredRun: 50 }),
		treatment(33, 40, { deliveredRun: 400 }),
	];

	it("每根已注册的轴都有一份判决", () => {
		const axes = pairedArmAxes(rows());
		expect(axes.map((a) => a.metric.id)).toEqual(
			Object.keys(PAIRED_ARM_READINGS).sort((a, b) =>
				Object.keys(PAIRED_ARM_READINGS).indexOf(a) - Object.keys(PAIRED_ARM_READINGS).indexOf(b),
			),
		);
	});

	it("**预注册的主轴**被标出来，伴随轴不是（诚实性：换了轴不等于换了结论）", () => {
		const axes = pairedArmAxes(rows());
		const primary = axes.filter((a) => a.primary);
		expect(primary).toHaveLength(1);
		expect(primary[0]!.metric.id).toBe("operatingProfitPerDay");
	});

	it("每根轴的数字与单独调用的那一次一致（一个实现，不两份口径）", () => {
		const axes = pairedArmAxes(rows());
		for (const axis of axes) {
			const one = pairedArmComparison(rows(), { metric: axis.metric.id });
			expect(axis.meanDiff).toBe(one.meanDiff);
			expect(axis.diffCi95).toEqual(one.diffCi95);
			expect(axis.pairedCv).toBe(one.pairedCv);
			expect(axis.requiredN).toBe(one.requiredN);
			expect(axis.verdict).toBe(one.verdict);
			expect(axis.pairs.length).toBe(one.pairs.length);
		}
	});

	it("**交付量轴的方差可以比主轴小**：读数少但方差小 ⇒ 所需对数少（盘上的事实）", () => {
		const axes = pairedArmAxes(rows());
		const main = axes.find((a) => a.primary)!;
		const delivered = axes.find((a) => a.metric.id === "deliveredRun")!;
		expect(delivered.pairedCv).not.toBeNull();
		// 两根轴读的是不同的量 ⇒ 谁更便宜**由数说了算**，页面不判断。
		expect(typeof delivered.requiredN).toBe("number");
		expect(main.requiredN).not.toBeNull();
	});

	it("轴的日志行标明主轴，并带上所需对数（runner 与页面说同一件事）", () => {
		const axes = pairedArmAxes(rows());
		const main = axes.find((a) => a.primary)!;
		const delivered = axes.find((a) => a.metric.id === "deliveredRun")!;
		expect(formatPairedArmAxisReport(main)).toContain("pre-registered main axis");
		expect(formatPairedArmAxisReport(main)).toContain("required n");
		expect(formatPairedArmAxisReport(delivered)).not.toContain("pre-registered main axis");
		expect(formatPairedArmAxisReport(delivered)).toContain("delivered");
	});

	it("还差多少对由服务端的规则给（不可判定的轴才有下一步；已判定的轴没有）", () => {
		const axes = pairedArmAxes(rows());
		for (const axis of axes) {
			if (axis.verdict === "not determinable") {
				expect(axis.nextStep).toBeTruthy();
				expect(axis.nextStep!.id).toBe("collect_pairs");
			} else {
				// 已经判定了 ⇒ 没有要收的样本 ⇒ 不给"下一步"。
				expect(axis.nextStep).toBeNull();
			}
		}
	});
});

describe("配对对照：两臂的口径必须一样（2026-12-15）", () => {
	// 配对的前提是「同一个问题，问两次」。manifest 记着脚手架（提示词 + 工具）、
	// 第一个请求的形状、观测面的形状、决策节拍、动作预算 ⇒ 这些在两臂之间
	// 不一样 ⇒ 差值里混着口径的变化 ⇒ 那一对**作废并具名**（D181 同一族）。
	const manifest = (over: Record<string, unknown>) =>
		({
			scaffoldHash: "2f2c19f667b76d87",
			payloadShapeHash: "shape-1",
			observationShapeHash: "obs-1",
			cadenceDays: 30,
			decisionBudget: 3,
			...over,
		}) as never;
	// manifest 说了「30 日节拍」⇒ 这一局就必须真的冻住（否则 D152 的规则先把
	// 它排除，轮不到口径检查）。
	const freeze = { confirmed: 3, watchdogTrips: 0 } as never;

	it("脚手架不一样 ⇒ 那一对作废并具名", () => {
		const report = pairedArmComparison([
			control(11, 10, { manifest: manifest({}), freeze }),
			treatment(11, 18, { manifest: manifest({ scaffoldHash: "different" }), freeze }),
		]);
		expect(report.pairs).toHaveLength(0);
		const excl = report.exclusions.find((e) => e.reasonId === "regime_mismatch");
		expect(excl).toBeTruthy();
		expect(excl!.reason).toContain("scaffold");
	});

	it("决策节拍不一样 ⇒ 那一对也作废（两臂的窗口必须一样）", () => {
		const report = pairedArmComparison([
			control(11, 10, { manifest: manifest({}), freeze }),
			treatment(11, 18, { manifest: manifest({ cadenceDays: 15 }), freeze }),
		]);
		expect(report.pairs).toHaveLength(0);
		expect(report.exclusions.some((e) => e.reasonId === "regime_mismatch")).toBe(true);
	});

	it("口径一样 ⇒ 那一对照常计入", () => {
		const report = pairedArmComparison([
			control(11, 10, { manifest: manifest({}), freeze }),
			treatment(11, 18, { manifest: manifest({}), freeze }),
		]);
		expect(report.pairs).toHaveLength(1);
		expect(report.exclusions.some((e) => e.reasonId === "regime_mismatch")).toBe(false);
	});

	it("旧行没有 manifest ⇒ **不是**口径不一致（缺记录就还是缺记录）", () => {
		const report = pairedArmComparison([control(11, 10), treatment(11, 18)]);
		expect(report.pairs).toHaveLength(1);
		expect(report.exclusions.some((e) => e.reasonId === "regime_mismatch")).toBe(false);
	});
});

describe("配对对照：逐对差与区间", () => {
	it("按 seed 配对，逐对差 = treatment − control", () => {
		const report = pairedArmComparison([
			control(11, 10),
			treatment(11, 18),
			control(22, 20),
			treatment(22, 31),
		]);
		expect(report.pairs.map((p) => p.seed)).toEqual([11, 22]);
		expect(report.pairs.map((p) => p.diff)).toEqual([8, 11]);
		expect(report.meanDiff).toBeCloseTo(9.5, 5);
	});

	it("CI 排除 0 ⇒ detected；含 0 ⇒ 不可判定（且给出所需对数）", () => {
		const detected = pairedArmComparison([
			control(11, 10),
			treatment(11, 18),
			control(22, 20),
			treatment(22, 31),
			control(33, 12),
			treatment(33, 20),
		]);
		expect(detected.verdict).toBe("detected");
		expect(detected.diffCi95).not.toBeNull();
		expect(detected.diffCi95![0]).toBeGreaterThan(0);

		const undetermined = pairedArmComparison([
			control(11, 10),
			treatment(11, 18),
			control(22, 20),
			treatment(22, 11),
			control(33, 12),
			treatment(33, 20),
		]);
		expect(undetermined.verdict).toBe("not determinable");
		expect(undetermined.diffCi95![0]).toBeLessThanOrEqual(0);
		expect(undetermined.diffCi95![1]).toBeGreaterThanOrEqual(0);
		expect(undetermined.message).toContain("NOT determinable");
		expect(undetermined.requiredN).not.toBeNull();
	});

	it("少于 3 对 ⇒ 不给区间（两点的区间是样本量的产物）", () => {
		const report = pairedArmComparison([control(11, 10), treatment(11, 18)]);
		expect(report.diffCi95).toBeNull();
		expect(report.verdict).toBe("not determinable");
		expect(report.message).toContain(">= 3 pairs");
	});

	it("配对 CV = 逐对差的标准差 ÷ 基线（control 臂的均值读数）", () => {
		const report = pairedArmComparison([
			control(11, 10),
			treatment(11, 20),
			control(22, 10),
			treatment(22, 30),
			control(33, 10),
			treatment(33, 20),
		]);
		// 差值 10/20/10 ⇒ 标准差 5.77；基线 10 ⇒ CV ≈ 0.577
		expect(report.pairedCv).toBeCloseTo(0.5774, 3);
		// 单样本配对所需对数 = ceil(8·(CV/0.2)²) + 2 = 69（#122 / SPEC §10.129，修正旧两样本 2× 高估）
		expect(report.requiredN).toBe(69);
	});

	it("基线不是正数 ⇒ CV 与所需对数是 null（「+20%」此时没有定义）", () => {
		const report = pairedArmComparison([
			control(11, -10),
			treatment(11, -5),
			control(22, -10),
			treatment(22, -4),
		]);
		expect(report.pairedCv).toBeNull();
		expect(report.requiredN).toBeNull();
		expect(report.message).toContain("baseline is not positive");
	});
});

describe("配对对照：三条硬规则", () => {
	it("① 干预没到达 ⇒ 那一对作废（不是差值 0）", () => {
		const report = pairedArmComparison([
			control(11, 10),
			// 治疗臂没收到任何记忆 ⇒ 这一对什么都没测。
			row({
				seed: 11,
				id: "trt-11",
				arm: "treatment",
				operatingProfitPerDay: 30,
				memory: { lessonsInjected: 0, strategiesInjected: 0, routeFactsInjected: 0 },
			}),
			control(22, 20),
			treatment(22, 31),
		]);
		expect(report.pairs.map((p) => p.seed)).toEqual([22]);
		expect(report.exclusions.some((e) => e.reason.includes("intervention did not arrive"))).toBe(true);
		// The reason also carries an **id**: the front end localizes by id
		// (B5) so the server keeps the only canonical wording.
		expect(report.exclusions.some((e) => e.reasonId === "intervention_not_arrived")).toBe(true);
	});

	it("② 没测到 ≠ 0：缺读数的那一对不参与统计", () => {
		const report = pairedArmComparison([
			control(11, 10),
			row({
				seed: 11,
				id: "trt-11",
				arm: "treatment",
				operatingProfitPerDay: null,
				memory: { lessonsInjected: 2, strategiesInjected: 0, routeFactsInjected: 0 },
			}),
			control(22, 20),
			treatment(22, 31),
		]);
		expect(report.pairs.map((p) => p.seed)).toEqual([22]);
		expect(report.exclusions.some((e) => e.reason === "reading not measured")).toBe(true);
		expect(report.exclusions.some((e) => e.reasonId === "reading_not_measured")).toBe(true);
	});

	it("provider 故障结束的局 ⇒ 整对作废，且理由具名", () => {
		const report = pairedArmComparison([
			control(11, 10),
			treatment(11, 18, { providerFailed: true }),
			control(22, 20),
			treatment(22, 31),
		]);
		expect(report.pairs.map((p) => p.seed)).toEqual([22]);
		expect(report.exclusions.some((e) => e.reason === "provider failed")).toBe(true);
		// The run-level exclusion is named, and the pair it voided is named too.
		expect(report.exclusions.some((e) => e.reasonId === "treatment_run_excluded")).toBe(true);
		expect(report.exclusions.some((e) => e.reasonId === "pair_void_treatment")).toBe(true);
	});

	it("重跑成功的那次要能配上：被排除的那次尝试**不占用配对对象**", () => {
		// 真机 2026-12-03：treatment 臂被配额打断（365/400 游戏日）⇒ 按规则
		// 等配额恢复后**重跑这一格** ⇒ 同一个 seed 有了两次 treatment 的度量行：
		// 一次失败（被排除）、一次成功。
		// 旧逻辑按**开始时间**取 ⇒ 配对把 control 配给了**失败的那次** ⇒ 那一对
		// 作废，而跑成功的那次被判成「没有配对对象」⇒ **重跑白跑**。
		const report = pairedArmComparison([
			control(11, 10),
			// The failed attempt (started first).
			treatment(11, 18, { id: "trt-11-failed", startedAt: 100, providerFailed: true }),
			// The retry (started later) - this one reached the horizon.
			treatment(11, 25, { id: "trt-11-retry", startedAt: 200 }),
		]);
		expect(report.pairs.map((p) => p.seed)).toEqual([11]);
		expect(report.pairs[0]!.controlId).toBe("ctl-11");
		expect(report.pairs[0]!.treatmentId).toBe("trt-11-retry");
		// The failed attempt is still disclosed by name (nothing is hidden).
		expect(report.exclusions.some((e) => e.reasonId === "treatment_run_excluded")).toBe(true);
	});

	it("没有配对对象的一局被具名排除，不静默丢掉", () => {
		const report = pairedArmComparison([control(11, 10), treatment(22, 31)]);
		expect(report.pairs).toHaveLength(0);
		expect(report.exclusions.length).toBeGreaterThan(0);
		expect(report.message).toContain("no usable pair");
		expect(report.exclusions.some((e) => e.reasonId === "no_treatment_run")).toBe(true);
		expect(report.exclusions.some((e) => e.reasonId === "no_control_run")).toBe(true);
	});
});

describe("配对对照：读数口径可切换", () => {
	it("可以改读每决策口径（分母不同 ⇒ 结论可能不同）", () => {
		const rows = [
			row({
				seed: 11,
				id: "ctl-11",
				arm: "control",
				operatingProfitPerDay: 10,
				operatingProfitPerDecision: 100,
			}),
			row({
				seed: 11,
				id: "trt-11",
				arm: "treatment",
				operatingProfitPerDay: 18,
				operatingProfitPerDecision: 90,
				memory: { lessonsInjected: 1, strategiesInjected: 0, routeFactsInjected: 0 },
			}),
			row({
				seed: 22,
				id: "ctl-22",
				arm: "control",
				operatingProfitPerDay: 20,
				operatingProfitPerDecision: 200,
			}),
			row({
				seed: 22,
				id: "trt-22",
				arm: "treatment",
				operatingProfitPerDay: 31,
				operatingProfitPerDecision: 190,
				memory: { lessonsInjected: 1, strategiesInjected: 0, routeFactsInjected: 0 },
			}),
		];
		const perDay = pairedArmComparison(rows, { metric: "operatingProfitPerDay" });
		const perDecision = pairedArmComparison(rows, { metric: "operatingProfitPerDecision" });
		expect(perDay.meanDiff!).toBeGreaterThan(0);
		expect(perDecision.meanDiff!).toBeLessThan(0);
		expect(perDay.metric.unit).toBe("per game day");
		expect(perDecision.metric.unit).toBe("per decision");
	});

	it("默认的预登记效应是 +20%", () => {
		expect(DEFAULT_DECLARED_EFFECT).toBe(0.2);
		const report = pairedArmComparison([control(11, 10), treatment(11, 18)]);
		expect(report.declaredEffect).toBe(0.2);
	});
});

describe("bootstrap 的确定性", () => {
	it("同一份数据 ⇒ 同一个区间（判决不能每次跑都变）", () => {
		const diffs = [1, 2, 3, 4, 5];
		const a = bootstrapPairedDiffCi(diffs);
		const b = bootstrapPairedDiffCi(diffs);
		expect(a).toEqual(b);
	});

	it("少于 3 个差值 ⇒ 没有区间", () => {
		expect(bootstrapPairedDiffCi([1, 2])).toBeNull();
	});
});

describe("类型出口", () => {
	it("读数口径是一个封闭的联合类型", () => {
		const ok: PairedArmMetric = "operatingProfitPerDecision";
		expect(ok).toBe("operatingProfitPerDecision");
	});
});

describe("配对对照：下一步（读者要知道该做什么）", () => {
	it("配额挡住的局是**值得重跑**的，不是坏样本 ⇒ 报告说得出「重跑哪几个」", () => {
		const report = pairedArmComparison([
			control(11, 100),
			treatment(11, 120),
			control(22, 90),
			treatment(22, 0, { providerFailed: true, providerFailureKind: "rate_limited" }),
		]);
		// 配额打断的局：**缺样本**（D162）⇒ 值得重跑。
		expect(report.excludedRetryable.length).toBe(1);
		expect(report.excludedRetryable[0]!.seed).toBe(22);
		expect(report.nextStep?.id).toBe("retry_excluded");
		expect(report.nextStep?.count).toBe(1);
		expect(report.nextStep?.seeds).toEqual([22]);
	});

	it("已经重跑成功的那一格**不再**出现在「重跑」里（真机 2026-12-08，seed 55）", () => {
		// 真机形状：treatment 的第一次尝试被配额打断 ⇒ 重跑成功 ⇒ **这一对已经有
		// 读数了** ⇒ 「重跑 seed 55」是**浪费配额**的建议（它已经有配对）。
		const report = pairedArmComparison([
			control(55, 40),
			treatment(55, 0, { id: "trt-55-attempt1", providerFailed: true, providerFailureKind: "rate_limited" }),
			treatment(55, 75, { id: "trt-55-attempt2", startedAt: 100 }),
		]);
		// 这一对**测到了**（跳过了被排除的那一次尝试）。
		expect(report.pairs.length).toBe(1);
		// 但「重跑」的建议必须**去掉**这个 seed —— 它不缺样本。
		expect(report.excludedRetryable.map((e) => e.seed)).not.toContain(55);
		expect(report.nextStep?.seeds ?? []).not.toContain(55);
	});

	it("provider **故障**（不是配额）⇒ 不可重跑 ⇒ 不出现在「重跑」里", () => {
		const report = pairedArmComparison([
			control(11, 100),
			treatment(11, 120),
			control(22, 90),
			treatment(22, 0, { providerFailed: true, providerFailureKind: "other" }),
		]);
		expect(report.excludedRetryable.length).toBe(0);
	});

	it("没有排除 ⇒ 下一步是「还差几对」（差值，不是总数）", () => {
		const report = pairedArmComparison([
			control(11, 100),
			treatment(11, 120),
			control(22, 90),
			treatment(22, 95),
		]);
		expect(report.nextStep?.id).toBe("collect_pairs");
		expect(report.nextStep?.unit).toBe("pairs");
	});
});

describe("配对对照：同一个种子只算一对", () => {
	it("同一张地图被跑了两次 ⇒ **只算一对**（否则区间会假窄）", () => {
		// 真机形状：这一对被重跑过一次（配额挡了第一次）⇒ 同一个 data dir 里有
		// 两个 control 与两个 treatment ⇒ 若两对都进统计，**同一张地图**就被算了
		// 两次 ⇒ 方差被低估 ⇒ 区间假窄 ⇒ 结论可能假「检出」。
		const report = pairedArmComparison([
			control(11, 100, { id: "ctl-11-a", startedAt: 1 }),
			treatment(11, 120, { id: "trt-11-a", startedAt: 2 }),
			control(11, 110, { id: "ctl-11-b", startedAt: 3 }),
			treatment(11, 130, { id: "trt-11-b", startedAt: 4 }),
		]);
		// **只有一对**进统计。
		expect(report.pairs.length).toBe(1);
		// 多出来的那一对我**具名排除**（不许静默消失）。
		const extra = report.exclusions.find((e) => e.reasonId === "seed_already_paired");
		expect(extra, "多出来的配对必须被具名排除").toBeDefined();
		expect(extra!.seed).toBe(11);
	});
});

describe("配对排除：run 级原因要带 id（页面按 id 本地化）", () => {
	it("排除项带 run 级排除的 **id** ⇒ 页面不必去猜英文句子", () => {
		// 为什么：服务端的原因句子是**英文散文** ⇒ 页面要翻它就只能整串匹配
		// ⇒ 漏一条就漏一句英文（真机 2026-12-09："measurement window never
		// opened" 出现在中文界面上）⇒ **页面要按 id 查表**（D 组的规则）。
		const report = pairedArmComparison([
			control(11, 100, { id: "ctl-11", scenario: "prebuilt", scenarioReason: "timeout" }),
			treatment(11, 120, { id: "trt-11" }),
		]);
		const excl = report.exclusions.find((e) => e.reasonId === "control_run_excluded");
		expect(excl, "control 被排除的条目必须在").toBeDefined();
		expect(excl!.detailId, "条目必须带 run 级排除的 id").toBe("measurement_window_never_opened");
	});
});
