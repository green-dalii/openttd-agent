/**
 * The preflight must tell a **rate limit** apart from a **broken setup**.
 *
 * 真机后果（2026-12-02）：Token Plan 配额耗尽时 preflight 判失败 ⇒ 那一局根本没
 * 开跑 ⇒ 批量实验丢掉一个 20 分钟的槽位；而提示写的是「检查 key」—— key 是好的，
 * 只是配额用完了。⇒ 预检要说清**是谁**在拒绝，并把限流单独标出来（退出码 3），
 * 让批量实验等配额回来再跑，而不是把这一格记成坏样本。
 */
import { describe, expect, it } from "vitest";
import { runPreflight, formatPreflight } from "../../src/agent/preflight.js";
import { EXIT_RATE_LIMITED } from "../../src/agent/provider-failure.js";
import type { Config } from "../../src/config.js";

const RATE_LIMIT_BODY =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"},"request_id":"075f1af7fdae969760372376d112cc2b"}';

function cfg(): Config {
	return {
		// node itself: definitely executable (the binary check must not be the blocker).
		openttdBinary: process.execPath,
		dataDir: "/tmp/openttd-agent-preflight-rate-limit",
		adminPort: 3977,
		gamePort: 3979,
		llm: {
			source: "catalog",
			providerId: "minimax-cn",
			model: "MiniMax-M3.1-Flash",
			apiKey: "sk-not-a-real-key",
		},
	} as unknown as Config;
}

async function preflightWith(probe: () => Promise<{ ok: boolean; detail: string }>) {
	return runPreflight(cfg(), {
		mode: "agent",
		skipUnsafe: true,
		probeLlm: probe,
	});
}

describe("预检：限流 ≠ 坏配置", () => {
	it("provider 说它在限流 ⇒ 结果标成 rateLimited，提示讲配额而不是讲 key", async () => {
		const r = await preflightWith(async () => ({ ok: false, detail: RATE_LIMIT_BODY }));
		expect(r.ok).toBe(false);
		expect(r.blocked).toBe(true);
		expect(r.rateLimited).toBe(true);
		const text = formatPreflight(r);
		expect(text).toContain("rate limiting");
		expect(text).not.toContain("that the key is valid");
		// provider 的原话必须留着（错误码和原话都是数据）。
		expect(text).toContain("Token Plan");
	});

	it("其它失败（鉴权）⇒ 不是 rateLimited", async () => {
		const r = await preflightWith(async () => ({ ok: false, detail: "401 invalid api key" }));
		expect(r.ok).toBe(false);
		expect(r.rateLimited).toBe(false);
		expect(formatPreflight(r)).toContain("the key is valid");
	});

	it("退出码 3 = 限流（批量实验据此等配额，而不是记成坏样本）", async () => {
		expect(EXIT_RATE_LIMITED).toBe(3);
	});
});
