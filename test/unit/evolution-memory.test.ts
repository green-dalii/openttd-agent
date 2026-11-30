/**
 * Unit tests — 记忆的装载与注入,以及局终反思的编排。
 *
 * 职责: 锁定"记忆真的接上了"这条链路——开局读库 → 选出要注入的 → 计数记账;
 *   局终反思 → 蒸馏 → 落盘。用注入的假 `complete`,不碰网络。
 * 事实来源: SPEC §5.1（局生命周期）、§5.2、§5.3,docs/EVOLUTION.md §4。
 * 禁止: 在此发真实 LLM 请求。
 *
 * 为什么这些断言是"接线"而不是"逻辑":本仓库最贵的一课（AGENTS §5.1）是
 * **功能写好了但根本没接上**——`lessonsProvider` 存在了十几版却没人喂。
 * 所以这里明确断言:注入计数 > 0、且真的出现在 prompt 里。
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	loadMemory,
	makeLessonProvider,
	memoryCounts,
	recallLessons,
	renderRecallHit,
	type LoadedMemory,
} from "../../src/evolution/memory.js";
import { runReflection } from "../../src/evolution/reflection-run.js";
import { createReflectionTools } from "../../src/evolution/reflect-tools.js";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { pruningTransformContext } from "../../src/agent/context.js";
import { appendLessons, appendStrategies, readLessons, readStrategies } from "../../src/evolution/store.js";
import { lessonId, type Lesson } from "../../src/evolution/lessons.js";
import { MIN_STRATEGY_PROFIT_PER_DAY, selectStrategies, strategyId } from "../../src/evolution/strategies.js";
import type { StrategyCard } from "../../src/evolution/types.js";

const NOW = 1_700_000_000_000;

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "evo-mem-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function lesson(over: Partial<Lesson> = {}): Lesson {
	const text = over.text ?? "build near towns";
	return {
		id: lessonId(text),
		text,
		outcome: { metric: "delivered", before: 0, after: 120 },
		confidence: 0.6,
		evidence: ["delivered 120 after the second town was connected"],
		sourceSessionId: "s1",
		sourceSeed: 7,
		createdAt: NOW - 1000,
		...over,
	};
}

function card(over: Partial<StrategyCard> = {}): StrategyCard {
	const params = over.params ?? { distance: 24 };
	return {
		id: strategyId(over.action ?? "build_bus_route", params),
		name: over.action ?? "build_bus_route",
		action: over.action ?? "build_bus_route",
		params,
		profitPerDayPerRun: [MIN_STRATEGY_PROFIT_PER_DAY + 10, MIN_STRATEGY_PROFIT_PER_DAY + 20],
		// The gate reads **operating profit** (2026-11-14): net cash flow contains
		// building/vehicles, so it is negative by construction while a run builds.
		operatingProfitPerDayPerRun: [MIN_STRATEGY_PROFIT_PER_DAY + 10, MIN_STRATEGY_PROFIT_PER_DAY + 20],
		evidence: ["money +18000"],
		// 一局一个读数：两个读数 ⇒ 两个独立局（真机发现 2026-11-10）。
		sourceSessionIds: ["s1", "s2"],
		createdAt: NOW - 1000,
		enabled: true,
		...over,
	};
}

const FACTS = {
	sessionId: "s9",
	seed: 3,
	summary: {
		money: 1000,
		vehicleCount: 2,
		stationCount: 1,
		decisions: 4,
		toolCalls: 3,
		toolFailures: 0,
		constructionDone: true,
		durationMs: 60000,
		// The strategy gate is a **profit rate** (Issue #104 P0b): the reading is
		// now this run's net cash flow per elapsed game day (not `income / 365`).
		// Without it a sample cannot be judged, so the pool must stay empty.
		netCashFlow: 365 * 40,
		profitPerDay: 40,
		// The gate's measure (2026-11-14): operating profit per game day.
		operatingProfitPerDay: 40,
		operatingProfitPerDecision: null,
		deliveredPerDecision: null,
		simulatedDays: 365,
		income: 365 * 40,
	},
	evidence: ["1950-01: built bus route, ok"],
};


/**
 * R2b：反思走 pi-agent-core 的 Agent + 记录工具，所以测试用 faux provider
 * 脚本化**工具调用**（不再是"输出一段 JSON 由我们解析"）。
 */
