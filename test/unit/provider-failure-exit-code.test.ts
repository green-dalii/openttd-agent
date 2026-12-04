/**
 * Unit tests — a run cut short by the provider must say **how to treat it**.
 *
 * 背景（2026-12-03 真机，seed 11 的一对）：treatment 臂在第 365/400 个游戏日
 * 被 provider 的配额连续 6 次 429 打断 ⇒ 这一局**没有到视界**、读数不可比。
 * 但那一局的**退出码是 0** ⇒ 实验 runner 以为「这一格跑完了」⇒
 *   ① **没有重试**（runner 自己的规则是「被限流的格子是缺样本，要等配额恢复后重跑」，
 *      但那条规则只接在 **preflight** 上——也就是「根本没开跑」的情形；
 *      跑到一半被同一份配额打断的局**不在**那条路上）；
 *   ② 25 分钟、365 个游戏日的槽位被**当成完成**丢掉了；
 *   ③ 那一对因此作废 ⇒ 到今天为止**一对可用配对都没有**。
 *
 * 契约（三条，各自对应上面三个后果）：
 *   ① **限流**（配额用完）⇒ 退出码 = `EXIT_RATE_LIMITED`（3）⇒ runner 等配额恢复后**重跑这一格**；
 *   ② **其它 provider 故障**（401 鉴权、400 请求形状、网络断）⇒ 退出码 = 1 ⇒
 *      重试没有意义（等再久也是同一个错）⇒ 这一格是**坏样本**，不是缺样本；
 *   ③ **其它收场**（到视界、动作预算用完、墙钟、暂停）⇒ 退出码 = 0（**止损不是失败**，
 *      这条既有规则不动）。
 *
 * 注意：退出码只回答「**批次该怎么处理这一格**」；这一局的**结果**在 outcome 里
 * （`providerFailed` ⇒ 账本具名排除），两者是各管各的。
 */

import { describe, expect, it } from "vitest";
import {
	EXIT_RATE_LIMITED,
	exitCodeForOutcome,
	EXIT_PROVIDER_FAILED,
} from "../../src/agent/provider-failure.js";

describe("provider 故障结束的局，退出码要说出「批次该怎么办」", () => {
	it("配额用完（限流）⇒ 退出码 3：这是缺样本，要等配额恢复后重跑", () => {
		expect(
			exitCodeForOutcome({ providerFailed: true, providerFailureKind: "rate_limited" }),
		).toBe(EXIT_RATE_LIMITED);
		expect(EXIT_RATE_LIMITED).toBe(3);
	});

	it("其它 provider 故障 ⇒ 退出码 1：重试没有意义，这是坏样本", () => {
		expect(exitCodeForOutcome({ providerFailed: true, providerFailureKind: "other" })).toBe(
			EXIT_PROVIDER_FAILED,
		);
		expect(EXIT_PROVIDER_FAILED).toBe(1);
	});

	it("provider 故障但**没说出**是哪一类 ⇒ 仍然按「坏样本」处理（不能替它猜）", () => {
		// 旧记录没有这个字段（providerFailureKind 是后加的）⇒ 不能当成限流，
		// 也不能当成没失败：重试一个 401 只是白等 15 分钟。
		expect(exitCodeForOutcome({ providerFailed: true })).toBe(EXIT_PROVIDER_FAILED);
	});

	it("不是 provider 故障 ⇒ 退出码 0（止损不是失败：视界、预算、墙钟、暂停都不算失败）", () => {
		expect(exitCodeForOutcome(undefined)).toBe(0);
		expect(exitCodeForOutcome({})).toBe(0);
		expect(exitCodeForOutcome({ providerFailed: false })).toBe(0);
		expect(exitCodeForOutcome({ providerFailed: null })).toBe(0);
		expect(exitCodeForOutcome({ providerFailureKind: "rate_limited" })).toBe(0);
	});
});
