import { describe, expect, it, vi } from "vitest";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RouteLedger } from "../../src/agent/route-ledger.js";
import { runFinalizeAndReflect } from "../../src/agent/reflect-run.js";
import { makeRouteFactsProvider, routeFactsFromLedger, saveRouteFacts } from "../../src/evolution/route-facts.js";
import { toGameMetric } from "../../src/evolution/metrics.js";

/**
 * Phase C TDD：
 *   C-1 接线 —— 局终把账本事实落盘 route-facts.jsonl；决策上下文注入事实行。
 *   C-2 躺平局降权 —— 零下单局不产出 lesson（§10.43：无可学习策略，纯噪声）。
 * golden 语义来自 cal6/cal7/cal8 真机（job 100/101、towns 9->12/9->17）。
 */

function fakeSession() {
	return {
		id: "s-test",
		current: () => ({
			checkpoints: [{ note: "seed", gameDate: "1950-03-14" }],
			totals: { events: 0, decisions: 0, toolCalls: 0, toolFailures: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costTotal: 0 } },
			startedAt: Date.now(),
		}),
		saveTelemetry: vi.fn(),
		update: vi.fn(),
		addCheckpoint: vi.fn(),
		finalize: vi.fn(),
		// 反思会写审计（reflect-run）；假件缺方法 = catch 吞掉真实接线，
		// 控制台只剩 "reflection error: ... is not a function"（D61 通路≠效果）。
		appendAudit: vi.fn(),
	} as never;
}

function fakeTelemetry(decisions: number) {
	return {
		snapshot: () => ({
			totals: { decisions, toolCalls: 2, toolFailures: 0 },
			usage: { total: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 100, costTotal: 0.001 } },
		}),
	} as never;
}

function fakeWorld() {
	return {
		snapshot: () => ({
			date: { year: 1950, month: 4, day: 1 },
			companies: new Map(),
			towns: [],
			recent: [],
			totalEvents: 0,
		}),
	} as never;
}

/**
 * R2b：反思现在走 Agent + 工具，所以这个接线测试只需要一个**可用的 stub provider**
 * （它什么都不记录 → 反思零产出，但整条收尾路径必须照常跑完）。
 */
const reflectCalls = { n: 0 };
function reflectLlmStub() {
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage("nothing to record")]);
	const base = faux.streamSimple;
	return {
		// 计数包装：用来断言"这一局到底有没有调用反思模型"（C-2 同源规则）
		streamFn: (async (...args: unknown[]) => {
			reflectCalls.n++;
			return (base as unknown as (...a: unknown[]) => unknown)(...args);
		}) as never,
		model: faux.getModel(),
	};
}

async function runFinalize(
	dir: string,
	ledger: RouteLedger,
	decisions: number,
	session = fakeSession(),
	agentPause?: { paused: boolean; at: number; by: "dashboard" | "agent" } | null,
	manifest?: { thinkingLevel: string; toolBudget: number; scaffoldHash: string; payloadHash?: string | null; payloadCount?: number | null },
) {
	return runFinalizeAndReflect({
		cfg: { dataDir: dir, seed: 7 } as never,
		world: fakeWorld(),
		session,
		telemetry: fakeTelemetry(decisions),
		executorPhase: "EX boot j-1",
		reachedDone: false,
		scheduler: { count: () => decisions },
		pendingActions: [],
		routeLedger: ledger,
		getRouteStats: () => [],
		gsErrors: 0,
		toolBudgetBlocks: 3,
		...(manifest ? { manifest } : {}),
		agentPause,
		scenario: "freeform",
		episode: { simulatedDays: 0, horizonDays: null, reachedHorizon: false, stopReason: null },
		arm: "control" as const,
		reflectLlm: reflectLlmStub(),
	});
}

