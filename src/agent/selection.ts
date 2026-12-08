/**
 * Selection resolution — the ONE answer to "what will this run actually use?".
 *
 * 职责: 把「用户选了什么」(intent) 与「运行时真正会用什么」(facts) 分开，
 *   并给出一条**推导路径**供四条调用方共用：
 *     ① view   (GET  /api/llm)   —— 页面显示的
 *     ② save   (POST /api/llm)   —— 保存时的校验
 *     ③ gate   (preflight)       —— 启动门禁
 *     ④ runner (buildBrain)      —— 真正跑的
 * 为什么必须共用: 四条路径各解一次就会**各说各话**。2026-10-24 的真 bug：门禁说
 *   "unknown model"（它没读持久化的模型覆盖层），而运行其实能跑同一个模型。
 * 事实来源: docs/SELECTION-STATE-CODESIGN.md §4.1（唯一权威）。
 * 禁止: 在此发网络请求（除调用方显式要求刷新）；把"请求值"当成"生效值"；
 *   在此判断凭据（凭据状态由 statusFor/probe 负责，见 problems.ts 的说明）。
 */

import path from "node:path";
import type { CredentialStore, Model, Models, ModelsStore } from "@earendil-works/pi-ai";
import type { LlmConfig } from "../config.js";
import { CUSTOM_LLM_APIS } from "../config.js";
import { FileCredentialStore } from "./file-credential-store.js";
import { createLiveCatalog, type LiveCatalog } from "./live-catalog.js";
import { JsonModelsStore, modelsCachePath } from "./models-store.js";
import { isCatalogProvider } from "./provider-catalog.js";
import { loadPriceTable, priceCoversChargedKinds, priceTableFor, type ModelPrice, type PriceTable } from "./price-table.js";
import { resolveLlmSource } from "./llm-settings.js";
import type { Problem } from "./problems.js";

/**
 * Why a spend is not measurable — a **closed set** of ids (P3-4).
 *
 * The page localizes these; it never sees the reason as prose, and a raw id
 * must never reach the screen.
 */
export type CostUnknownReason = "no_price_table" | "incomplete_price_table";

/** What the user asked for (before resolution). */
export interface SelectionIntent {
	source: "catalog" | "custom";
	providerId: string;
	model: string;
	/** Custom endpoints only: the streaming API the user picked. */
	api?: string;
	/** Custom endpoints only. */
	baseUrl?: string;
}

/** What the run will really use (after resolution). */
export interface SelectionFacts {
	providerId: string;
	model: string;
	api: string;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
	/**
	 * Whether this model's cost is measurable (it has a non-zero price table).
	 *
	 * Named `costKnown` — the same name the metric row and the brain already use
	 * (D77: one fact, one name). A live-only model has no price table at all, so
	 * its cost is *unknown*, not zero.
	 */
	costKnown: boolean;
	/**
	 * **Why** the spend is not measurable (P3-4).
	 *
	 * A closed set of ids, because the page must not guess (D77): the server
	 * owns the reason, the page localizes it by id.
	 *
	 * - `no_price_table` — there is no price for this model (no file, no entry,
	 *   or a file that is broken / all zeros).
	 * - `incomplete_price_table` — there **is** a price, but it does not cover
	 *   both kinds every provider charges (`input` and `output`). A half table
	 *   is **not applied** (see `applyPriceTable`): applying it would price the
	 *   output tokens at 0 and quietly halve the bill.
	 */
	costUnknownReason?: CostUnknownReason;
	/** Whether the provider id is a known built-in provider. */
	providerKnown: boolean;
	/**
	 * Whether the model id is known to the provider (snapshot **or** persisted
	 * live overlay). For a custom endpoint we take the user's word: there is no
	 * catalog to check against.
	 */
	modelKnown: boolean;
}

export interface ResolvedSelection {
	intent: SelectionIntent;
	facts: SelectionFacts;
	/**
	 * The selection is **coherent**: it names a provider/model that exists.
	 *
	 * Named `valid`, not `usable`: whether a run can actually *start* also needs
	 * a credential and a reachable endpoint, which this layer does not judge
	 * (one name, one fact — D77).
	 */
	valid: boolean;
	problems: Problem[];
	/**
	 * Catalog path only: the model object that will be streamed and the
	 * registry that owns it. The runner streams through **this** registry, so the
	 * model that was validated is the model that runs.
	 */
	catalog?: { model: Model<string>; models: Models };
}

/** The two stores a resolver needs (both are file-backed, both per data dir). */
export interface SelectionStores {
	/** App-owned credential store (so dashboard-saved keys are used). */
	credentials?: CredentialStore;
	/** Persisted overlay of models the provider reported live (pi-ai `ModelsStore`). */
	modelsStore?: ModelsStore;
	/**
	 * The **price table** the operator wrote (P3-4).
	 *
	 * Why it is a store and not read inside the resolver: the resolver does not
	 * know the data dir (it is handed stores) ⇒ the caller that knows the data
	 * dir reads the file and hands it over ⇒ **one** place decides what a price
	 * is.
	 */
	priceTable?: PriceTable | null;
}

