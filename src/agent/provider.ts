/**
 * Agent provider — build a pi-ai provider from our LlmConfig (SPEC §4).
 *
 * 职责: 装配 brain 的 provider。两条路径（docs/DASHBOARD-API.md §6.5）:
 *   - **catalog**: pi-ai 内置 provider（39 个）——`builtinModels()` 已注册真实
 *     baseUrl/API/认证，我们只选模型，认证由 store/env 解析，**不再手建 provider**。
 *   - **custom**: 任意 OpenAI 兼容端点（baseUrl + apiKey + api），用
 *     `createProvider` 手建（向后兼容旧配置）。
 * 事实来源: pi-ai providers/all（builtinModels/getBuiltinModels）；models.d.ts
 *   （createProvider/createModels）；运行验证见 docs/DASHBOARD-API.md 顶部。
 * 禁止: 在此硬编码任何真实密钥；禁止在无配置时静默发起网络请求。
 */

import { createSelectionResolver, resolveCustomSelection, type SelectionFacts } from "./selection.js";
import { priceCoversChargedKinds, priceTableFor, type PriceTable } from "./price-table.js";
import type { ModelsStore } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import type { CredentialStore, Model, Models, ProviderStreams } from "@earendil-works/pi-ai";
import type { LlmConfig } from "../config.js";
import { CUSTOM_LLM_APIS } from "../config.js";
import { DEFAULT_LLM_PROVIDER_ID, resolveLlmSource } from "./llm-settings.js";
import { getCatalogProvider } from "./provider-catalog.js";

/** Lazily loaded streaming API impls (subpath exports; heavy modules). */
async function loadApi(api: string): Promise<ProviderStreams> {
	if (api === "anthropic-messages") {
		const m = await import("@earendil-works/pi-ai/api/anthropic-messages.lazy");
		return m.anthropicMessagesApi();
	}
	const m = await import("@earendil-works/pi-ai/api/openai-completions.lazy");
	return m.openAICompletionsApi();
}

export interface BuiltProvider {
	model: Model<string>;
	/**
	 * The provider registry, kept because `AgentHarness` streams through
	 * `models.streamSimple(model, …)` rather than through a bare `streamFn`
	 * (D6a). The same instance backs `streamFn`, so both paths share one cache
	 * of provider/auth state.
	 */
	models: Models;
	/** Which path produced this provider (see docs §6.5). */
	source: "catalog" | "custom";
	/**
	 * Whether this model has a price table. A custom endpoint is registered with
	 * all-zero prices, so its `costTotal` is 0 for lack of pricing, not because
	 * the run was free - reporting it as $0.00 makes the efficiency axis lie.
	 */
	costKnown: boolean;
	/**
	 * The **resolved** selection facts (api, context window, …) of the model that
	 * will actually be streamed.
	 *
	 * Why the runner needs them: the manifest records what the run used, and
	 * the next-run preview promises the same numbers. Both must come from the
	 * one resolver (selection.ts), never from the config file (which may name
	 * a model whose real api differs).
	 */
	facts: SelectionFacts;
	/** streamFn compatible with pi-agent-core's StreamFn. */
	streamFn: (model: unknown, context: never, options?: never) => ReturnType<ReturnType<typeof createModels>["stream"]>;
}

/** Options for brain construction. */
export interface BuildBrainOptions {
	/**
	 * App-owned credential store. Required for catalog providers so that keys
	 * saved from the dashboard are used (pi-ai otherwise only reads env vars).
	 */
	credentials?: CredentialStore;
	/**
	 * Persisted overlay of models reported live by the provider (pi-ai
	 * `ModelsStore`). Restored on run start so a model newer than the bundled
	 * snapshot is runnable without another network call.
	 */
	modelsStore?: ModelsStore;
	/**
	 * The operator's price table (P3-4).
	 *
	 * Why it is passed in: the resolver does not know the data dir ⇒ the caller
	 * that knows it reads the file ⇒ **one** place decides what a price is.
	 */
	priceTable?: PriceTable | null;
}

/**
 * Build the brain's provider. Two paths (docs/DASHBOARD-API.md §6.5):
 *
 * - **catalog**: a pi-ai built-in provider (39 available). We do NOT hand-build
 *   the provider; `builtinModels()` already registered it with its real baseUrl,
 *   APIs and auth, so we only pick the model and resolve auth via the injected
 *   credential store (falling back to the provider's env vars).
 * - **custom**: an arbitrary OpenAI-compatible endpoint (baseUrl + apiKey).
 *
 * Throws when the selection is incomplete or the model is unknown.
 */
export async function buildBrain(llm: LlmConfig, opts: BuildBrainOptions = {}): Promise<BuiltProvider> {
	const source = resolveLlmSource(llm);
	if (source === "catalog") return buildCatalogBrain(llm, opts);
	return buildCustomBrain(llm, opts);
}

/**
 * Select a model from the built-in catalog; auth comes from store/env.
 *
 * The lookup goes through the **one** resolver (selection.ts) so the gate and
 * the runner cannot disagree: before this, the gate built its brain without
 * the persisted overlay and answered "unknown model" for a model the runner
 * could run (A5).
 */
