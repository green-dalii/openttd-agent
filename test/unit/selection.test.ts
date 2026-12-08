/**
 * Unit tests — the ONE selection resolver (S2 / Issue #33 的延伸).
 *
 * 职责: 锁住「四条路径（view / save / gate / runner）必须解出同一个答案」。
 * 事实来源: docs/SELECTION-STATE-CODESIGN.md §4.1；真机事故见 §2（A5）。
 * 禁止: 联网（catalog 恢复只读本地 store）。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLiveCatalog } from "../../src/agent/live-catalog.js";
import { JsonModelsStore } from "../../src/agent/models-store.js";
import {
	createSelectionResolver,
	resolveWithCatalog,
	selectionStores,
} from "../../src/agent/selection.js";
import { buildBrain } from "../../src/agent/provider.js";
import { createLlmApi } from "../../src/agent/llm-api.js";
import { loadConfig } from "../../src/config.js";
import type { LlmConfig } from "../../src/config.js";
import { priceTablePath } from "../../src/agent/price-table.js";

function tmp(): string {
	return mkdtempSync(path.join(tmpdir(), "selection-"));
}

const PROVIDER = "minimax-cn";

/** A live-only model: the provider reported it, it is not in the bundled snapshot. */
const LIVE_ONLY = {
	id: "MiniMax-M3.1-Flash",
	name: "MiniMax-M3.1-Flash",
	api: "anthropic-messages",
	provider: PROVIDER,
	baseUrl: "https://api.minimaxi.com/anthropic",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 204_800,
	maxTokens: 131_072,
};

/** Persist the live overlay the Providers page would have written. */
async function writeOverlay(dir: string): Promise<void> {
	const store = new JsonModelsStore(path.join(dir, "models-cache.json"));
	await store.write(PROVIDER, { models: [LIVE_ONLY], checkedAt: Date.now() } as never);
}