describe("C-1 接线：局终落盘路线事实", () => {
	it("有下单的局：账本 → route-facts.jsonl（确定性，不经 LLM）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rf-"));
		const ledger = new RouteLedger();
		ledger.record({ kind: "passenger", job: 100, fromTown: 9, toTown: 12, decision: 2, orderedAt: 1 });
		ledger.markDone(100, "1950-03-14");
		await runFinalize(dir, ledger, 2);
		const path = join(dir, "evolution", "route-facts.jsonl");
		expect(existsSync(path)).toBe(true);
		const raw = readFileSync(path, "utf8");
		expect(raw).toContain('"from":9');
		expect(raw).toContain('"to":12');
		expect(raw).toContain('"completed":true');
	});

	it("躺平局（零下单）：不写文件、不调用 LLM 反思（C-2 同源）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rf-"));
		const ledger = new RouteLedger(); // 无任何 record
		reflectCalls.n = 0;
		await runFinalize(dir, ledger, 3); // 有决策但零下单
		expect(existsSync(join(dir, "evolution", "route-facts.jsonl"))).toBe(false);
		expect(reflectCalls.n).toBe(0); // C-2：躺平局的"教训"不产出
	});

	it("有下单但全未完成的局：仍然反思（可行性教训有效），事实如实落盘", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rf-"));
		const ledger = new RouteLedger();
		ledger.record({ kind: "passenger", job: 101, fromTown: 9, toTown: 17, decision: 3, orderedAt: 2 });
		reflectCalls.n = 0;
		await runFinalize(dir, ledger, 3);
		expect(reflectCalls.n).toBeGreaterThan(0); // 下单过 → 有可反思的内容
		const raw = readFileSync(join(dir, "evolution", "route-facts.jsonl"), "utf8");
		expect(raw).toContain('"completed":false');
	});
});

describe("C-1 接线：决策上下文注入事实行", () => {
	it("makeRouteFactsProvider：闭包缓存启动时快照，返回事实行；空库 → 空", () => {
		const dir = mkdtempSync(join(tmpdir(), "rf-"));
		expect(makeRouteFactsProvider(dir)()).toEqual([]); // 空库不造占位符
		const ledger = new RouteLedger();
		ledger.record({ kind: "passenger", job: 100, fromTown: 9, toTown: 12, decision: 2, orderedAt: 1 });
		ledger.markDone(100, "1950-03-14");
		// 直接通过 routeFactsFromLedger 落盘（模拟上一局 finalize 做过的事）
		saveRouteFacts(dir, routeFactsFromLedger(ledger.all()));
		const lines = makeRouteFactsProvider(dir)();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("9->12");
		expect(lines[0]).toContain("built");
	});
});

/**
 * N2-5 缺陷的守卫：arm 必须**落进 metrics.jsonl**，否则 compareArms 只能靠
 * 注入计数推断（/tmp/n2ab 因此把 5v5 算成 4v6）。
 */
/**
 * M1（2026-09-19）：反思的证据必须落在**会跑的那条路径**上。
 *
 * 曾经反思的回复只进 console（/tmp 日志会丢），于是"为什么这局 0 lesson"
 * 无从诊断。走完 `runFinalizeAndReflect` 之后，审计里必须真的有一条 reflection 记录
 * ——断言"函数被调用"不等于断言"证据被写下"（MEMORY D28）。
 */
describe("M1 接线：反思证据落审计", () => {
	it("有下单的局：audit.jsonl 里出现 reflection 记录（含工具调用与回复预览）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "m1-audit-"));
		const ledger = new RouteLedger();
		ledger.record({ kind: "passenger", job: 101, fromTown: 9, toTown: 17, decision: 1, orderedAt: 1 });
		const session = fakeSession();
		const seen: Record<string, unknown>[] = [];
		(session as never as { appendAudit: (r: Record<string, unknown>) => void }).appendAudit = (r) =>
			seen.push(r);
		await runFinalize(dir, ledger, 2, session);
		const refl = seen.find((r) => r.type === "reflection");
		expect(refl, "审计里必须有一条 reflection 记录").toBeTruthy();
		expect(refl).toHaveProperty("toolCalls");
		expect(refl).toHaveProperty("replyPreview");
	});
});