async function buildCatalogBrain(llm: LlmConfig, opts: BuildBrainOptions): Promise<BuiltProvider> {
	const providerId = llm.providerId;
	if (!providerId || !llm.model) {
		throw new Error("LLM not configured: pick a built-in provider and model in the dashboard (or set LLM_PROVIDER/LLM_MODEL).");
	}
	const resolver = createSelectionResolver({
		...(opts.credentials ? { credentials: opts.credentials } : {}),
		...(opts.modelsStore ? { modelsStore: opts.modelsStore } : {}),
		// The operator's price table (P3-4). Without it the spend stays "not
		// measured" and a cost cap is refused by name.
		...(opts.priceTable !== undefined ? { priceTable: opts.priceTable } : {}),
	});
	const resolved = await resolver.resolve(llm);
	if (!resolved.valid || !resolved.catalog) {
		const problem = resolved.problems[0];
		throw new Error(
			problem
				? `${problem.message} - ${problem.hint}`
				: `provider "${providerId}" does not know model "${llm.model}"`,
		);
	}
	const { model, models } = resolved.catalog;
	// Auth (apiKey from the credential store or the provider's env var) and the
	// request baseUrl are resolved by pi-ai per request — we pass none of them.
	const streamFn = (_m: unknown, context: never, options?: never) =>
		models.stream(model, context, options);
	return {
		model: model as Model<string>,
		models,
		source: "catalog",
		costKnown: resolved.facts.costKnown,
		facts: resolved.facts,
		streamFn: streamFn as BuiltProvider["streamFn"],
	};
}

/**
 * Build a single-model provider from config. Throws if baseUrl/model missing —
 * callers should gate on `isLlmConfigured()`.
 */
export async function buildProvider(
	llm: LlmConfig,
	opts: BuildBrainOptions = {},
): Promise<BuiltProvider> {
	const built = await buildCustomBrain(llm, opts);
	return built;
}

/** Custom OpenAI-compatible endpoint (baseUrl/apiKey supplied by the user). */
async function buildCustomBrain(llm: LlmConfig, opts: BuildBrainOptions): Promise<BuiltProvider> {
	if (!llm.baseUrl || !llm.model) {
		throw new Error("LLM not configured: set LLM_BASE_URL and LLM_MODEL (or use the dashboard/CLI).");
	}
	if (!CUSTOM_LLM_APIS.includes(llm.api as (typeof CUSTOM_LLM_APIS)[number])) {
		throw new Error(
			`unsupported api "${llm.api}" for a custom endpoint (${CUSTOM_LLM_APIS.join("|")})`,
		);
	}
	// providerId may be blank (no env/file id): apply the default here, at use
	// time, instead of baking it during a merge (see applyLlmSettingsFile).
	const providerId = llm.providerId || DEFAULT_LLM_PROVIDER_ID;
	const models = createModels();
	// The operator's price table applies to a custom endpoint too (P3-4): a
	// local model's price is just as unknown to the server as a hosted one's
	// ⇒ the same file, the same rule, the same "unknown is not free".
	const operatorPrice = priceTableFor(opts.priceTable ?? null, providerId, llm.model);
	const priced = operatorPrice && priceCoversChargedKinds(operatorPrice)
		? {
				input: operatorPrice.input ?? 0,
				output: operatorPrice.output ?? 0,
				cacheRead: operatorPrice.cacheRead ?? 0,
				cacheWrite: operatorPrice.cacheWrite ?? 0,
			}
		: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const provider = createProvider({
		id: providerId,
		name: `OpenTTD Agent (${providerId})`,
		baseUrl: llm.baseUrl,
		auth: {
			apiKey: {
				name: `${providerId} API key`,
				// Supply the configured key directly (no ambient env lookup).
				resolve: async () => ({ auth: { apiKey: llm.apiKey }, source: "config" }),
			},
		},
		models: [
			{
				id: llm.model,
				name: llm.model,
				api: llm.api,
				provider: providerId,
				baseUrl: llm.baseUrl,
				reasoning: false,
				input: ["text"],
				cost: priced,
				contextWindow: llm.contextWindow,
				maxTokens: llm.maxTokens,
			} as Model<string>,
		],
		api: await loadApi(llm.api),
	});
	models.setProvider(provider);
	const model = models.getModel(providerId, llm.model);
	if (!model) throw new Error(`provider did not register model "${llm.model}"`);
	// Bind the models instance: pi-agent-core calls streamFn(model, context, options).
	const streamFn = (_m: unknown, context: never, options?: never) =>
		models.stream(model, context, options);
	return {
		model: model as Model<string>,
		models,
		source: "custom",
		// Registered with zero prices unless the operator priced it: unknown,
		// not free.
		costKnown: hasPrice(model),
		// The same resolver the preview and the gate use, so the manifest and
		// the preview cannot disagree about the api or the context window.
		facts: resolveCustomSelection(llm, opts.priceTable ?? null).facts,
		streamFn: streamFn as BuiltProvider["streamFn"],
	};
}

/** Any non-zero price in the model's table means its cost is measurable. */
function hasPrice(model: Model<string>): boolean {
	const c = model.cost as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;
	if (!c) return false;
	return [c.input, c.output, c.cacheRead, c.cacheWrite].some((v) => typeof v === "number" && v > 0);
}

/** Human-readable brain label for logs (never includes a key). */
export function describeBrain(llm: LlmConfig): string {
	const src = resolveLlmSource(llm);
	if (src === "catalog") {
		const p = getCatalogProvider(llm.providerId);
		return `catalog provider "${llm.providerId}"${p ? "" : " (unknown)"} model=${llm.model}`;
	}
	return `custom provider "${llm.providerId || DEFAULT_LLM_PROVIDER_ID}" model=${llm.model} base=${llm.baseUrl}`;
}

/** Redact a key for logs/UI (never print full secrets). */
export function redactKey(key: string): string {
	if (!key) return "(unset)";
	if (key.length <= 8) return "****";
	return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/**
 * Remove a secret from arbitrary text (provider error bodies often echo the key
 * back). Distinct from `redactKey`, which *masks* a key for display; this one
 * *eliminates* it. Kept next to redactKey so key-safety lives in one place.
 */
export function scrubSecret(text: string, secret: string): string {
	if (!secret || secret.length < 4) return text;
	return text.split(secret).join("<redacted>");
}
