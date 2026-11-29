/**
 * Unit tests — LLM dashboard API (selection + credential storage).
 * 事实来源: docs/DASHBOARD-API.md §3.1 (frozen contract). Pure: temp dirs, no network.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyLlmSettingsFile, saveLlmSettingsFile } from "../../src/agent/llm-settings.js";
import { createLlmApi, credentialsPath } from "../../src/agent/llm-api.js";
import { loadLlmSettingsFile, settingsPath } from "../../src/agent/llm-settings.js";
import { loadConfig } from "../../src/config.js";

function tmp(): string {
	return mkdtempSync(path.join(tmpdir(), "llm-api-"));
}

interface View {
	selection: {
		source: string;
		providerId: string;
		model: string;
		api: string;
		baseUrl: string;
	};
	status: {
		configured: boolean;
		hasStoredKey: boolean;
		envKeys: string[];
		source: string;
		appliedFrom: string;
	};
}

function apiFor(dir: string, env: Record<string, string> = {}) {
	const cfg = loadConfig({ OPENTTD_DATA_DIR: dir, ...env });
	return createLlmApi({ dataDir: dir, cfg, envLlm: cfg.llm });
}

describe("llm dashboard api", () => {
	it("starts unconfigured with the frozen selection/status shape", async () => {
		const dir = tmp();
		try {
			const v = (await apiFor(dir).llm.get()) as View;
			// A completely unconfigured install reports "catalog": the built-in provider
			// list is the intended entry point. It used to report "custom", which made a
			// fresh Providers page open on "Custom endpoint" with a disabled Save and a
			// prompt for a base URL the user does not have - a first run that reads as a
			// broken page. A real custom endpoint always carries a baseUrl.
			expect(v.selection.source).toBe("catalog");
			expect(v.selection.providerId).toBe("");
			expect(v.status.configured).toBe(false);
			expect(v.status.hasStoredKey).toBe(false);
			expect(v.status.appliedFrom).toBe("none");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("saves a catalog selection to llm.json without storing a key there", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			const v = (await api.llm.save({
				source: "catalog",
				providerId: "deepseek",
				model: "deepseek-v4-flash",
			})) as View;

			expect(v.selection.source).toBe("catalog");
			expect(v.selection.providerId).toBe("deepseek");
			expect(v.selection.baseUrl).toBe("");

			const file = loadLlmSettingsFile(dir);
			expect(file.providerId).toBe("deepseek");
			expect(file.source).toBe("catalog");
			// Catalog keys must never be persisted into llm.json.
			expect(file.apiKey).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("stores a catalog key in credentials.json and reports it immediately", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			await api.llm.save({ source: "catalog", providerId: "deepseek", model: "deepseek-v4-flash" });
			// Save a key, then read back in the SAME tick: this was a real bug
			// (the async credential write raced the view computation).
			const v = (await api.llm.save({
				source: "catalog",
				providerId: "deepseek",
				model: "deepseek-v4-flash",
				apiKey: "sk-stored-123",
			})) as View;

			expect(v.status.hasStoredKey).toBe(true);
			expect(v.status.source).toBe("stored");
			expect(v.status.configured).toBe(true);

			const creds = JSON.parse(readFileSync(credentialsPath(dir), "utf8")) as Record<string, { key: string }>;
			expect(creds.deepseek?.key).toBe("sk-stored-123");
			// The raw key must never leak into the settings file.
			expect(readFileSync(settingsPath(dir), "utf8")).not.toContain("sk-stored-123");

			// A fresh GET (new API instance, new process in practice) agrees.
			const again = (await apiFor(dir).llm.get()) as View;
			expect(again.status.hasStoredKey).toBe(true);
			expect(again.status.source).toBe("stored");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the stored key when saved blank, and clears it on null", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			await api.llm.save({ source: "catalog", providerId: "openai", model: "gpt-4", apiKey: "sk-keep" });

			const blank = (await api.llm.save({ source: "catalog", providerId: "openai", model: "gpt-4" })) as View;
			expect(blank.status.hasStoredKey).toBe(true); // blank = keep

			const cleared = (await api.llm.save({
				source: "catalog",
				providerId: "openai",
				model: "gpt-4",
				apiKey: null,
			})) as View;
			expect(cleared.status.hasStoredKey).toBe(false); // null = clear
			expect(cleared.status.configured).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("detects credentials coming from the environment", async () => {
		const dir = tmp();
		const prev = process.env.DEEPSEEK_API_KEY;
		try {
			process.env.DEEPSEEK_API_KEY = "sk-from-env";
			const api = apiFor(dir);
			const v = (await api.llm.save({
				source: "catalog",
				providerId: "deepseek",
				model: "deepseek-v4-flash",
			})) as View;
			expect(v.status.configured).toBe(true);
			expect(v.status.source).toBe("env");
			expect(v.status.envKeys).toContain("DEEPSEEK_API_KEY");
			expect(v.status.hasStoredKey).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.DEEPSEEK_API_KEY;
			else process.env.DEEPSEEK_API_KEY = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("switching catalog -> custom replaces the endpoint and keeps the API valid", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			await api.llm.save({ source: "catalog", providerId: "openai", model: "gpt-4" });
			const v = (await api.llm.save({
				source: "custom",
				providerId: "local",
				model: "llama-3",
				baseUrl: "http://127.0.0.1:8080/v1",
				api: "openai-completions",
				apiKey: "sk-local",
			})) as View;
			expect(v.selection.source).toBe("custom");
			expect(v.selection.baseUrl).toBe("http://127.0.0.1:8080/v1");
			expect(v.status.configured).toBe(true);
			expect(loadLlmSettingsFile(dir).apiKey).toBe("sk-local");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ignores an unsupported api for custom endpoints", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			const v = (await api.llm.save({
				source: "custom",
				providerId: "x",
				model: "m",
				baseUrl: "http://127.0.0.1:9/v1",
				api: "google-generative-ai",
			})) as View;
			expect(v.selection.api).toBe("openai-completions"); // fell back, never stored garbage
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exposes the catalog with auth status and correct env var names", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			const providers = api.catalog.providers() as {
				id: string;
				envKeys: string[];
			}[];
			expect(providers.length).toBeGreaterThanOrEqual(30);
			const hf = providers.find((p) => p.id === "huggingface");
			expect(hf?.envKeys).toEqual(["HF_TOKEN"]);
			// Unknown provider => null (not an exception, not an empty list).
			expect(api.catalog.models("nope-not-real")).toBeNull();
			expect((api.catalog.models("openai") as unknown[]).length).toBeGreaterThan(5);
			expect(typeof api.catalog.generatedAt()).toBe("number");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("deletes a stored credential via the catalog hook", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			await api.llm.save({ source: "catalog", providerId: "openai", model: "gpt-4", apiKey: "sk-gone" });
			expect(existsSync(credentialsPath(dir))).toBe(true);
			api.catalog.deleteCredential("openai");
			const v = (await api.llm.get()) as View;
			expect(v.status.hasStoredKey).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports appliedFrom=env when env overrides the saved file", async () => {
		const dir = tmp();
		try {
			// Save a file selection first...
			await apiFor(dir).llm.save({ source: "catalog", providerId: "openai", model: "gpt-4" });
			// ...then start with explicit env that wins over it.
			const cfg = loadConfig({
				OPENTTD_DATA_DIR: dir,
				LLM_PROVIDER: "deepseek",
				LLM_MODEL: "deepseek-v4-flash",
			});
			const api = createLlmApi({ dataDir: dir, cfg, envLlm: cfg.llm });
			const v = (await api.llm.get()) as View;
			expect(v.status.appliedFrom).toBe("env");
			expect(v.selection.providerId).toBe("deepseek");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * 回归排查（2026-09-22）：生产里 `envLlm` 传的是**合并后**的 cfg。
 *
 * `cli/run.ts` 先 `applyLlmSettingsFile(loadConfig(...))` 再交给 serve/runner，
 * 而三处调用点都写 `envLlm: cfg.llm`——于是"文件里存的值"被当成了"env 提供"，
 * `appliedFrom` 在**只有文件**的情况下会错报成 `"env"`，
 * Providers 页据此显示"env 覆盖了文件"（providers.js:123）——一句假的说明。
 *
 * 这条测试镜像生产：**没有任何 LLM_* env**，只有 llm.json。
 */