describe("R1 接线：工具预算拒绝要进遥测（不许静默降级）", () => {
	it("finalize 交给会话落盘的 metric 里带着 toolBudgetBlocks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r1-budget-"));
		const ledger = new RouteLedger();
		// 有下单是产出记录的前提（C-2：躺平局不产出记录）
		ledger.record({ kind: "passenger", job: 101, fromTown: 9, toTown: 17, decision: 1, orderedAt: 1 });
		const session = fakeSession();
		const seen: Array<{ outcome?: { toolBudgetBlocks?: number; gsErrors?: number } }> = [];
		(session as never as { finalize: (a: never) => void }).finalize = ((a: never) => {
			seen.push(a);
		}) as never;
		await runFinalize(dir, ledger, 2, session);
		expect(seen.at(-1)?.outcome?.toolBudgetBlocks).toBe(3);
		// 通道健康仍然并行记录（预算拒绝不是"通道坏了"，两者分开报）
		expect(seen.at(-1)?.outcome?.gsErrors).toBe(0);
	});
});

describe("arm 落盘守卫（N2-5）", () => {
	it("finalize 写入的 arm 出现在 evolution/metrics.jsonl", async () => {
		const meta = toGameMetric(
			{ id: "x", mode: "agent", status: "aborted", startedAt: 0, seed: 1, llm: { kind: "real" }, arm: "treatment" } as never,
			{ lessonsInjected: 0, strategiesInjected: 0, routeFactsInjected: 0 },
		);
		expect(meta.arm).toBe("treatment");
		// 关键性质：arm 与"注入了多少"无关
		expect(meta.memory.lessonsInjected).toBe(0);
	});
});

/**
 * D4 的机械守卫：**注入通道必须被 `--no-memory` 关掉，并在判据里可查**（SPEC §10.89）。
 *
 * `recall` 是一条**新的记忆通道**。若它在控制臂里仍然可用，两臂之差就不再只是
 * "有没有记忆注入"，而包含"能不能检索"——比较立刻不干净（D4 三问的第二问）。
 * 同时它必须**真的被接线**：`AgentDeps.recall` 缺席时工具会具名拒绝，
 * 所以"忘了接线"与"故意关掉"在行为上看起来一样——只有静态守卫能分开这两种情况。
 */
