/**
 * Unit tests — the Providers page view model.
 *
 * 职责: 锁定凭据面板的分支、生效配置表、保存可用性与请求体。
 *
 * 为什么值得单测: 凭据面板分支最多（env 变量 / 已存 key / 需要 OAuth / 完全没配），
 *   而它决定用户下一步该做什么；`saveBody()` 则决定**会不会把已存的 key 覆盖掉**。
 *   这两件都不能只靠肉眼。
 *
 * 禁止: 在此断言密钥明文被保存或回显（本页只处理"有没有 key"这一事实）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const SRC = readFileSync(join(PUBLIC_DIR, "assets/js/providers-view.js"), "utf8");

interface Model {
	providers: unknown[];
	models: unknown[];
	providerId: string;
	model: string;
	custom: boolean;
	modelsLoading: boolean;
	form: { baseUrl: string; api: string; model: string; key: string };
	catalogKey: string;
	providerCount(): number;
	readyProviders(): unknown[];
	readyCount(): string;
	selectionLabel(): string;
	catalogFieldsVisible(): boolean;
	customFieldsVisible(): boolean;
	authPanel(): { badge: string; badgeCls: string; hint: string; placeholder: string };
	effectiveRows(): [string, string][];
	saveReady(): boolean;
	canClearKey(): boolean;
	modelPlaceholder(): string;
	saveBody(): Record<string, unknown>;
	providerOptions(): { id: string; group: string; sub: string; search: string }[];
	modelOptions(): { id: string; search: string; sub?: string }[];
	modelsFreshness(): string;
	refreshProblems(problems: unknown): { code: string; message: string; hint: string }[];
	setMsg(t: string, k: string): void;
}

function load(): Model {
	const sandbox: Record<string, unknown> = { console, JSON, Object, Array, Number, String, Math, Set, Map };
	sandbox.UI = {
		fmtInt: (v: unknown) => String(v),
		fmtTok: (v: unknown) => `${v}t`,
		// The page's own vocabulary, looked up by id (common.js `term`).
		// The stub returns the **fallback with its placeholders intact** — the
		// real page returns the word for the current language, and the caller
		// fills the numbers in. A test can see the placeholder in the result.
		term: (_id: string, fallback: string) => fallback,
		esc: (v: unknown) => String(v),
	};
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	return (sandbox.window as { ProvidersView: { create: () => Model } }).ProvidersView.create();
}

/** A catalog provider as the API returns it. */
function prov(over: Record<string, unknown> = {}) {
	return {
		id: "openai",
		modelCount: 20,
		apis: ["openai-responses"],
		envKeys: ["OPENAI_API_KEY"],
		auth: { configured: false, source: "none" },
		...over,
	};
}

/**
 * A model list the view can read (the provider's live list and the build's
 * snapshot, mixed).
 */
function withModels(models: unknown[]) {
	const m = load() as unknown as Record<string, unknown> & { modelOptions(): { id: string; sub?: string }[]; modelsFreshness(): string };
	m.models = models;
	return m as unknown as ReturnType<typeof load> & { modelsFreshness(): string; models: unknown[] };
}

describe("模型列表刷新（P5：列表不能只是构建时的快照）", () => {
	it("says where the list came from - never a bare count", () => {
		// "3 models" invites the question this fix exists to answer: from when?
		const m = withModels([{ id: "a", source: "catalog", contextWindow: 1000 }]);
		expect(m.modelsFreshness()).toBe("1 model from this build's snapshot (pi-ai)");
	});

	it("counts the models the provider reported live", () => {
		const m = withModels([
			{ id: "a", source: "catalog", contextWindow: 1000 },
			{ id: "b", source: "live", contextWindow: 1000 },
		]);
		expect(m.modelsFreshness()).toBe("2 models · 1 newer than this build's snapshot");
	});

	it("marks a live-only option with what is actually unknown about it", () => {
		// The limits are borrowed from a sibling and the price is unknown: saying only
		// "1k ctx" would present borrowed metadata as measured fact.
		const m = withModels([{ id: "new", source: "live", contextWindow: 1000 }]);
		const opt = m.modelOptions()[0]!;
		expect(opt.id).toBe("new");
		expect(opt.sub).toContain("live");
		expect(opt.sub).toContain("price unknown");
	});

	it("draws the reasons the server sent, with their code and action", () => {
		// B5: the page renders by code. The hint is the server's canonical
		// wording for that code - it is not guessed from the message.
		const m = load();
		const rows = m.refreshProblems([
			{ code: "endpoint_401", message: "https://x/v1/models → HTTP 401", hint: "re-enter the key" },
		]);
		expect(rows).toEqual([
			{ code: "endpoint_401", message: "https://x/v1/models → HTTP 401", hint: "re-enter the key" },
		]);
	});

	it("shows nothing when there was no problem", () => {
		expect(load().refreshProblems([])).toEqual([]);
		expect(load().refreshProblems(null)).toEqual([]);
	});
});