/** The standard stores for a data dir (one place, so no caller builds its own). */
export function selectionStores(dataDir: string): SelectionStores {
	return {
		credentials: new FileCredentialStore(path.join(dataDir, "credentials.json")),
		modelsStore: new JsonModelsStore(modelsCachePath(dataDir)),
		// The operator's price table (P3-4). Absent ⇒ no price table ⇒ the
		// spend stays "not measured" and a cost cap is refused by name.
		priceTable: loadPriceTable(dataDir),
	};
}

/**
 * A resolver over one catalog.
 *
 * The catalog (and therefore the pi-ai registry with ~1900 models) is expensive
 * to build, so a resolver owns one and reuses it — the persisted live overlay
 * is restored from the store on every resolve, never from the network.
 */
export interface SelectionResolver {
	resolve(llm: LlmConfig): Promise<ResolvedSelection>;
}

/**
 * Build a resolver over the given stores.
 *
 * `catalog` may be injected when the caller already owns one (the Providers
 * page keeps one per process so the overlay survives reloads) — two catalogs
 * over the same store would agree, but one is cheaper and cannot drift.
 */
export function createSelectionResolver(
	stores: SelectionStores,
	catalog?: LiveCatalog,
): SelectionResolver {
	const owned =
		catalog ??
		createLiveCatalog({
			...(stores.credentials ? { credentials: stores.credentials } : {}),
			...(stores.modelsStore ? { modelsStore: stores.modelsStore } : {}),
		});
	return { resolve: (llm) => resolveWithCatalog(owned, llm, stores.priceTable ?? null) };
}