function catalogCfg(model: string): LlmConfig {
	return {
		providerId: PROVIDER,
		baseUrl: "",
		apiKey: "",
		model,
		api: "anthropic-messages",
		source: "catalog",
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

describe("resolveWithCatalog", () => {
	it("resolves a live-only model from the persisted overlay (no network)", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("MiniMax-M3.1-Flash"));
			expect(r.valid).toBe(true);
			expect(r.problems).toEqual([]);
			expect(r.facts.model).toBe("MiniMax-M3.1-Flash");
			// The model's OWN api/limits, not the config's defaults.
			expect(r.facts.api).toBe("anthropic-messages");
			expect(r.facts.contextWindow).toBe(204_800);
			expect(r.facts.maxTokens).toBe(131_072);
			// A live-only model has no price table: cost is unknown, not free.
			expect(r.facts.costKnown).toBe(false);
			expect(r.facts.modelKnown).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports an unknown model with an actionable hint", async () => {
		const dir = tmp();
		try {
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("No-Such-Model"));
			expect(r.valid).toBe(false);
			expect(r.facts.modelKnown).toBe(false);
			expect(r.problems[0]?.code).toBe("unknown_model");
			expect(r.problems[0]?.hint).toMatch(/refresh/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports an unknown provider", async () => {
		const dir = tmp();
		try {
			const resolver = createSelectionResolver(selectionStores(dir));
			// the provider IS known here; use a bogus id for the other branch
			const bogus = await resolver.resolve({ ...catalogCfg("x"), providerId: "not-a-provider" });
			expect(bogus.valid).toBe(false);
			expect(bogus.problems[0]?.code).toBe("unknown_provider");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("takes a custom endpoint at its word: no catalog to check", async () => {
		const dir = tmp();
		try {
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve({
				providerId: "local",
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "k",
				model: "qwen3",
				api: "openai-completions",
				source: "custom",
				contextWindow: 32_000,
				maxTokens: 8_000,
			});
			expect(r.valid).toBe(true);
			expect(r.facts.modelKnown).toBe(true);
			expect(r.facts.costKnown).toBe(false);
			expect(r.facts.api).toBe("openai-completions");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a custom endpoint without a base URL", async () => {
		const dir = tmp();
		try {
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve({
				providerId: "local",
				baseUrl: "",
				apiKey: "k",
				model: "qwen3",
				api: "openai-completions",
				source: "custom",
				contextWindow: 32_000,
				maxTokens: 8_000,
			});
			expect(r.valid).toBe(false);
			expect(r.problems[0]?.code).toBe("invalid_base_url");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the four paths must resolve identically (S2)", () => {
	it("gate, runner and view agree on a live-only model", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			const stores = selectionStores(dir);

			// ③ gate + ④ runner: the brain the gate probes is the brain that runs.
			const built = await buildBrain(catalogCfg("MiniMax-M3.1-Flash"), stores);
			expect(built.model.id).toBe("MiniMax-M3.1-Flash");
			expect(String(built.model.api)).toBe("anthropic-messages");
			// The brain knows the price is unknown (live-only model).
			expect(built.costKnown).toBe(false);

			// ① view: the same facts the runner will use.
			const cfg = loadConfig({ OPENTTD_DATA_DIR: dir });
			const api = createLlmApi({ dataDir: dir, cfg, envLlm: cfg.llm });
			await api.llm.save({
				source: "catalog",
				providerId: PROVIDER,
				model: "MiniMax-M3.1-Flash",
			});
			const view = (await api.llm.get()) as {
				selection: { model: string; api: string; contextWindow: number; maxTokens: number };
			};
			expect(view.selection.model).toBe("MiniMax-M3.1-Flash");
			expect(view.selection.api).toBe("anthropic-messages");
			expect(view.selection.contextWindow).toBe(204_800);
			expect(view.selection.maxTokens).toBe(131_072);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("the gate does NOT reject a model the runner can run (A5)", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			// The gate's brain build must find the overlay model. Before S2 the gate
			// built the brain WITHOUT the models store, so it answered "unknown
			// model" for a model the runner happily used.
			const built = await buildBrain(
				catalogCfg("MiniMax-M3.1-Flash"),
				selectionStores(dir),
			);
			expect(built.model.id).toBe("MiniMax-M3.1-Flash");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("createLiveCatalog + resolver agree on the same overlay", () => {
	it("the overlay is visible to both", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			const store = new JsonModelsStore(path.join(dir, "models-cache.json"));
			const catalog = createLiveCatalog({ modelsStore: store });
			await catalog.refresh(PROVIDER, { allowNetwork: false });
			expect(catalog.models(PROVIDER).map((m) => m.id)).toContain("MiniMax-M3.1-Flash");

			const r = await resolveWithCatalog(catalog, catalogCfg("MiniMax-M3.1-Flash"));
			expect(r.valid).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("价目表让「花费」这条轴可测（P3-4）", () => {
	it("本地价目表里的价格 ⇒ costKnown=true，且模型的 cost 被换成那个价", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			writeFileSync(
				priceTablePath(dir),
				JSON.stringify({ [PROVIDER]: { "MiniMax-M3.1-Flash": { input: 1.5, output: 3 } } }),
			);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("MiniMax-M3.1-Flash"));
			expect(r.valid).toBe(true);
			// 有了价目表 ⇒ 花费**可测**（而「可测」是花费上限能执行的前提）。
			expect(r.facts.costKnown).toBe(true);
			// 模型的 cost 被换成操作者说的那个价（pi-ai 的 calculateCost 读它）。
			const cost = r.catalog?.model?.cost as { input?: number; output?: number };
			expect(cost.input).toBe(1.5);
			expect(cost.output).toBe(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("没有价目表 ⇒ 一切不变（costKnown=false、cost 仍是 0）", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("MiniMax-M3.1-Flash"));
			expect(r.facts.costKnown).toBe(false);
			const cost = r.catalog?.model?.cost as { input?: number; output?: number };
			expect(cost.input).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("价目表只覆盖它写了的模型（别的模型仍用它自己的价目表）", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			writeFileSync(
				priceTablePath(dir),
				JSON.stringify({ [PROVIDER]: { "MiniMax-M3.1-Flash": { input: 1.5, output: 3 } } }),
			);
			const resolver = createSelectionResolver(selectionStores(dir));
			// MiniMax-M2.7 在 pi-ai 的快照里**有**价（input 0.3 / output 1.2）
			// ⇒ 价目表没有写它 ⇒ 它仍然是「有价目表」，且**用的是目录自己的价**。
			const other = await resolver.resolve(catalogCfg("MiniMax-M2.7"));
			expect(other.facts.costKnown).toBe(true);
			const cost = other.catalog?.model?.cost as { input?: number; output?: number };
			expect(cost.input).toBe(0.3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("半张价目表比没有价目表更危险（P3-4）", () => {
	it("只写了 input 的价目表**不生效**（否则 output 被当成免费，花费被悄悄少算）", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			writeFileSync(
				priceTablePath(dir),
				JSON.stringify({ [PROVIDER]: { "MiniMax-M3.1-Flash": { input: 1.5 } } }),
			);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("MiniMax-M3.1-Flash"));
			// 半张表**不当作价目表**：模型保留目录自己的价（= 0 = 没测到）。
			expect(r.facts.costKnown).toBe(false);
			const cost = r.catalog?.model?.cost as { input?: number; output?: number };
			expect(cost.input).toBe(0);
			expect(cost.output).toBe(0);
			// 而且要**说清楚为什么**：不是「没有价目表」，是「价目表不完整」。
			expect(r.facts.costUnknownReason).toBe("incomplete_price_table");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("完整的价目表（input + output）⇒ 生效，且没有「未知原因」", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			writeFileSync(
				priceTablePath(dir),
				JSON.stringify({ [PROVIDER]: { "MiniMax-M3.1-Flash": { input: 1.5, output: 3 } } }),
			);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("MiniMax-M3.1-Flash"));
			expect(r.facts.costKnown).toBe(true);
			expect(r.facts.costUnknownReason).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("没有价目表 ⇒ 原因是「没有价目表」（不是「不完整」）", async () => {
		const dir = tmp();
		try {
			await writeOverlay(dir);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve(catalogCfg("MiniMax-M3.1-Flash"));
			expect(r.facts.costKnown).toBe(false);
			expect(r.facts.costUnknownReason).toBe("no_price_table");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("自定义端点也走同一张价目表（P3-4）", () => {
	it("自定义模型也能被价目表定价（两条路径用同一个价格来源）", async () => {
		const dir = tmp();
		try {
			writeFileSync(
				priceTablePath(dir),
				JSON.stringify({ local: { qwen3: { input: 0.2, output: 0.6 } } }),
			);
			const resolver = createSelectionResolver(selectionStores(dir));
			const r = await resolver.resolve({
				providerId: "local",
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "k",
				model: "qwen3",
				api: "openai-completions",
				source: "custom",
				contextWindow: 32_000,
				maxTokens: 8_000,
			});
			expect(r.valid).toBe(true);
			expect(r.facts.costKnown).toBe(true);
			expect(r.facts.costUnknownReason).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("真正跑的 custom brain 拿到同一个价格（花费上限才真的能执行）", async () => {
		const dir = tmp();
		try {
			writeFileSync(
				priceTablePath(dir),
				JSON.stringify({ local: { qwen3: { input: 0.2, output: 0.6 } } }),
			);
			const built = await buildBrain(
				{
					providerId: "local",
					baseUrl: "http://127.0.0.1:11434/v1",
					apiKey: "k",
					model: "qwen3",
					api: "openai-completions",
					source: "custom",
					contextWindow: 32_000,
					maxTokens: 8_000,
				},
				selectionStores(dir),
			);
			expect(built.costKnown).toBe(true);
			const cost = built.model.cost as { input?: number; output?: number };
			expect(cost.input).toBe(0.2);
			expect(cost.output).toBe(0.6);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