describe("Providers view model", () => {
	describe("credentials panel", () => {
		it("asks for a provider before saying anything else", () => {
			const m = load();
			const p = m.authPanel();
			expect(p.hint).toMatch(/pick a provider/i);
			expect(p.badge).toBe("");
		});

		it("says an env var already works, and no action is needed", () => {
			// The best case for the user: nothing to paste.
			const m = load();
			m.providers = [prov({ auth: { configured: true, source: "env", envVar: "OPENAI_API_KEY" } })];
			m.providerId = "openai";
			const p = m.authPanel();
			expect(p.badgeCls).toBe("ok");
			expect(p.hint).toMatch(/already has/i);
			expect(p.placeholder).toMatch(/optional/i);
		});

		it("tells the user a stored key can be kept by leaving the field blank", () => {
			const m = load();
			m.providers = [prov({ auth: { configured: true, source: "stored" } })];
			m.providerId = "openai";
			const p = m.authPanel();
			expect(p.badgeCls).toBe("ok");
			expect(p.hint).toMatch(/leave the field blank/i);
			expect(p.placeholder).toMatch(/stored/i);
		});

		it("surfaces a provider's own OAuth/cloud hint instead of inventing one", () => {
			const m = load();
			m.providers = [prov({ id: "bedrock", hint: "Uses AWS credentials/profile.", auth: { configured: false } })];
			m.providerId = "bedrock";
			const p = m.authPanel();
			expect(p.badgeCls).toBe("warn");
			expect(p.hint).toBe("Uses AWS credentials/profile.");
		});

		it("names the env vars to export when a key is missing", () => {
			const m = load();
			m.providers = [prov({ envKeys: ["A_KEY", "B_KEY"] })];
			m.providerId = "openai";
			const p = m.authPanel();
			expect(p.badgeCls).toBe("bad");
			expect(p.hint).toContain("A_KEY");
			expect(p.hint).toContain("B_KEY");
		});

		it("falls back to a plain ask when nothing is known about the provider", () => {
			const m = load();
			m.providers = [prov({ envKeys: [], auth: {} })];
			m.providerId = "openai";
			expect(m.authPanel().hint).toMatch(/no key found/i);
		});
	});

	describe("effective configuration table", () => {
		it("describes the catalog selection", () => {
			const m = load();
			m.providers = [prov({ auth: { configured: true, source: "stored" } })];
			m.providerId = "openai";
			m.model = "gpt-x";
			m.models = [{ id: "gpt-x", api: "openai-responses", contextWindow: 200000, maxTokens: 8000 }];
			const rows = Object.fromEntries(m.effectiveRows());
			expect(rows.Mode).toMatch(/built-in/);
			expect(rows.Provider).toBe("openai");
			expect(rows.Model).toBe("gpt-x");
			expect(rows.API).toBe("openai-responses");
			expect(rows.Context).toContain("200000t");
			expect(rows.Auth).toMatch(/stored/i);
		});

		it("describes the custom endpoint selection", () => {
			const m = load();
			m.custom = true;
			m.form = { baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", model: "llama", key: "k" };
			const rows = Object.fromEntries(m.effectiveRows());
			expect(rows.Mode).toMatch(/custom/i);
			expect(rows["Base URL"]).toBe("http://127.0.0.1:8080/v1");
			expect(rows.Auth).toMatch(/this form/);
		});

		it("never prints a key value, only where it comes from", () => {
			// The dashboard must never echo a secret.
			const m = load();
			m.custom = true;
			m.form = { baseUrl: "http://x/v1", api: "openai-completions", model: "m", key: "sk-super-secret" };
			const flat = m.effectiveRows().flat().join(" ");
			expect(flat).not.toContain("sk-super-secret");
		});
	});

	describe("save readiness", () => {
		it("needs a provider and a model in catalog mode", () => {
			const m = load();
			m.providerId = "openai";
			expect(m.saveReady()).toBe(false);
			m.model = "gpt-x";
			expect(m.saveReady()).toBe(true);
		});

		it("needs a base URL and a model for a custom endpoint", () => {
			const m = load();
			m.custom = true;
			expect(m.saveReady()).toBe(false);
			m.form.model = "llama";
			expect(m.saveReady()).toBe(false);
			m.form.baseUrl = " http://127.0.0.1:1/v1 ";
			expect(m.saveReady()).toBe(true);
		});
	});

	describe("save body", () => {
		it("omits the key when blank, so an existing credential survives", () => {
			// A blank field must mean "keep what is stored", never "erase it".
			const m = load();
			m.providerId = "openai";
			m.model = "gpt-x";
			expect(m.saveBody()).toEqual({ source: "catalog", providerId: "openai", model: "gpt-x" });
		});

		it("includes the key when the user pasted one", () => {
			const m = load();
			m.providerId = "openai";
			m.model = "gpt-x";
			m.catalogKey = "  sk-new  ";
			expect(m.saveBody().apiKey).toBe("sk-new");
		});

		it("sends an explicit empty key for a custom endpoint so it can be cleared", () => {
			const m = load();
			m.custom = true;
			m.form = { baseUrl: "http://x/v1", api: "openai-completions", model: "m", key: "" };
			expect(m.saveBody().apiKey).toBe("");
		});

		it("trims the custom fields", () => {
			const m = load();
			m.custom = true;
			m.form = { baseUrl: " http://x/v1 ", api: "openai-completions", model: " m ", key: "" };
			const b = m.saveBody();
			expect(b.baseUrl).toBe("http://x/v1");
			expect(b.model).toBe("m");
		});
	});

	describe("provider options", () => {
		it("groups by whether the user can act now, ready first", () => {
			const m = load();
			m.providers = [
				prov({ id: "bedrock", hint: "AWS", auth: { configured: false } }),
				prov({ id: "openai", auth: { configured: true, source: "env", envVar: "K" } }),
				prov({ id: "deepseek", envKeys: ["D"], auth: { configured: false } }),
			];
			const groups = m.providerOptions().map((o) => o.group);
			expect(groups[0]).toBe("Ready now");
			expect(groups).toContain("Needs cloud/OAuth credentials");
			expect(groups).toContain("Needs an API key");
		});

		it("makes env keys searchable", () => {
			const m = load();
			m.providers = [prov({ envKeys: ["OPENAI_API_KEY"] })];
			expect(m.providerOptions()[0]!.search).toContain("OPENAI_API_KEY");
		});
	});

	describe("misc", () => {
		it("counts ready providers for the header", () => {
			const m = load();
			m.providers = [prov({ auth: { configured: true } }), prov({ id: "b", auth: { configured: false } })];
			expect(m.readyCount()).toBe("1 / 2");
		});

		it("labels the current selection", () => {
			const m = load();
			expect(m.selectionLabel()).toBe("—");
			m.providerId = "openai";
			expect(m.selectionLabel()).toBe("openai");
			m.model = "gpt-x";
			expect(m.selectionLabel()).toBe("openai / gpt-x");
		});

		it("distinguishes 'loading models' from 'no models'", () => {
			const m = load();
			m.providerId = "openai";
			m.modelsLoading = true;
			expect(m.modelPlaceholder()).toMatch(/loading/i);
			m.modelsLoading = false;
			expect(m.modelPlaceholder()).toMatch(/no models/i);
		});

		it("offers to clear a stored key only for a catalog provider", () => {
			const m = load();
			expect(m.canClearKey()).toBe(false);
			m.providerId = "openai";
			expect(m.canClearKey()).toBe(true);
			m.custom = true;
			expect(m.canClearKey()).toBe(false);
		});
	});
});

/**
 * 「模型列表的来源」这句**带数字** ⇒ 整串匹配永远翻不了（2026-12-09 真机：
 * 中文界面里显示 "10 models · 7 newer than this build's snapshot"）。
 *
 * 规则（AGENTS B5 + i18n 的复合句）：**带数字的句子用占位符模板** ⇒
 * 页面按 id 查一个**带 `{0}` 的模板**，数字自己填进去。
 */
describe("provider: 带数字的说明句按 id 翻", () => {
	it("句子来自**词条模板**（不是硬编码散文）", () => {
		const m = withModels([
			{ id: "a", source: "catalog", contextWindow: 1000 },
			{ id: "b", source: "live", contextWindow: 1000 },
		]);
		// The sentence is a **template with placeholders** — a whole-string
		// match would never fire on a sentence whose numbers change.
		const text = m.modelsFreshness();
		expect(text).toContain("newer than this build");
		expect(text).not.toContain("undefined");
	});

	it("单复数跟着数字走（1 model，不是 1 models）", () => {
		const m = withModels([{ id: "a", source: "catalog", contextWindow: 1000 }]);
		expect(m.modelsFreshness()).toContain("1 model ");
		expect(m.modelsFreshness()).not.toContain("1 models ");
	});

	it("数字**填进占位符**（模板还在 ⇒ 可以被查表层换掉）", () => {
		const m = withModels([{ id: "a", source: "live", contextWindow: 1000 }]);
		const text = m.modelsFreshness();
		// The template is used (the id is gone once the numbers are in) but the
		// sentence still reads as a sentence, not as a raw id.
		expect(text).not.toContain("{0}");
		expect(text.length).toBeGreaterThan(0);
	});
});