describe("M4a：recall 的接线与开关", () => {
	const src = readFileSync("src/agent/runner.ts", "utf8");

	it("runner 把本局记忆快照接到 deps.recall（同一份快照）", () => {
		expect(src).toMatch(/deps\.recall = \(q\) => recall(?:Lessons|Memory)\(memory, q\)/);
	});

	it("deps.recall 受 --no-memory 控制（控制臂不得有检索）", () => {
		expect(src).toMatch(/if \(opts\.injectMemory !== false\) \{\s*\n\s*deps\.recall =/);
	});

	it("每次检索都记账（落到审计：'记忆有没有被用'必须可查）", () => {
		expect(src).toMatch(/deps\.onRecall = \(r\) =>[\s\S]{0,200}?appendAudit\(\{ type: "recall"/);
	});
});

/**
 * W1（SPEC §10.101）：局在**暂停中**结束时，outcome 必须带上 `blockedByPause`
 * （以及谁按的 / 什么时候），否则统计无法把它从"没学会"里剔除。
 */
describe("W1: 暂停收场的局写进 outcome", () => {
	it("agentPause.paused=true → outcome.blockedByPause=true + pausedBy=agent + pausedAt", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w1-"));
		const session = fakeSession();
		await runFinalize(dir, new RouteLedger(), 3, session, {
			paused: true,
			at: 1_700_000_000_000,
			by: "agent",
		});
		// finalize 是 mock：结论在它的调用参数里（session.current() 是伪造的读形状）
		const fin = (session as unknown as { finalize: { mock: { calls: unknown[][] } } }).finalize;
		const outcome = (fin.mock.calls[0]?.[0] as { outcome?: Record<string, unknown> }).outcome ?? {};
		expect(outcome.blockedByPause).toBe(true);
		expect(outcome.pausedBy).toBe("agent");
		expect(outcome.pausedAt).toBe(1_700_000_000_000);
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * A run a **person** stopped is not a run that failed to learn (SPEC §10.101).
	 *
	 * 背景（2026-12-11 全面审计）：页面的暂停按钮以前**不记录归因** ⇒
	 * `blockedByPause` 是 undefined ⇒ 那局留在两臂的**平均**里 ⇒ 一个被人
	 * 停掉的局被当成了「没学会」的局。
	 */
	it("页面按停的局：blockedByPause=true 且 pausedBy=dashboard", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w1-"));
		const session = fakeSession();
		await runFinalize(dir, new RouteLedger(), 3, session, {
			paused: true,
			at: 1_700_000_000_001,
			by: "dashboard",
		});
		const fin = (session as unknown as { finalize: { mock: { calls: unknown[][] } } }).finalize;
		const outcome = (fin.mock.calls[0]?.[0] as { outcome?: Record<string, unknown> }).outcome ?? {};
		expect(outcome.blockedByPause).toBe(true);
		expect(outcome.pausedBy).toBe("dashboard");
		rmSync(dir, { recursive: true, force: true });
	});

	it("没有暂停时是 undefined（不是 false）—— 区分“没发生”与“没记录”", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w1-"));
		const session = fakeSession();
		await runFinalize(dir, new RouteLedger(), 3, session, null);
		const fin = (session as unknown as { finalize: { mock: { calls: unknown[][] } } }).finalize;
		const outcome = (fin.mock.calls[0]?.[0] as { outcome?: Record<string, unknown> }).outcome ?? {};
		expect(outcome.blockedByPause).toBeUndefined();
		expect(outcome.pausedBy).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("D6b: the payload fingerprint must survive finalize", () => {
	it("keeps payloadHash/payloadCount instead of dropping them at the whitelist", async () => {
		// The manifest is REBUILT field by field in reflect-run.ts, so a new field
		// added in runner.ts disappears here unless it is listed there too. D3b hit
		// the same shape one layer up; this test is the guard that stops a third.
		const dir = mkdtempSync(join(tmpdir(), "d6b-payload-"));
		const ledger = new RouteLedger();
		ledger.record({ kind: "passenger", job: 101, fromTown: 9, toTown: 17, decision: 1, orderedAt: 1 });
		const session = fakeSession();
		const seen: Array<{ manifest?: Record<string, unknown> }> = [];
		(session as never as { finalize: (a: never) => void }).finalize = ((a: never) => {
			seen.push(a);
		}) as never;
		await runFinalize(dir, ledger, 2, session, null, {
			thinkingLevel: "off",
			toolBudget: 12,
			scaffoldHash: "abc123",
			payloadHash: "1a19e28b06ba2c37",
			payloadCount: 3,
		});
		const m = seen.at(-1)?.manifest;
		expect(m?.payloadHash).toBe("1a19e28b06ba2c37");
		expect(m?.payloadCount).toBe(3);
		// Untouched fields keep their meaning.
		expect(m?.scaffoldHash).toBe("abc123");
	});

	it("records null (not 0) when the path cannot measure a payload", async () => {
		const dir = mkdtempSync(join(tmpdir(), "d6b-payload-null-"));
		const ledger = new RouteLedger();
		ledger.record({ kind: "passenger", job: 101, fromTown: 9, toTown: 17, decision: 1, orderedAt: 1 });
		const session = fakeSession();
		const seen: Array<{ manifest?: Record<string, unknown> }> = [];
		(session as never as { finalize: (a: never) => void }).finalize = ((a: never) => {
			seen.push(a);
		}) as never;
		await runFinalize(dir, ledger, 2, session);
		// The bare-Agent path has no payload hook: "not measured" must not look
		// like "measured nothing" (MEMORY D60).
		expect(seen.at(-1)?.manifest?.payloadHash).toBeNull();
		expect(seen.at(-1)?.manifest?.payloadCount).toBeNull();
	});
});
