/**
 * Unit tests — the exit code must actually **leave the run**.
 *
 * 为什么要有这一条（AGENTS §5.1：单测纯函数不能证明"接上了"）：
 * `exitCodeForOutcome` 只是一条规则；真正要证明的是**它接在收尾的那一步上**，
 * 而且 provider 故障的**类别**真的从决策循环一路走到了收尾。
 *
 * 真机后果（2026-12-03，seed 11 的一对）：treatment 臂被配额打断（365/400 游戏日）
 * ⇒ 退出码是 0 ⇒ 实验 runner 以为这一格跑完了 ⇒ 不重试 ⇒ 25 分钟的槽位被丢掉。
 *
 * 断言的是**可观察的结果**（收尾返回的退出码），不是内部状态。
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFinalizeAndReflect } from "../../src/agent/reflect-run.js";
import { SessionStore } from "../../src/agent/session-store.js";
import { Telemetry } from "../../src/agent/telemetry.js";
import { WorldState } from "../../src/game/world-state.js";
import { RouteLedger } from "../../src/agent/route-ledger.js";
import { EXIT_RATE_LIMITED } from "../../src/agent/provider-failure.js";
import type { Config } from "../../src/config.js";
import type { SessionMeta } from "../../src/agent/session-store.js";

/** A session meta with the fields the finalize path reads. */
function meta(over: Partial<SessionMeta["outcome"]> = {}): SessionMeta {
	return {
		id: "s-rate-limited",
		mode: "agent",
		status: "running",
		startedAt: 1,
		seed: 11,
		appVersion: "test",
		llm: { providerId: "minimax-cn", model: "MiniMax-M3.1-Flash", kind: "real" },
		outcome: {
			constructionDone: false,
			simulatedDays: 365,
			horizonDays: 400,
			reachedHorizon: false,
			...over,
		},
		totals: { decisions: 7, toolCalls: 26, toolFailures: 2 },
	} as unknown as SessionMeta;
}

/**
 * Run the finalize tail with the smallest possible set of real collaborators.
 *
 * No decisions and no orders ⇒ the reflection (the only model call in here)
 * does not run ⇒ **no provider is contacted** (AGENTS §5: unit tests must not
 * start a real provider).
 */
async function finalizeWith(outcome: Partial<SessionMeta["outcome"]>): Promise<number> {
	const dir = mkdtempSync(join(tmpdir(), "exit-code-"));
	try {
		const session = new SessionStore(dir, meta(outcome));
		const telemetry = new Telemetry({ sessionId: session.id });
		return await runFinalizeAndReflect({
			cfg: { dataDir: dir, seed: 11 } as unknown as Config,
			world: new WorldState(),
			session,
			telemetry,
			executorPhase: "",
			reachedDone: false,
			scheduler: { count: () => 0 },
			pendingActions: [],
			routeLedger: new RouteLedger(),
			getRouteStats: () => [],
			arm: "treatment",
			gsErrors: 0,
			scenario: "prebuilt",
			episode: {
				simulatedDays: 365,
				horizonDays: 400,
				reachedHorizon: false,
				stopReason: "wall_cap",
			},
			// The reflection never runs (no decisions, no orders), so these
			// placeholders are never called.
			reflectLlm: { streamFn: (() => undefined) as never, model: {} as never },
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("provider 故障的退出码要真的离开这一局", () => {
	it("配额用完 ⇒ 退出码 3（批次会等配额恢复后重跑这一格）", async () => {
		const code = await finalizeWith({ providerFailed: true, providerFailureKind: "rate_limited" });
		expect(code).toBe(EXIT_RATE_LIMITED);
		expect(code).toBe(3);
	});

	it("其它 provider 故障 ⇒ 退出码 1（重试没有意义）", async () => {
		const code = await finalizeWith({ providerFailed: true, providerFailureKind: "other" });
		expect(code).toBe(1);
	});

	it("正常的收场 ⇒ 退出码 0（止损不是失败）", async () => {
		const code = await finalizeWith({});
		expect(code).toBe(0);
	});
});