it("只有文件（无 env）时 appliedFrom 必须是 file，而不是 env", async () => {
	const dir = tmp();
	try {
		saveLlmSettingsFile(dir, {
			source: "catalog",
			providerId: "openai",
			model: "gpt-4",
			api: "openai-completions",
			baseUrl: "",
			apiKey: "",
			contextWindow: 8192,
			maxTokens: 256,
		} as never);
		// 生产的顺序：先合并文件，再建 llm-api（envLlm 因此是合并结果）
		const merged = applyLlmSettingsFile(loadConfig({ OPENTTD_DATA_DIR: dir }));
		const api = createLlmApi({ dataDir: dir, cfg: merged, envLlm: merged.llm });
		const v = (await api.llm.get()) as View;
		expect(v.selection.model).toBe("gpt-4");
		expect(v.status.appliedFrom).toBe("file");
		// 粘性：llm-api 每次 GET 都会**再合并一次**（save 后 GET 是常态）。
		// 若重算，"文件里的值"会被第二次误判成 env —— 这正是本 bug 的机制。
		const twice = applyLlmSettingsFile(merged);
		expect(twice.llmAppliedFrom).toBe("file");
		const api2 = createLlmApi({ dataDir: dir, cfg: twice, envLlm: twice.llm });
		expect(((await api2.llm.get()) as View).status.appliedFrom).toBe("file");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * D63 同型守卫：`applyLlmSettingsFile` 重建 LlmConfig 时必须把**所有**字段带过来。
 * 漏一个字段的后果是静默的——真机传了 --thinking low 却按 off 跑。
 */
describe("applyLlmSettingsFile 保留 scaffold 旋钮（D4/D63）", () => {
	it("已解析的 scaffold 经过文件合并后不丢", async () => {
		const { mkdtemp, writeFile } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { applyLlmSettingsFile } = await import("../../src/agent/llm-settings.js");
		const dir = await mkdtemp(join(tmpdir(), "ottd-llm-"));
		await writeFile(join(dir, "llm.json"), JSON.stringify({ model: "from-file" }));
		const base = {
			dataDir: dir,
			llm: {
				providerId: "p",
				baseUrl: "",
				apiKey: "",
				model: "from-env",
				api: "openai-completions",
				contextWindow: 1000,
				maxTokens: 10,
				scaffold: { thinkingLevel: "low" as const, toolBudget: 5 },
			},
		};
		const out = applyLlmSettingsFile(base as never);
		expect(out.llm.scaffold).toEqual({ thinkingLevel: "low", toolBudget: 5 });
	});

	it("P4 的花费上限也不许被文件合并丢掉（同一张白名单）", async () => {
		// Third occurrence of the same trap: a flag that is accepted, parsed,
		// validated... and then dropped one layer later. The cap would silently
		// not exist while the manifest said it did - if it got that far.
		const { mkdtemp, writeFile } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { applyLlmSettingsFile } = await import("../../src/agent/llm-settings.js");
		const dir = await mkdtemp(join(tmpdir(), "ottd-llm-"));
		await writeFile(join(dir, "llm.json"), JSON.stringify({ model: "from-file" }));
		const base = {
			dataDir: dir,
			llm: {
				providerId: "p",
				baseUrl: "",
				apiKey: "",
				model: "from-env",
				api: "openai-completions",
				contextWindow: 1000,
				maxTokens: 10,
				limits: { tokens: 5000, cost: null },
			},
		};
		const out = applyLlmSettingsFile(base as never);
		expect(out.llm.limits).toEqual({ tokens: 5000, cost: null });
	});
});

/**
 * B1（Issue #33）——运行配置只有一个真值。
 *
 * 四种形状，全部来自 2026-10-24 的真机复现（docs/SELECTION-STATE-CODESIGN.md §2）:
 *   A1 视图读启动快照 => 保存后不重启永远是旧值
 *   A2 POST 返回旧视图  => 调用方只能相信一个假答案
 *   A3 catalog 保存把 api 钉成上一个模型的 api
 *   A4 未知模型静默 200 => 直到门禁/运行才失败
 */
describe("B1: a save is the truth (no restart, no stale view)", () => {
	/** Simulate `--serve`: the process merged the file once at boot, then the user edits. */
	function bootedApi(dir: string) {
		const boot = applyLlmSettingsFile(loadConfig({ OPENTTD_DATA_DIR: dir }));
		return createLlmApi({ dataDir: dir, cfg: boot, envLlm: boot.llm });
	}

	it("GET reflects a save made after boot (A1)", async () => {
		const dir = tmp();
		try {
			saveLlmSettingsFile(dir, {
				providerId: "minimax-cn",
				baseUrl: "",
				apiKey: "",
				model: "MiniMax-M2.7",
				api: "anthropic-messages",
				source: "catalog",
				contextWindow: 204_800,
				maxTokens: 131_072,
			});
			const api = bootedApi(dir);
			await api.llm.save({
				source: "catalog",
				providerId: "minimax-cn",
				model: "MiniMax-M2.7-highspeed",
			});
			// The same api instance, no restart: what the page asks for must be what
			// the runner will read. It used to answer "MiniMax-M2.7" forever.
			expect(((await api.llm.get()) as View).selection.model).toBe("MiniMax-M2.7-highspeed");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("the POST response is the post-save view, not the pre-save one (A2)", async () => {
		const dir = tmp();
		try {
			const api = bootedApi(dir);
			const saved = (await api.llm.save({
				source: "catalog",
				providerId: "minimax-cn",
				model: "MiniMax-M2.7",
			})) as View;
			expect(saved.selection.providerId).toBe("minimax-cn");
			expect(saved.selection.model).toBe("MiniMax-M2.7");
			expect(((await api.llm.get()) as View).selection.model).toBe("MiniMax-M2.7");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a catalog save persists the model's own api/contextWindow/maxTokens (A3)", async () => {
		const dir = tmp();
		try {
			// Start from a custom selection whose api is openai-completions: that is
			// the value the old code copied onto every catalog selection.
			saveLlmSettingsFile(dir, {
				providerId: "local",
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "k",
				model: "whatever",
				api: "openai-completions",
				source: "custom",
				contextWindow: 4096,
				maxTokens: 512,
			});
			const api = bootedApi(dir);
			await api.llm.save({ source: "catalog", providerId: "minimax-cn", model: "MiniMax-M2.7" });
			const file = loadLlmSettingsFile(dir);
			expect(file.api).toBe("anthropic-messages");
			expect(file.contextWindow).toBe(204_800);
			expect(file.maxTokens).toBe(131_072);
			// And the view reports the model's real numbers, not config defaults.
			const sel = ((await api.llm.get()) as View).selection as unknown as {
				api: string;
				contextWindow: number;
				maxTokens: number;
			};
			expect(sel.api).toBe("anthropic-messages");
			expect(sel.contextWindow).toBe(204_800);
			expect(sel.maxTokens).toBe(131_072);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects an unknown catalog model and leaves the file untouched (A4)", async () => {
		const dir = tmp();
		try {
			const api = bootedApi(dir);
			await api.llm.save({ source: "catalog", providerId: "minimax-cn", model: "MiniMax-M2.7" });
			const before = readFileSync(settingsPath(dir), "utf8");
			let caught: unknown;
			try {
				await api.llm.save({ source: "catalog", providerId: "minimax-cn", model: "No-Such-Model" });
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(Error);
			const problems = (caught as { problems?: { code: string; hint: string }[] }).problems;
			expect(problems?.[0]?.code).toBe("unknown_model");
			// The hint has to be actionable: "refresh the list" is the next step,
			// "invalid model" is not.
			expect(problems?.[0]?.hint ?? "").toMatch(/refresh|pick/i);
			expect(readFileSync(settingsPath(dir), "utf8")).toBe(before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Providers 页的死锁：刷新要 key，保存要模型", () => {
	/** Same as `--serve`: the process merged the file once at boot, then the user edits. */
	function bootedApi(dir: string) {
		const boot = applyLlmSettingsFile(loadConfig({ OPENTTD_DATA_DIR: dir }));
		return createLlmApi({ dataDir: dir, cfg: boot, envLlm: boot.llm });
	}

	it("模型不在快照里时，key 仍然存下来（否则刷新永远无从下手）", async () => {
		const dir = tmp();
		try {
			const api = bootedApi(dir);
			// MiniMax-M3.1-Flash 不在内置快照里（快照只有 M2.7 / M2.7-highspeed / M3）
			// ⇒ 它只能靠**联网刷新**才看得见 ⇒ 而刷新需要 key ⇒
			// 如果 save 因为「模型不认识」就把 key 一起拒了，用户就被锁死了。
			let caught: unknown;
			try {
				await api.llm.save({
					source: "catalog",
					providerId: "minimax-cn",
					model: "MiniMax-M3.1-Flash",
					apiKey: "typed-key",
				});
			} catch (e) {
				caught = e;
			}
			expect(caught, "模型不认识时，选择仍然要拒绝").toBeInstanceOf(Error);
			const problems = (caught as { problems?: { code: string; hint: string }[] }).problems;
			expect(problems?.[0]?.code).toBe("unknown_model");
			// **key 必须已经存下来**（provider 级事实，与选哪个模型无关）。
			expect(existsSync(credentialsPath(dir)), "the key must be stored").toBe(true);
			const creds = JSON.parse(readFileSync(credentialsPath(dir), "utf8")) as Record<
				string,
				{ key?: string }
			>;
			expect(creds["minimax-cn"]?.key).toBe("typed-key");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("凭据可以单独存（不需要模型）⇒ 刷新按钮能先落 key 再联网", async () => {
		const dir = tmp();
		try {
			const api = apiFor(dir);
			api.catalog.setCredential?.("minimax-cn", "typed-key");
			const creds = JSON.parse(readFileSync(credentialsPath(dir), "utf8")) as Record<
				string,
				{ key?: string }
			>;
			expect(creds["minimax-cn"]?.key).toBe("typed-key");
			// 目录里那一行的凭据状态要变成「已存」（页面上的徽章读它）。
			const providers = api.catalog.providers() as {
				id: string;
				auth?: { configured?: boolean; source?: string };
			}[];
			const mini = providers.find((p) => p.id === "minimax-cn");
			expect(mini?.auth?.configured, "the provider row must show a stored key").toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
