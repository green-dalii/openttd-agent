/**
 * **Price table** — the operator states what a model costs (P3-4).
 *
 * 职责（只有这一件）：读一个**本地价格文件**，让「花费」这条轴从「永远没测到」
 * 变成「操作者说的那个价」。
 *
 * 为什么需要它（P3-4，2026-12-06）：`minimax-cn` 的模型在 pi-ai 的目录里**价格是 0**
 * ⇒ `costKnown=false` ⇒ 花费永远「没测到」⇒ **花费上限无法执行**（服务端具名拒绝，
 * `unpriced_with_cost_cap` / D77）。⇒ 除非**有人告诉服务端这个模型多少钱**，
 * 否则那条轴永远是空的，而「设上限真的会停」这件事永远无法被验证。
 *
 * 为什么是**服务端可读的本地文件**（而不是别的形态）：
 *   - **价格是外部事实**（provider 的报价），本仓库**推导不出来** ⇒ **不许猜**：
 *     猜出来的花费比「没测到」更坏（D60 的视觉版：读者会把 0.42 美元当成真账）。
 *   - 文件**跟着 data dir 走**（与 `llm.json` 同级、0600）⇒ 跟凭据一样的生命周期
 *     （隔离目录 / 权限 / 可删除），⇒ 复制实验目录时它跟着走或明确地不跟。
 *   - **没有文件 ⇒ 行为一个字都不变**（还是「没测到」，还是具名拒绝花费上限）。
 *
 * 四条硬规则（每条都对应一次真机教训）：
 *   ① **缺文件 = 没有价目表**（不是「价格为 0」，也不是「免费」）；
 *   ② **价格为 0 不算价目表**（与 `hasPriceTable` 同一条规则：至少一项 > 0）；
 *   ③ **价目表是 per-model 的**（同一 provider 的不同模型可以不同价）；
 *   ④ **文件坏了 = 没有价目表**（不抛错、不静默当成免费）。
 *
 * 第五条硬规则（2026-12-08，评审自己的实现时发现的坑）：
 *   ⑤ **半张表比没有表更危险** ⇒ 一张表必须**同时给出 input 和 output 的价**
 *      （见 `priceCoversChargedKinds`）：只写 input 会让 output token（推理模型
 *      的**大头**）被当成 0 ⇒ 花费看起来「已测到」，其实悄悄少算了另一半账。
 *
 * 禁止: 任何网络请求、任何「从别处推断价格」的逻辑、任何把未知写成 0 的路径。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** The price file name, next to `llm.json` in the data dir. */
export const PRICE_TABLE_FILE = "prices.json";

/** One model's prices, in **USD per 1M tokens** (the same unit as pi-ai's `model.cost`). */
export interface ModelPrice {
	/** USD per 1M input tokens. */
	input?: number;
	/** USD per 1M output tokens. */
	output?: number;
	/** USD per 1M cache-read tokens. */
	cacheRead?: number;
	/** USD per 1M cache-write tokens. */
	cacheWrite?: number;
}

/** provider id → model id → prices. */
export type PriceTable = Record<string, Record<string, ModelPrice>>;

/** Default price path: per data dir, next to `llm.json`. */
export function priceTablePath(dataDir: string): string {
	return path.join(dataDir, PRICE_TABLE_FILE);
}

/**
 * Read the price table; returns null when there is none (missing, unreadable,
 * malformed).
 *
 * Why null and not `{}`: an empty table and no table are the same fact
 * ("this model has no price"), and `null` says "we could not find one" so the
 * caller can tell the operator's file from a rule ① case.
 */
export function loadPriceTable(dataDir: string): PriceTable | null {
	try {
		const p = priceTablePath(dataDir);
		if (!existsSync(p)) return null;
		const raw = JSON.parse(readFileSync(p, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const out: PriceTable = {};
		for (const [providerId, models] of Object.entries(raw as Record<string, unknown>)) {
			if (!models || typeof models !== "object" || Array.isArray(models)) continue;
			const perModel: Record<string, ModelPrice> = {};
			for (const [modelId, price] of Object.entries(models as Record<string, unknown>)) {
				if (!price || typeof price !== "object" || Array.isArray(price)) continue;
				const entry: ModelPrice = {};
				for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
					const v = (price as Record<string, unknown>)[key];
					// Rule ④: a number that is not a **positive finite** number is
					// not a price ⇒ it is dropped (not turned into 0, which would
					// read as "free").
					if (typeof v === "number" && Number.isFinite(v) && v > 0) entry[key] = v;
				}
				perModel[modelId] = entry;
			}
			out[providerId] = perModel;
		}
		return out;
	} catch {
		// Rule ④: a broken file is "no price table", never a crash and never
		// a silent "free".
		return null;
	}
}

/** One model's prices (null when the table has none for it). */
export function priceTableFor(
	table: PriceTable | null,
	providerId: string,
	modelId: string,
): ModelPrice | null {
	if (!table) return null;
	const models = table[providerId];
	if (!models) return null;
	// The model id's **case** must not decide whether a price exists: providers
	// spell their ids inconsistently, and a price that is "there" but not
	// found is the same as no price at all.
	for (const [id, price] of Object.entries(models)) {
		if (id.toLowerCase() === modelId.toLowerCase()) return price;
	}
	return null;
}

/**
 * Does this price cover the two kinds **every** provider charges?
 *
 * Why both `input` and `output` and not "any": a table that prices only the
 * input would leave the output tokens — for a reasoning model the **bigger**
 * half of the bill — at 0. The spend would then look measured while quietly
 * missing half of it, which is the same lie as "the price is 0" (D60's visual
 * version: a wrong price is worse than no price). A price of 0 means
 * "unknown", not "free" (rule ②), so a missing kind is a **hole**, not a zero.
 *
 * `cacheRead` / `cacheWrite` are deliberately **not** required: some providers
 * do not bill them at all, and the operator may declare them when they do.
 */
export function priceCoversChargedKinds(price: ModelPrice | null | undefined): boolean {
	if (!price) return false;
	return (price.input ?? 0) > 0 && (price.output ?? 0) > 0;
}

/**
 * Does this model have a **usable** price table?
 *
 * Rule ②: a price of 0 is not a price (it is "unknown"), so a table whose
 * every number is 0 means the same thing as no table at all.
 *
 * Rule ⑤: a table that prices only one of the two charged kinds is **not**
 * usable either — see `priceCoversChargedKinds`.
 */
export function hasPricedModel(dataDir: string, providerId: string, modelId: string): boolean {
	const price = priceTableFor(loadPriceTable(dataDir), providerId, modelId);
	return priceCoversChargedKinds(price);
}