function reflectLlm(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0]) {
	const faux = createFauxCore({});
	faux.setResponses(responses);
	return { streamFn: faux.streamSimple, model: faux.getModel() };
}
/** 一次 record_lesson 工具调用。 */
function lessonCall(args: Record<string, unknown>) {
	return fauxAssistantMessage([fauxToolCall("record_lesson", args)]);
}
/** 一条合法观察 + 一张策略卡（原为一段 GOOD JSON，现在是一串工具调用）。 */
const GOOD_CALLS = () => [
	lessonCall({
		text: "the second route delivered 137 units in 300 game days",
		outcome: { metric: "delivered", before: 0, after: 137 },
		evidence: ["delivered 137 between 1950-01 and 1950-11"],
		confidence: 0.7,
	}),
	fauxAssistantMessage([
		fauxToolCall("record_strategy", {
			action: "build_bus_route",
			params: { distance: 20 },
			evidence: ["money +20000"],
		}),
	]),
	fauxAssistantMessage("done"),
];

describe("memory: loadMemory(开局读库)", () => {
	it("空库 -> 空记忆,provider 返回空数组(不注入任何东西)", () => {
		const mem = loadMemory(dir, { now: NOW, inject: true });
		expect(mem.lessons).toEqual([]);
		expect(mem.strategies).toEqual([]);
		expect(makeLessonProvider(mem)()).toEqual([]);
		expect(memoryCounts(mem)).toEqual({ lessonsInjected: 0, strategiesInjected: 0 });
	});

	it("装载已确认的策略与被选中的 lessons", () => {
		appendLessons(dir, [lesson({ text: "a" }), lesson({ text: "b" })]);
		appendStrategies(dir, [card()]);
		const mem = loadMemory(dir, { now: NOW, inject: true });
		expect(mem.lessons).toHaveLength(2);
		expect(mem.strategies).toHaveLength(1);
	});

	it("未人工确认的策略不装载(SPEC §5.3 guardrail)", () => {
		appendStrategies(dir, [card({ enabled: false })]);
		expect(loadMemory(dir, { now: NOW, inject: true }).strategies).toEqual([]);
	});

	it("被覆盖/过期的 lessons 不装载", () => {
		appendLessons(dir, [
			lesson({ text: "live" }),
			lesson({ text: "dead", supersededBy: "x", confidence: 0.9 }),
		]);
		const mem = loadMemory(dir, { now: NOW, inject: true });
		expect(mem.lessons.map((l) => l.text)).toEqual(["live"]);
	});

	it("限量生效(不能把整库塞进 prompt)", () => {
		appendLessons(
			dir,
			Array.from({ length: 30 }, (_, i) => lesson({ text: `l${i}` })),
		);
		expect(loadMemory(dir, { now: NOW, limit: 3, inject: true }).lessons).toHaveLength(3);
	});

	it("注入行数的计数与实际注入内容一致(记账必须诚实)", () => {
		appendLessons(dir, [lesson({ text: "a" }), lesson({ text: "b" })]);
		appendStrategies(dir, [card()]);
		const mem = loadMemory(dir, { now: NOW, inject: true });
		const lines = makeLessonProvider(mem)();
		const counts = memoryCounts(mem);
		expect(counts.lessonsInjected).toBe(2);
		expect(counts.strategiesInjected).toBe(1);
		expect(lines).toHaveLength(3);
	});

	it("注入内容是可辨认的'对过去的陈述'，不是祈使句", () => {
		appendLessons(dir, [lesson({ text: "depots within 8 tiles of a station loaded faster" })]);
		const lines = makeLessonProvider(loadMemory(dir, { now: NOW, inject: true }))();
		expect(lines.join(" ")).toContain("depots within 8 tiles of a station loaded faster");
		// RL harness：只能给"发生过什么"，不能给"该做什么"。
		// R2（2026-09-18）：格式从 "Previously an action like this paid off: …"
		// 改为 "Recorded in an earlier game: … [<metric> before -> after]" ——
		// 旧格式**替模型断言了因果**（paid off），而那条因果从未被验证过。
		expect(lines[0]).toMatch(/recorded in an earlier game/i);
		expect(lines[0]).not.toMatch(/paid off|should|must/i);
		expect(lines[0]).not.toMatch(/^(do|avoid|don't)\b/i);
	});

	it("默认**注入**：跨局记忆是自我进化的机制（项目决定 2026-09-12）", () => {
		// 曾经我把默认改成了"关闭"，理由是不给 agent 递结论。项目所有者否了：
		// **跨局记忆当然要存在，这是 agent 能自进化的关键。**
		// 所以约束落在**内容**上（只能是 agent 自己观察到的记录，不能是 harness 的建议），
		// 而不是"记忆存在与否"。
		appendLessons(dir, [lesson({ text: "keep depots close" })]);
		appendStrategies(dir, [card({ enabled: true })]);

		const on = loadMemory(dir, { now: NOW });
		expect(on.lines.length).toBeGreaterThan(0);
		expect(memoryCounts(on).lessonsInjected).toBe(1);

		// 关掉时必须连库都不读，这样记的 0 才是真话（M3 对照组的自变量）
		const off = loadMemory(dir, { now: NOW, inject: false });
		expect(off.lines).toEqual([]);
		expect(off.lessons).toEqual([]);
		expect(memoryCounts(off).lessonsInjected).toBe(0);
	});

	it("provider 是纯函数式的:多次调用结果一致(同局内不得漂移)", () => {
		appendLessons(dir, [lesson({ text: "a" })]);
		const provider = makeLessonProvider(loadMemory(dir, { now: NOW, inject: true }));
		expect(provider()).toEqual(provider());
	});

	it("损坏的库文件不会让装载抛异常", () => {
		appendLessons(dir, [lesson({ text: "a" })]);
		// corrupt the store and reload
		rmSync(path.join(dir, "evolution", "lessons.jsonl"));
		expect(() => loadMemory(dir, { now: NOW, inject: true })).not.toThrow();
		expect(loadMemory(dir, { now: NOW, inject: true }).lessons).toEqual([]);
	});
});

describe("reflection-run: runReflection(局终反思编排)", () => {
	it("把反思产出的 lessons 落盘", async () => {
		const r = await runReflection({
			...reflectLlm(GOOD_CALLS()),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.ok).toBe(true);
		expect(r.lessonsSaved).toBe(1);
		expect(readLessons(dir)).toHaveLength(1);
		expect(readLessons(dir)[0]!.sourceSessionId).toBe("s9");
	});

	it("单局策略不会被提升(SPEC §5.3:已验证局>=2 才通过门槛)", async () => {
		const r = await runReflection({ ...reflectLlm(GOOD_CALLS()), dataDir: dir, facts: FACTS, now: NOW });
		expect(r.strategiesPromoted).toBe(0);
		// The sample IS kept as a candidate: the gate needs 2 games, so game 1's
		// sample must persist somewhere or the gate is unreachable.
		const pool = readStrategies(dir);
		expect(pool).toHaveLength(1);
		expect(pool[0]!.profitPerDayPerRun).toHaveLength(1);
		expect(pool[0]!.enabled).toBe(false);
	});

	it("未通过门槛的候选不得被注入(池子本身不可注入)", () => {
		// The pool holds candidates; injection must still require the gate. Without
		// this, a single game's sample would be teachable advice.
		// 两个口径都只留**一个**读数 ⇒ 只算一局 ⇒ 过不了"已验证局≥2"（闸读运营利润）。
		const candidate: StrategyCard = {
			...card(),
			enabled: true,
			profitPerDayPerRun: [999999],
			operatingProfitPerDayPerRun: [999999],
		};
		const mem = { lessons: [], strategies: selectStrategies([candidate]), lines: [] };
		expect(mem.strategies).toEqual([]);
	});

	it("通过门槛但未人工确认的策略也不注入(SPEC §5.3 guardrail)", () => {
		const promoted: StrategyCard = { ...card(), enabled: false };
		expect(selectStrategies([promoted])).toEqual([]);
	});

	it("两次不同局的同模式采样累计后入库", async () => {
		await runReflection({ ...reflectLlm(GOOD_CALLS()), dataDir: dir, facts: FACTS, now: NOW });
		await runReflection({
			...reflectLlm(GOOD_CALLS()),
			dataDir: dir,
			facts: { ...FACTS, sessionId: "s10" },
			now: NOW + 1000,
		});
		const cards = readStrategies(dir);
		expect(cards).toHaveLength(1);
		expect(cards[0]!.profitPerDayPerRun).toHaveLength(2);
	});

	it("没有证据的反思不落盘", async () => {
		const r = await runReflection({
			...reflectLlm([
				lessonCall({
					text: "the route delivered 137 units",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: [],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.lessonsSaved).toBe(0);
		expect(readLessons(dir)).toEqual([]);
	});

	it("模型调用失败 -> 报告错误但**不抛异常**(反思失败不得毁掉整局)", async () => {
		// provider 抛错：反思必须把错误报出来，而不是把整局的收尾带崩
		const boom = reflectLlm([]);
		const r = await runReflection({
			streamFn: (async () => {
				throw new Error("network down");
			}) as never,
			model: boom.model,
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.ok).toBe(false);
		expect(String(r.error)).toContain("network down");
		expect(r.lessonsSaved).toBe(0);
	});

	it("模型没有调用任何记录工具 -> ok 但零产出(不算错误)", async () => {
		const r = await runReflection({
			...reflectLlm([fauxAssistantMessage("lol no tools")]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.lessonsSaved).toBe(0);
		expect(r.strategiesPromoted).toBe(0);
	});

	it("累计落盘而不是覆盖(跨局累积)", async () => {
		await runReflection({ ...reflectLlm(GOOD_CALLS()), dataDir: dir, facts: FACTS, now: NOW });
		await runReflection({
			...reflectLlm([
				lessonCall({
					text: "a 239-tile route was still under construction at the horizon",
					outcome: { metric: "construction", before: 0, after: 1 },
					evidence: ["road still building at the horizon"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: { ...FACTS, sessionId: "s10" },
			now: NOW + 1000,
		});
		expect(readLessons(dir)).toHaveLength(2);
	});

	it("prompt 用的是这一局的事实", async () => {
		// 捕获真实发往 provider 的 system + messages（反思现在走 Agent）
		const llm = reflectLlm([fauxAssistantMessage("done")]);
		let seen = "";
		const streamFn = (async (model: never, context: { systemPrompt?: string; messages?: unknown[] }) => {
			seen = `${context.systemPrompt}\n${JSON.stringify(context.messages)}`;
			return llm.streamFn(model as never, context as never);
		}) as never;
		await runReflection({ streamFn, model: llm.model, dataDir: dir, facts: FACTS, now: NOW });
		expect(seen).toContain("s9");
		expect(seen).toContain("1950-01: built bus route, ok");
	});
});

describe("memory: LoadedMemory 形状", () => {
	it("计数为 0 时 provider 也不注入(空记忆必须是无副作用的)", () => {
		const empty: LoadedMemory = { lessons: [], strategies: [], lines: [] };
		expect(makeLessonProvider(empty)()).toEqual([]);
		expect(memoryCounts(empty)).toEqual({ lessonsInjected: 0, strategiesInjected: 0 });
	});
});

describe("memory: 注入到底有没有进到 prompt(接线证明)", () => {
	// The most expensive lesson in this repo (AGENTS §5.1) is a component that was
	// written, tested, and never connected. `lessonsProvider` sat unfed for ten
	// versions. So this asserts the whole chain end to end within the process:
	// store -> loadMemory -> provider -> transformContext -> messages.
	it("装载的 lesson 真的出现在送往模型的消息里", async () => {
		appendLessons(dir, [lesson({ text: "depots within 8 tiles of a station loaded faster" })]);
		const mem = loadMemory(dir, { now: NOW, inject: true });
		const transform = pruningTransformContext({
			keepRecent: 5,
			lessonsProvider: makeLessonProvider(mem),
		});
		const out = await transform([
			{ role: "user", content: "do something" } as never,
		]);
		const text = JSON.stringify(out);
		expect(text).toContain("depots within 8 tiles of a station loaded faster");
	});

	it("策略卡也进入注入(不只是 lesson)", async () => {
		appendStrategies(dir, [card()]);
		const mem = loadMemory(dir, { now: NOW, inject: true });
		const transform = pruningTransformContext({ lessonsProvider: makeLessonProvider(mem) });
		const out = await transform([{ role: "user", content: "hi" } as never]);
		expect(JSON.stringify(out)).toContain("build_bus_route");
	});

	it("空记忆时不注入任何额外消息(没有 memory 的游戏不受影响)", async () => {
		const mem = loadMemory(dir, { now: NOW, inject: true });
		const transform = pruningTransformContext({ lessonsProvider: makeLessonProvider(mem) });
		const msgs = [{ role: "user", content: "hi" } as never];
		const out = await transform(msgs);
		expect(out).toHaveLength(1);
	});

	it("没有 provider 时行为不变(向后兼容)", async () => {
		const transform = pruningTransformContext({ keepRecent: 40 });
		const msgs = [{ role: "user", content: "hi" } as never];
		expect(await transform(msgs)).toHaveLength(1);
	});
});

/**
 * R2 闭环：**经验可以被推翻**（2026-09-18）。
 *
 * `supersededBy` 从 Phase C 起就在类型里、`selectLessons` 也一直按它过滤，
 * 但全项目没有一处给它赋值 —— 记忆只增不减，一条被后续游戏否证的观察会
 * 永久注入。这条测试走完整条路：反思看到现库 → 模型给出 supersedes →
 * 落盘时作废 → 注入端不再出现。
 */
describe("R2: 反思 → 落盘 的 supersede 闭环", () => {
	it("第二局推翻第一局的观察：旧条被作废，且不再进入注入", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "r2-sup-"));
		// 第一局：记录一条观察
		await runReflection({
			...reflectLlm([
				lessonCall({
					text: "adding vehicles beyond 15 increased deliveries",
					outcome: { metric: "delivered", before: 1088, after: 1200 },
					evidence: ["delivered 1200 at 18 vehicles"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		const first = readLessons(dir);
		expect(first).toHaveLength(1);
		const victimId = first[0]!.id;

		// 第二局：模型看到现库，并声明取代它
		// 反思输入里带上了现库（id + 文本）→ 模型因此能给出 supersedes
		const llm2 = reflectLlm([
			lessonCall({
				text: "adding vehicles beyond 15 did not increase deliveries",
				outcome: { metric: "delivered", before: 1088, after: 1088 },
				evidence: ["delivered 1088 at 15 and at 21 vehicles"],
				supersedes: [victimId],
			}),
			fauxAssistantMessage("done"),
		]);
		const r = await runReflection({
			...llm2,
			dataDir: dir,
			facts: { ...FACTS, sessionId: "s2" },
			now: NOW + 1000,
		});

		// 反驳必须真的落地（模型是在提示里看到 id 才能给出 supersedes）
		expect(r.lessonsSuperseded).toBe(1);

		const after = readLessons(dir);
		expect(after.find((l) => l.id === victimId)?.supersededBy).toBeTruthy();
		// 注入端：被推翻的那条不再出现（selectLessons 的既有规则）
		const injected = makeLessonProvider(loadMemory(dir, { now: NOW + 2000, inject: true }))();
		expect(injected.join(" ")).not.toContain("adding vehicles beyond 15 increased deliveries");
		expect(injected.join(" ")).toContain("did not increase");
	});

	it("模型给出的是建议句时，一条都不入库（内容级边界在产出处生效）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "r2-advice-"));
		const r = await runReflection({
			...reflectLlm([
				lessonCall({
					text: "Build a single bus route first",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["e"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.lessonsSaved).toBe(0);
		expect(readLessons(dir)).toHaveLength(0);
	});
});

/**
 * R2b 的**关键性质**（2026-09-18）：拒绝必须回到模型，模型因此可以改写。
 *
 * 旧路（文本补全 + JSON 解析）的缺陷不是"会漏"，而是**静默**：
 * 模型写了一句"Build a single bus route first"，解析器丢掉它，
 * 模型永远不知道发生了什么，下一局还会这么写。
 * 现在记录工具在 `execute` 里抛错，pi-agent-core 把错误作为工具结果回给模型，
 * 因此**下一次工具调用可以看到理由并改写成观察句**。
 */
describe("R2b: 拒绝回到模型，模型可以改写", () => {
	it("先被拒（建议句）→ 再改写（观察句）→ 最终入库", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "r2b-retry-"));
		const r = await runReflection({
			...reflectLlm([
				// 第一次尝试：写成了建议 → 应被拒
				lessonCall({
					text: "Build a single bus route first",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["e"],
				}),
				// 第二次尝试：改写成观察 → 应被接受
				lessonCall({
					text: "the first route delivered 137 units in 300 game days",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["delivered 137 between 1950-01 and 1950-11"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		// 拒绝被记录下来（可观测），且最终有产出
		expect(r.rejections.length).toBe(1);
		expect(r.rejections[0]).toMatch(/instruction|advice/i);
		expect(r.lessonsSaved).toBe(1);
		const stored = readLessons(dir);
		expect(stored).toHaveLength(1);
		expect(stored[0]!.text).toContain("delivered 137 units");
		// 工具描述里承诺了"被拒会告诉你为什么"——模型据此才会去改写
		const desc = createReflectionTools({ lessons: [], strategies: [], rejections: [] }, { sessionId: "s", seed: 1, now: 0 })
			.find((t) => t.name === "record_lesson")!.description;
		expect(desc).toMatch(/rejected|you will be told why/i);
	});

	it("全部被拒 → lessonsSaved 为 0，但拒绝理由仍然在报告里（不等于什么都没发生）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "r2b-allrej-"));
		const r = await runReflection({
			...reflectLlm([
				lessonCall({ text: "Prefer one solid route", outcome: { metric: "delivered", before: 0, after: 1 }, evidence: ["e"] }),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.lessonsSaved).toBe(0);
		expect(r.rejections.length).toBe(1);
	});
});

/**
 * M1（2026-09-19）：反思产出率必须**可诊断**。
 *
 * 事故：同配置下 1/2 局模型一次记录工具都没调用。当时唯一的记录是
 * `0 lesson(s) kept`——**看不出模型到底说了什么**（M1 诊断因此卡住）。
 * 规则（D28 同类）：一条会产出结论的路径，必须留下"当时到底发生了什么"的证据。
 */
describe("M1: 反思的回复必须可诊断", () => {
	it("模型没调用工具时，报告里带着它实际说的内容（截断）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "m1-preview-"));
		const long = "I reviewed the game and there is nothing worth recording. ".repeat(20);
		const r = await runReflection({
			...reflectLlm([fauxAssistantMessage(long)]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.toolCalls).toBe(0);
		expect(r.replyPreview.length).toBeGreaterThan(0);
		expect(r.replyPreview.length).toBeLessThanOrEqual(300); // 有界，不能把整段回复塞进报告
		expect(r.replyPreview).toContain("nothing worth recording");
		// 单行：报告是要打进日志的，换行会伪造结构
		expect(r.replyPreview).not.toMatch(/\n/);
	});

	it("调用了工具时同样记录工具名（诊断用：模型有没有按提示词走）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "m1-names-"));
		const r = await runReflection({
			...reflectLlm([
				lessonCall({
					text: "the route delivered 137 units in 300 game days",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["delivered 137"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.toolCalls).toBe(1);
		expect(r.toolNames).toEqual(["record_lesson"]);
	});

	it("重复调用同一工具会全部记下（诊断它尝试了几次）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "m1-names2-"));
		const r = await runReflection({
			...reflectLlm([
				lessonCall({ text: "Prefer one solid route", outcome: { metric: "delivered", before: 0, after: 1 }, evidence: ["e"] }),
				lessonCall({
					text: "the route delivered 137 units",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["e"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.toolNames).toEqual(["record_lesson", "record_lesson"]);
		expect(r.rejections).toHaveLength(1);
	});
});

/**
 * M1 重试（2026-09-19）：模型"一个工具都没调"时，**再问一次**。
 *
 * 为什么这不算"逼模型编造"：重试消息里给的是 **harness 已知的事实**
 * （这一局下了哪些单、跑到什么阶段、运了多少货）——于是"如实记录"比"编造"更容易。
 * 判据也写死在提示里："若读完这些仍然无可支撑的观察，就什么都不要记"。
 * 重试**上限一次**，且次数必须进报告与账本（否则"重试了多少次"无从审计）。
 */
describe("M1: 0 工具调用时重试一次（有界、记账、不逼编造）", () => {
	it("第一次没调工具 → 重试后成功记录（retries=1）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "m1-retry-"));
		const r = await runReflection({
			...reflectLlm([
				fauxAssistantMessage("I have reviewed the game."),
				lessonCall({
					text: "the route delivered 137 units in 300 game days",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["delivered 137"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.retries).toBe(1);
		expect(r.toolCalls).toBe(1);
		expect(r.lessonsSaved).toBe(1);
	});

	it("第二次仍不调工具 → 如实报告 0（retries=1，不假装成功）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "m1-retry2-"));
		const r = await runReflection({
			...reflectLlm([fauxAssistantMessage("nothing to record"), fauxAssistantMessage("still nothing")]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.retries).toBe(1);
		expect(r.toolCalls).toBe(0);
		expect(r.lessonsSaved).toBe(0);
		expect(r.replyPreview).toContain("still nothing"); // 留下最后一次回复
	});

	it("第一次就调了工具 → **不重试**（faux 只排了一份回复，多余调用会暴露）", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "m1-noretry-"));
		const r = await runReflection({
			...reflectLlm([
				lessonCall({
					text: "the route delivered 137 units in 300 game days",
					outcome: { metric: "delivered", before: 0, after: 137 },
					evidence: ["delivered 137"],
				}),
				fauxAssistantMessage("done"),
			]),
			dataDir: dir,
			facts: FACTS,
			now: NOW,
		});
		expect(r.retries).toBe(0);
		expect(r.lessonsSaved).toBe(1);
	});
});

/**
 * M4a：按需检索（SPEC §10.89）。
 *
 * 契约刻意朴素：**子串匹配**，不是语义检索。测试把这条写下来，防止未来
 * "看起来更聪明"的改动悄悄改变它——模型据此决定要不要再查一次。
 */
describe("recallLessons —— 按需检索", () => {
	function lesson(id: string, text: string): Lesson {
		return {
			id,
			text,
			outcome: { metric: "delivered", before: 0, after: 100 },
			evidence: "e",
			confidence: "medium",
			createdAt: 0,
		} as unknown as Lesson;
	}
	const mem = {
		lessons: [lesson("a", "Route job 101 lost money"), lesson("b", "Fleet of 6 delivered more"), lesson("c", "Two towns are close")],
		strategies: [],
		lines: [],
	} as unknown as Parameters<typeof recallLessons>[0];

	it("无 query 时给最近的若干条（最近在前）", () => {
		const hits = recallLessons(mem, { limit: 2 });
		expect(hits.map((l) => l.id)).toEqual(["c", "b"]);
	});

	it("query 是大小写不敏感的子串匹配", () => {
		expect(recallLessons(mem, { query: "FLEET" }).map((l) => l.id)).toEqual(["b"]);
		expect(recallLessons(mem, { query: "job 101" }).map((l) => l.id)).toEqual(["a"]);
	});

	it("查不到就返回空（不是全部、也不编造）", () => {
		expect(recallLessons(mem, { query: "zzz" })).toEqual([]);
	});

	it("limit 有上限（不让一次调用把整库倒进上下文）", () => {
		expect(recallLessons(mem, { limit: 999 }).length).toBe(3);
	});

	it("没有记忆（--no-memory）时返回空，而不是抛错", () => {
		expect(recallLessons(null, { query: "x" })).toEqual([]);
	});

	it("渲染成事实行时带上实测读数（没有读数就明说）", () => {
		const line = renderRecallHit(mem!.lessons[0]!);
		expect(line).toContain("delivered 0 -> 100");
		expect(line).toContain("[a]");
	});
});

/**
 * M4a 的第二版：**词级匹配 + 重叠排序**（SPEC §10.89）。
 *
 * 为什么要改：真机第一版两个查询（`recall("road completion tiles per day")`、
 * `recall("route completion")`）都返回 **0 命中**（`/tmp/m4a` 审计）。原因不是模型乱问，
 * 而是**子串匹配**要求整串连续出现——模型自然地问"概念"，记录却是自由文本句子。
 * 契约里写明了"substring"没错，但证据表明这个契约在实践中没用。
 *
 * 下面的 fixture 全部来自真实样本（AGENTS §5）：
 *   - 库：`/tmp/m1b/evolution/lessons.jsonl`（12 条合规教训）里的原文；
 *   - 查询：`/tmp/m4a` 审计里模型真实发出的那两条。
 */
describe("recallLessons —— 词级匹配（真实库 + 真实查询）", () => {
	// 来自 /tmp/m1b（截断到实文；outcome 补齐以通过类型）
	function real(id: string, text: string): Lesson {
		return {
			id,
			text,
			outcome: { metric: "delivered", before: 0, after: 0 },
			evidence: "e",
			confidence: "low",
			createdAt: 0,
		} as unknown as Lesson;
	}
	const lib = {
		lessons: [
			real("l1", "The game session delivered 0 cargo units across 32 game days despite completing 3 LLM decisions and 13 tool calls."),
			real("l2", "Route job 101 (towns 14->2) was ordered at decision 0 and the executor reported it built, but 0 cargo was delivered."),
			real("l3", "Two of three ordered route jobs (102 and 103) showed no completion before the run ended at the horizon."),
			real("l4", "The session ended with final money of 222972 and 3 vehicles across 4 stations after 32 game days."),
		],
		strategies: [],
		lines: [],
	} as unknown as Parameters<typeof recallLessons>[0];

	it("模型真实查询「road completion tiles per day」现在必须命中（而不是 0）", () => {
		const hits = recallLessons(lib, { query: "road completion tiles per day" });
		expect(hits.length).toBeGreaterThan(0);
		// 至少命中包含 completion / road 的那条
		expect(hits.map((l) => l.id)).toContain("l3");
	});

	it("模型真实查询「route completion」也要命中", () => {
		const hits = recallLessons(lib, { query: "route completion" });
		expect(hits.map((l) => l.id)).toContain("l3");
	});

	it("命中条数按**词重叠**排序（更相关的在前）", () => {
		const hits = recallLessons(lib, { query: "route jobs completion horizon" });
		expect(hits[0]!.id).toBe("l3"); // 同时含 route/jobs/completion/horizon
	});

	it("仍然尊重 limit（词级匹配会变宽，上限更重要）", () => {
		expect(recallLessons(lib, { query: "the of and", limit: 2 }).length).toBeLessThanOrEqual(2);
	});

	it("停用词/单字符不参与匹配（否则什么都命中）", () => {
		// "a" / "the" / "of" 不该让整库命中
		expect(recallLessons(lib, { query: "a the of" })).toEqual([]);
	});
});