/** Any non-zero price means the cost is measurable (same rule as the brain). */
export function hasPriceTable(model: Model<string>): boolean {
	const c = model.cost as
		| { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
		| undefined;
	if (!c) return false;
	return [c.input, c.output, c.cacheRead, c.cacheWrite].some(
		(v) => typeof v === "number" && v > 0,
	);
}

/**
 * Apply the operator's price to a model (P3-4).
 *
 * Why a **copy** and not a mutation: the registry is shared by every model of
 * that provider ⇒ mutating it would price *other* models too ⇒ a silent
 * wrong number (D60's visual version: a wrong price is worse than no price).
 *
 * Why the catalog's price is only a **fallback**: the operator's table wins,
 * because the operator knows what they pay and the catalog's 0 means
 * "unknown", not "free".
 */
function applyPriceTable(model: Model<string>, price: ModelPrice | null): Model<string> {
	if (!price) return model;
	// Rule ⑤: a **half** table is not applied at all.
	//
	// Why not "apply what is there": a table that prices only `input` would
	// leave the output tokens at 0 ⇒ the spend would look measured while
	// quietly missing the bigger half of the bill. A wrong spend is worse
	// than no spend (D60's visual version), so the table is refused whole and
	// the operator is told why (`incomplete_price_table`).
	if (!priceCoversChargedKinds(price)) return model;
	const current = (model.cost ?? {}) as {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
	const merged = {
		input: price.input ?? current.input ?? 0,
		output: price.output ?? current.output ?? 0,
		cacheRead: price.cacheRead ?? current.cacheRead ?? 0,
		cacheWrite: price.cacheWrite ?? current.cacheWrite ?? 0,
	};
	// Rule ②: a table whose every number is 0 is **no** price table ⇒ the model
	// keeps the catalog's own prices (and its "not measured" reading).
	if (![merged.input, merged.output, merged.cacheRead, merged.cacheWrite].some((v) => v > 0)) {
		return model;
	}
	return { ...model, cost: merged } as Model<string>;
}

/**
 * Why is this model's spend not measurable?
 *
 * The two reasons are **different facts** and the operator must be able to
 * tell them apart: "there is no price" (write one) vs "your price is only
 * half a price" (complete it).
 */
export function costUnknownReason(
	price: ModelPrice | null,
	costKnown: boolean,
): CostUnknownReason | undefined {
	if (costKnown) return undefined;
	if (price && !priceCoversChargedKinds(price)) return "incomplete_price_table";
	return "no_price_table";
}

/**
 * Resolve a **custom** endpoint selection.
 *
 * Split out of `resolveWithCatalog` so the provider builder and the resolver
 * cannot drift (D74): the facts the manifest records and the facts the preview
 * shows must be the same numbers, produced by the same code.
 */
export function resolveCustomSelection(
	llm: LlmConfig,
	priceTable: PriceTable | null = null,
): ResolvedSelection {
	const problems: Problem[] = [];
	const api = CUSTOM_LLM_APIS.includes(llm.api as (typeof CUSTOM_LLM_APIS)[number])
		? llm.api
		: "openai-completions";
	const baseUrl = llm.baseUrl.trim();
	if (!baseUrl) {
		problems.push({
			code: "invalid_base_url",
			message: "a custom endpoint needs a base URL",
			hint: "fill in the endpoint URL (e.g. http://127.0.0.1:11434/v1) on the Providers page",
		});
	}
	// The operator's price table applies to a custom endpoint too (P3-4): the
	// price of a local model is just as unknown to the server as the price of
	// a hosted one ⇒ **the same file, the same rule**.
	const price = priceTableFor(priceTable, llm.providerId, llm.model);
	const costKnown = priceCoversChargedKinds(price);
	return {
		intent: { source: "custom", providerId: llm.providerId, model: llm.model, api, baseUrl },
		facts: {
			providerId: llm.providerId,
			model: llm.model,
			api,
			baseUrl,
			contextWindow: llm.contextWindow,
			maxTokens: llm.maxTokens,
			// Without a price table a custom endpoint is registered with zero
			// prices: unknown, not free.
			costKnown,
			costUnknownReason: costUnknownReason(price, costKnown),
			providerKnown: true,
			modelKnown: true,
		},
		valid: problems.length === 0,
		problems,
	};
}

/**
 * Resolve one selection against a prepared catalog.
 *
 * Catalog path: the model is looked up in the snapshot **plus** the persisted
 * live overlay (the overlay is restored from the store — never the network).
 * Custom path: the config *is* the truth (there is no catalog to check), and
 * the cost is unknown because a custom endpoint carries no price table.
 */
export async function resolveWithCatalog(
	catalog: LiveCatalog,
	llm: LlmConfig,
	priceTable: PriceTable | null = null,
): Promise<ResolvedSelection> {
	const source = resolveLlmSource(llm);
	const problems: Problem[] = [];

	if (source === "custom") return resolveCustomSelection(llm, priceTable);

	const providerId = llm.providerId;
	const providerKnown = isCatalogProvider(providerId);
	if (!providerKnown) {
		problems.push({
			code: "unknown_provider",
			message: `"${providerId}" is not a built-in provider`,
			hint: "pick a provider from the catalog on the Providers page",
		});
		return {
			intent: { source, providerId, model: llm.model },
			facts: {
				providerId,
				model: llm.model,
				api: llm.api,
				baseUrl: "",
				contextWindow: llm.contextWindow,
				maxTokens: llm.maxTokens,
				costKnown: false,
				providerKnown: false,
				modelKnown: false,
			},
			valid: false,
			problems,
		};
	}

	// Restore the persisted live overlay (store read, never the network) so a
	// model the Providers page listed is still selectable after a restart.
	await catalog.refresh(providerId, { allowNetwork: false }).catch(() => undefined);
	const known = catalog.models(providerId);
	const picked = known.find((m) => m.id === llm.model);
	if (!picked) {
		problems.push({
			code: "unknown_model",
			message: `provider "${providerId}" does not know model "${llm.model}"`,
			hint: 'press "Refresh from provider" on the Providers page, then pick a model from the list',
		});
		return {
			intent: { source, providerId, model: llm.model },
			facts: {
				providerId,
				model: llm.model,
				api: llm.api,
				baseUrl: "",
				contextWindow: llm.contextWindow,
				maxTokens: llm.maxTokens,
				costKnown: false,
				providerKnown: true,
				modelKnown: false,
			},
			valid: false,
			problems,
		};
	}

	const model = catalog.registry.getModel(providerId, llm.model);
	if (!model) {
		// The projection knows it but the registry does not — a broken overlay.
		// Report it as unknown rather than pretending it can run.
		problems.push({
			code: "unknown_model",
			message: `provider "${providerId}" listed "${llm.model}" but cannot serve it`,
			hint: 'press "Refresh from provider" on the Providers page to rebuild the model list',
		});
		return {
			intent: { source, providerId, model: llm.model },
			facts: {
				providerId,
				model: llm.model,
				api: picked.api,
				baseUrl: "",
				contextWindow: picked.contextWindow,
				maxTokens: picked.maxTokens,
				costKnown: false,
				providerKnown: true,
				modelKnown: false,
			},
			valid: false,
			problems,
		};
	}

	// The operator's price table (P3-4) wins over the catalog's price: the
	// catalog says 0 for `minimax-cn` (⇒ "not measured"), but the operator
	// knows what they actually pay ⇒ **the price is an external fact, and the
	// operator is the one who knows it**.
	//
	// Why it is applied to the **model** and not only to the facts: pi-ai's
	// `calculateCost` reads `model.cost` ⇒ the spend the run reports is the
	// spend the operator declared ⇒ the cap and the reading agree by
	// construction.
	const priced = applyPriceTable(model, priceTableFor(priceTable, providerId, llm.model));
	const costKnown = hasPriceTable(priced);

	return {
		intent: { source, providerId, model: llm.model },
		facts: {
			providerId,
			model: llm.model,
			api: picked.api,
			baseUrl: String((model as { baseUrl?: string }).baseUrl ?? ""),
			contextWindow: picked.contextWindow,
			maxTokens: picked.maxTokens,
			costKnown,
			costUnknownReason: costUnknownReason(
				priceTableFor(priceTable, providerId, llm.model),
				costKnown,
			),
			providerKnown: true,
			modelKnown: true,
		},
		valid: true,
		problems,
		catalog: { model: priced, models: catalog.registry },
	};
}
