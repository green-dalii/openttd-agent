/**
 * The provider's failures, told apart by what the provider itself said.
 *
 * 事实：限流（429 / `rate_limit_error`）与其它失败（401 / 400 / 网络断）**长得不一样**，
 * 而且**应对不一样**：限流会自己恢复 ⇒ 等一等是对的；鉴权错误等再久也一样 ⇒ 立刻报。
 *
 * 真机后果（2026-12-02）：Token Plan 配额耗尽时 preflight 判失败 ⇒ 那一局根本没
 * 开跑 ⇒ 批次丢掉一个 20 分钟的槽位，而提示写的是「检查 key」—— key 是好的。
 */
import { describe, expect, it } from "vitest";
import { failureBackoffMs, isRateLimited, EXIT_RATE_LIMITED } from "../../src/agent/provider-failure.js";

describe("provider 的失败按原话分类", () => {
	it("认得限流：HTTP 状态码在开头、错误类型 rate_limit_error、英文短语", () => {
		// 真机原文（MiniMax）：pi-ai 把状态码放在错误体前面。
		expect(
			isRateLimited(
				'429 {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"},"request_id":"075f1af7fdae969760372376d112cc2b"}',
			),
		).toBe(true);
		expect(isRateLimited('{"type":"error","error":{"type":"rate_limit_error"}}')).toBe(true);
		expect(isRateLimited("429 Too Many Requests")).toBe(true);
		expect(isRateLimited("rate limit exceeded")).toBe(true);
	});

	it("不认其它失败：鉴权、请求形状、网络断", () => {
		expect(isRateLimited("401 invalid api key")).toBe(false);
		expect(isRateLimited("400 invalid params, tool result's tool id not found")).toBe(false);
		expect(isRateLimited("fetch failed: ECONNRESET")).toBe(false);
		expect(isRateLimited("")).toBe(false);
	});

	it("请求 id 里恰好有 429 不算限流，OpenTTD 的哨兵 4294967295 也不算", () => {
		expect(isRateLimited('{"request_id":"075f1af7fdae429760372376d112cc2b"}')).toBe(false);
		expect(isRateLimited("4294967295")).toBe(false);
	});

	it("退避表与局里用的同一套：15s 指数退避、上限 300s", () => {
		expect(failureBackoffMs(15_000, 1)).toBe(15_000);
		expect(failureBackoffMs(15_000, 2)).toBe(30_000);
		expect(failureBackoffMs(15_000, 3)).toBe(60_000);
		expect(failureBackoffMs(15_000, 6)).toBe(300_000);
		expect(failureBackoffMs(15_000, 9)).toBe(300_000);
	});

	it("限流有专门的退出码（批量实验要能把它和「坏样本」分开）", () => {
		expect(EXIT_RATE_LIMITED).toBe(3);
	});
});
