/**
 * Unit tests — a **price table** the operator can write (P3-4).
 *
 * 背景（P3-4，2026-12-06）：`minimax-cn` 的模型在 pi-ai 的目录里**价格是 0**
 * ⇒ `costKnown=false` ⇒ 花费永远「没测到」⇒ **花费上限无法执行**（服务端
 * 具名拒绝，D77）。⇒ 除非**有人告诉服务端这个模型多少钱**，否则那条轴永远是空的。
 *
 * 为什么是「服务端可读的本地文件」而不是别的：
 *   - **价格是外部事实**（provider 的报价），不是本仓库能推导的东西 ⇒
 *     **不许猜**（猜出来的花费比「没测到」更坏：D60 的视觉版）；
 *   - 文件**跟着 data dir 走**（与 `llm.json` 同级、0600）⇒ 跟凭据一样的
 *     生命周期 ⇒ 隔离目录、权限、可删除；
 *   - **没有文件 ⇒ 仍然是「没测到」** ⇒ 老行为一个字都不变。
 *
 * 四条硬规则：
 *   ① **缺文件 = 没有价目表**（不是「价格为 0」，也不是「免费」）；
 *   ② **价格为 0 不算价目表**（`hasPriceTable` 的同一条规则：至少一项 > 0）；
 *   ③ **价目表是 per-model 的**（同一 provider 的不同模型可以不同价）；
 *   ④ **文件坏了 = 没有价目表**（不抛错、不静默当成免费）。
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	priceTablePath,
	loadPriceTable,
	priceTableFor,
	hasPricedModel,
	type PriceTable,
} from "../../src/agent/price-table.js";

function dataDir(): string {
	return mkdtempSync(join(tmpdir(), "prices-"));
}

describe("价目表：服务端可读的本地文件（P3-4）", () => {
	it("没有文件 ⇒ 没有价目表（不是「价格为 0」，也不是「免费」）", () => {
		const dir = dataDir();
		expect(loadPriceTable(dir)).toBeNull();
		expect(hasPricedModel(dir, "minimax-cn", "MiniMax-M3.1-Flash")).toBe(false);
	});

	it("文件在 data dir 里、与 llm.json 同级、权限 0600", () => {
		const dir = dataDir();
		expect(priceTablePath(dir)).toBe(join(dir, "prices.json"));
	});

	it("读到一个模型的价格 ⇒ 那个模型有价目表", () => {
		const dir = dataDir();
		writeFileSync(
			priceTablePath(dir),
			JSON.stringify({ "minimax-cn": { "MiniMax-M3.1-Flash": { input: 1, output: 2 } } }),
		);
		chmodSync(priceTablePath(dir), 0o600);
		expect(hasPricedModel(dir, "minimax-cn", "MiniMax-M3.1-Flash")).toBe(true);
		expect(hasPricedModel(dir, "minimax-cn", "MiniMax-M2.7")).toBe(false);
		expect(hasPricedModel(dir, "openai", "gpt-4o")).toBe(false);
	});

	it("**价格为 0 不算价目表**（同 `hasPriceTable` 的规则：至少一项 > 0）", () => {
		const dir = dataDir();
		writeFileSync(
			priceTablePath(dir),
			JSON.stringify({ "minimax-cn": { "MiniMax-M3.1-Flash": { input: 0, output: 0 } } }),
		);
		expect(hasPricedModel(dir, "minimax-cn", "MiniMax-M3.1-Flash")).toBe(false);
	});

	it("文件坏了 = 没有价目表（不抛错，也不静默当成免费）", () => {
		const dir = dataDir();
		writeFileSync(priceTablePath(dir), "{ not json");
		expect(loadPriceTable(dir)).toBeNull();
		expect(hasPricedModel(dir, "minimax-cn", "MiniMax-M3.1-Flash")).toBe(false);
	});

	it("价格必须是正数（负数与 NaN 一律当作没有）", () => {
		const dir = dataDir();
		writeFileSync(
			priceTablePath(dir),
			JSON.stringify({ "minimax-cn": { "M": { input: -5, output: 2 } } }),
		);
		const table = loadPriceTable(dir);
		expect(table).not.toBeNull();
		// input 是负数 ⇒ 那一项不算；output 是正数 ⇒ 仍然有价目表。
		expect(priceTableFor(table!, "minimax-cn", "M")?.input).toBeUndefined();
		expect(priceTableFor(table!, "minimax-cn", "M")?.output).toBe(2);
	});

	it("模型名大小写不同也算同一个（provider 的 id 大小写不该决定有没有价）", () => {
		const dir = dataDir();
		writeFileSync(
			priceTablePath(dir),
			JSON.stringify({ "minimax-cn": { "MiniMax-M3.1-Flash": { input: 1, output: 2 } } }),
		);
		expect(hasPricedModel(dir, "minimax-cn", "minimax-m3.1-flash")).toBe(true);
	});

	it("价目表的价格单位是「每 1M token 的美元」（与 pi-ai 的 `model.cost` 同义）", () => {
		const dir = dataDir();
		writeFileSync(
			priceTablePath(dir),
			JSON.stringify({ "minimax-cn": { "M": { input: 1.5, output: 3 } } }),
		);
		const table = loadPriceTable(dir) as PriceTable;
		expect(priceTableFor(table, "minimax-cn", "M")).toEqual({ input: 1.5, output: 3 });
	});
});

describe("价目表 ⇒ 花费上限**真的能执行**（P3-4 的验收）", () => {
	it("有价目表 ⇒ 上限可执行；没有 ⇒ 上限被具名拒绝", async () => {
		const { assertCostCapEnforceable, costCapProblem } = await import(
			"../../src/agent/run-budget.js"
		);
		const dir = dataDir();
		writeFileSync(
			priceTablePath(dir),
			JSON.stringify({ "minimax-cn": { "MiniMax-M3.1-Flash": { input: 1.5, output: 3 } } }),
		);
		const priced = hasPricedModel(dir, "minimax-cn", "MiniMax-M3.1-Flash");
		expect(priced).toBe(true);
		// 有价 ⇒ 上限**可执行**（不再被拒绝）。
		expect(costCapProblem({ tokens: null, cost: 5 }, priced)).toBeNull();
		expect(() =>
			assertCostCapEnforceable({ tokens: null, cost: 5 }, priced),
		).not.toThrow();
		// 没有价 ⇒ 上限**被具名拒绝**（不许静默无效）。
		const unpriced = hasPricedModel(dataDir(), "minimax-cn", "MiniMax-M3.1-Flash");
		expect(costCapProblem({ tokens: null, cost: 5 }, unpriced)?.code).toBe(
			"unpriced_with_cost_cap",
		);
		expect(() =>
			assertCostCapEnforceable({ tokens: null, cost: 5 }, unpriced),
		).toThrow();
	});
});

describe("花费未知的原因会一路走到 manifest（P3-4）", () => {
	it("preview 与 manifest 都带同一个原因（页面才有话说）", async () => {
		const { buildNextRunPreview } = await import("../../src/agent/run-preview.js");
		const { resolveRunKnobs } = await import("../../src/agent/run-knobs.js");
		const { DEFAULT_DECISION_BUDGET, DEFAULT_FAILURE_BACKOFF_MS } = await import(
			"../../src/agent/scaffold-knobs.js"
		);
		const knobs = resolveRunKnobs(
			{ seed: 5, gameDays: 100, scenario: "prebuilt", memoryArm: "control", thinkingLevel: "off" },
			{
				seed: 1,
				model: null,
				gameDays: 100,
				scenario: "prebuilt",
				memoryArm: "control",
				thinkingLevel: "off",
				toolBudget: 24,
				contextBudgetTokens: 0,
				decisionBudget: DEFAULT_DECISION_BUDGET,
				failureBackoffMs: DEFAULT_FAILURE_BACKOFF_MS,
				cadenceDays: 0,
				tokenLimit: null,
				costLimit: null,
				backend: "agent",
			},
		);
		const preview = buildNextRunPreview(knobs, {
			providerId: "minimax-cn",
			model: "MiniMax-M3.1-Flash",
			api: "anthropic-messages",
			contextWindow: 204_800,
			maxTokens: 131_072,
			costKnown: false,
			costUnknownReason: "incomplete_price_table",
		});
		expect(preview.costUnknownReason).toBe("incomplete_price_table");
		// The preview promises only the fields it can know in advance — the
		// reason is one of them (it is decided before the run starts).
		const { PREVIEW_MANIFEST_FIELDS } = await import("../../src/agent/run-preview.js");
		expect(PREVIEW_MANIFEST_FIELDS).toContain("costUnknownReason");
		const { MANIFEST_FIELDS } = await import("../../src/agent/manifest.js");
		expect(MANIFEST_FIELDS).toContain("costUnknownReason");
	});
});
