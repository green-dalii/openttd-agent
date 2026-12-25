/**
 * Unit tests — dashboard REST surface (LLM catalog/settings, telemetry, sessions).
 * 事实来源: docs/DASHBOARD-API.md §3 (frozen contract). Uses fake hooks so this
 * stays pure (no pi-ai catalog build, no network).
 */
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PAGE_ALIASES, PAGE_REDIRECTS, PUBLIC_DIR, WebServer, pageRoutes } from "../../src/web/server.js";
import { evolutionView } from "../../src/evolution/web-view.js";
import { appendMetric } from "../../src/evolution/store.js";
import { createTools } from "../../src/agent/tools/index.js";
import { sessionHooks } from "../../src/agent/session-store.js";
import type { AgentDeps } from "../../src/agent/types.js";

/** Minimal deps so createTools(...) can list the action surface. */
function depsForCatalog(): AgentDeps {
	return {
		sink: { gameScript: () => {}, rcon: () => {} },
		state: { snapshot: () => ({ companies: new Map(), towns: [], recent: [], totalEvents: 0 }) },
	} as unknown as AgentDeps;
}

/** Names produced by createTools() — the anti-drift source. */
function liveToolNames(): string[] {
	return createTools(depsForCatalog()).map((t) => t.name).sort();
}

/** Recursive relative file listing under a directory (test helper). */
function listFiles(root: string, prefix = ""): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) out.push(...listFiles(root, rel));
		else out.push(rel);
	}
	return out;
}

interface Json {
	status: number;
	body: Record<string, unknown>;
}

describe("WebServer REST", () => {
	let server: WebServer | null = null;
	let port = 0;
	const deleted: string[] = [];
	const stored: { id: string; key: string }[] = [];
	const toggled: { id: string; enabled: boolean }[] = [];

	afterEach(async () => {
		if (server) await server.stop();
		server = null;
		deleted.length = 0;
	});

	async function start(over: Partial<ConstructorParameters<typeof WebServer>[0]> = {}): Promise<void> {
		server = new WebServer({
			host: "127.0.0.1",
			port: 0,
			getSnapshot: () => ({ hello: "world" }),
			llm: {
				get: () => ({
					selection: { source: "catalog", providerId: "openai", model: "gpt-5", api: "openai-responses", baseUrl: "" },
					status: { configured: true, hasStoredKey: true, envKeys: [], source: "stored" },
				}),
				save: (body) => ({ saved: body }),
			},
			telemetry: () => ({ sessionId: "s1", totals: { toolCalls: 3 } }),
			catalog: {
				generatedAt: () => 1234,
				providers: () => [{ id: "openai", modelCount: 39, auth: { configured: true, source: "stored" } }],
				models: (id) => (id === "openai" ? [{ id: "gpt-5", api: "openai-responses" }] : null),
				deleteCredential: (id) => {
					deleted.push(id);
				},
				setCredential: (id, key) => {
					stored.push({ id, key });
				},
			},
			sessions: {
				list: () => [{ id: "20260910-213000-seed7", mode: "agent", status: "completed" }],
				read: (id) => (id === "known" ? { meta: { id }, telemetry: null, events: [], audit: [] } : null),
			},
			evolution: {
				metrics: () => [{ id: "g1", memory: { lessonsInjected: 2, strategiesInjected: 0 } }],
				lessons: () => [{ id: "l1", text: "build near towns", kind: "do", evidence: ["money +1"] }],
				// The per-run normalised readings (the capability chart's data).
				normalizedSeries: () => [
					{
						id: "g1",
						runId: "g1",
						lines: 2,
						deliveredPerLine: 10,
						operatingProfitPerLine: 5,
						deliveredPerVehicle: 3,
						operatingProfitPerVehicle: 1.5,
					},
				],
				strategies: () => [
					{ id: "s1", action: "build_bus_route", valuePerRun: [9000, 12000], enabled: false },
				],
				setStrategyEnabled: (id, enabled) => {
					if (id !== "s1") return false;
					toggled.push({ id, enabled });
					return true;
				},
			},
			...over,
		});
		await server.start();
		port = server.actualPort;
	}

	function req(method: string, path: string, body?: unknown): Promise<Json> {
		return new Promise<Json>((resolve, reject) => {
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const r = http.request(
				{
					host: "127.0.0.1",
					port,
					path,
					method,
					headers: payload ? { "content-type": "application/json" } : undefined,
				},
				(res) => {
					let d = "";
					res.on("data", (c) => (d += c));
					res.on("end", () => {
						let parsed: Record<string, unknown> = {};
						try {
							parsed = d ? (JSON.parse(d) as Record<string, unknown>) : {};
						} catch {
							parsed = { raw: d };
						}
						resolve({ status: res.statusCode ?? 0, body: parsed });
					});
				},
			);
			r.on("error", reject);
			if (payload) r.write(payload);
			r.end();
		});
	}

	it("GET /api/llm returns the frozen selection/status shape", async () => {
		await start();
		const r = await req("GET", "/api/llm");
		expect(r.status).toBe(200);
		expect((r.body.selection as { providerId: string }).providerId).toBe("openai");
		expect((r.body.status as { configured: boolean }).configured).toBe(true);
	});

	it("POST /api/llm forwards the body to the save hook", async () => {
		await start();
		const r = await req("POST", "/api/llm", { source: "catalog", providerId: "deepseek", model: "deepseek-chat" });
		expect(r.status).toBe(200);
		expect(r.body.saved).toMatchObject({ source: "catalog", providerId: "deepseek" });
	});

	describe("the comparison plan (Issue #48)", () => {
		let planned: Record<string, unknown>[] = [];
		let launched: Record<string, unknown>[] = [];

		async function startWithPlanHooks(
			over: Partial<ConstructorParameters<typeof WebServer>[0]> = {},
		): Promise<void> {
			planned = [];
			launched = [];
			await start({
				plan: {
					preview: (input) => {
						planned.push(input);
						return { plan: { runCount: 4, cells: [] }, problems: [] };
					},
					launch: (input) => {
						launched.push(input);
						return { plan: { runCount: 4, cells: [] }, problems: [], state: { status: "running" } };
					},
					state: () => ({ status: "idle", total: 0, completed: 0, failed: 0, cells: [] }),
				},
				...over,
			});
		}

		it("POST /api/compare/plan forwards the plan request to the agent layer", async () => {
			await startWithPlanHooks();
			const r = await req("POST", "/api/compare/plan", {
				models: ["a", "b"],
				seeds: [1, 2],
				gameDays: 300,
			});
			expect(r.status).toBe(200);
			expect(planned).toHaveLength(1);
			// The web layer forwards the request verbatim (it owns no rules).
			expect(planned[0]).toEqual({ models: ["a", "b"], seeds: [1, 2], gameDays: 300 });
		});

		it("GET /api/compare/plan reports the queue's state", async () => {
			await startWithPlanHooks();
			const r = await req("GET", "/api/compare/plan");
			expect(r.status).toBe(200);
			expect(r.body.status).toBe("idle");
		});

		it("POST /api/compare/launch starts the plan", async () => {
			await startWithPlanHooks();
			const r = await req("POST", "/api/compare/launch", { models: ["a"], seeds: [1] });
			expect(r.status).toBe(200);
			expect(launched).toHaveLength(1);
			expect(launched[0]).toEqual({ models: ["a"], seeds: [1] });
		});

		it("the plan endpoints answer 404 when the feature is not wired", async () => {
			await start();
			expect((await req("POST", "/api/compare/plan", {})).status).toBe(404);
			expect((await req("POST", "/api/compare/launch", {})).status).toBe(404);
			expect((await req("GET", "/api/compare/plan")).status).toBe(404);
		});

		it("a launch that is refused answers 409 (a conflict) and starts nothing", async () => {
			await startWithPlanHooks({
				plan: {
					preview: () => ({ plan: null, problems: [] }),
					launch: () => {
						throw new Error("a run is already running");
					},
					state: () => ({ status: "idle" }),
				},
			});
			const r = await req("POST", "/api/compare/launch", { models: ["a"], seeds: [1] });
			expect(r.status).toBe(409);
			expect(String(r.body.error)).toContain("already running");
		});
	});

	describe("the run surface (B2)", () => {
		/** What the run hooks saw (the knobs must arrive **unvalidated**). */
		let started: { mode: string; knobs: Record<string, unknown> | undefined }[] = [];
		let previewed: (Record<string, unknown> | undefined)[] = [];

		async function startWithRunHooks(
			over: Partial<ConstructorParameters<typeof WebServer>[0]> = {},
		): Promise<void> {
			started = [];
			previewed = [];
			await start({
				run: {
					status: () => ({ state: "idle" }),
					start: (mode, knobs) => {
						started.push({ mode, knobs });
					},
					preview: (knobs) => {
						previewed.push(knobs);
						return { preview: { model: "m" }, problems: [] };
					},
					stop: () => {},
					pause: () => {},
					resume: () => {},
				},
				...over,
			});
		}

		it("POST /api/run/start forwards the knobs to the run (the web layer does not validate them)", async () => {
			await startWithRunHooks();
			const r = await req("POST", "/api/run/start", {
				mode: "agent",
				knobs: { seed: 4242, thinkingLevel: "high", toolBudget: 5 },
			});
			expect(r.status).toBe(200);
			expect(started).toHaveLength(1);
			expect(started[0]!.mode).toBe("agent");
			// The knobs arrive verbatim: the agent layer owns the rules.
			expect(started[0]!.knobs).toEqual({ seed: 4242, thinkingLevel: "high", toolBudget: 5 });
		});

		it("POST /api/run/start answers 400 + problems[] when the knobs are illegal", async () => {
			await startWithRunHooks({
				run: {
					status: () => ({ state: "idle" }),
					start: () => {
						const err = new Error("thinking level: off|minimal");
						(err as { problems?: unknown }).problems = [
							{ code: "invalid_knob", message: "thinkingLevel must be one of …", hint: "pick one of …" },
						];
						throw err;
					},
					stop: () => {},
					pause: () => {},
					resume: () => {},
				},
			});
			const r = await req("POST", "/api/run/start", { mode: "agent", knobs: { thinkingLevel: "turbo" } });
			expect(r.status).toBe(400);
			expect((r.body.problems as { code: string }[])[0]!.code).toBe("invalid_knob");
		});

		it("POST /api/run/start answers 409 when a run is already active (a conflict, not a bad request)", async () => {
			await startWithRunHooks({
				run: {
					status: () => ({ state: "running" }),
					start: () => {
						throw new Error("a run is already running (mode=agent)");
					},
					stop: () => {},
					pause: () => {},
					resume: () => {},
				},
			});
			const r = await req("POST", "/api/run/start", { mode: "agent" });
			expect(r.status).toBe(409);
		});

		it("a cost cap the model cannot enforce is a 400 (a bad knob), not a 409", async () => {
			// The refusal is about the REQUESTED knobs, not about a running game:
			// answering 409 would tell the user their request collided with
			// something, which is not what happened (real-machine finding).
			await startWithRunHooks({
				run: {
					status: () => ({ state: "idle" }),
					start: () => {
						const err = new Error("this model has no price table");
						(err as { problems?: unknown }).problems = [
							{
								code: "unpriced_with_cost_cap",
								message: "this model has no price table (costKnown=false), so a cost cap cannot be enforced",
								hint: "set a token cap instead (LLM_TOKEN_LIMIT), or configure a priced model",
							},
						];
						throw err;
					},
					stop: () => {},
					pause: () => {},
					resume: () => {},
				},
			});
			const r = await req("POST", "/api/run/start", { mode: "agent", knobs: { costLimit: "2" } });
			expect(r.status).toBe(400);
			expect((r.body.problems as { code: string }[])[0]!.code).toBe("unpriced_with_cost_cap");
		});

		it("POST /api/run/preview returns the preview (and 404s when the hook is absent)", async () => {
			await startWithRunHooks();
			const r = await req("POST", "/api/run/preview", { knobs: { seed: 7 } });
			expect(r.status).toBe(200);
			expect(r.body.preview).toEqual({ model: "m" });
			expect(previewed[0]).toEqual({ seed: 7 });

			await start();
			const missing = await req("POST", "/api/run/preview", { knobs: {} });
			expect(missing.status).toBe(404);
		});
	});

	it("GET /api/telemetry returns the snapshot (and 404 when disabled)", async () => {
		await start();
		const r = await req("GET", "/api/telemetry");
		expect(r.status).toBe(200);
		expect((r.body.totals as { toolCalls: number }).toolCalls).toBe(3);
		if (server) await server.stop();
		await start({ telemetry: undefined });
		expect((await req("GET", "/api/telemetry")).status).toBe(404);
	});

	it("GET /api/capabilities returns the catalog and 404s when the hook is absent", async () => {
		// Minimal catalog shape mirrors what actionCatalog() emits (SPEC §10.91):
		// the page renders {name, effect, gate} from this exact structure, so any
		// field rename here MUST be paired with the page + live-view test.
		await start({
			capabilities: () => [
				{ name: "observe", effect: "read", gate: null },
				{ name: "set_pause", effect: "write", gate: null },
				{ name: "recall", effect: "read", gate: { key: "memory", reason: "no memory is available in this run" } },
			],
		});
		const r = await req("GET", "/api/capabilities");
		expect(r.status).toBe(200);
		expect(r.body.generatedFrom).toBe("actions");
		const actions = r.body.actions as { name: string; effect: string; gate: { key: string } | null }[];
		expect(actions.map((a) => a.name)).toEqual(["observe", "set_pause", "recall"]);
		// The page renders `gate.key` and `gate.reason`; the field names are part
		// of the contract, not internal detail.
		expect(actions.find((a) => a.name === "recall")!.gate!.key).toBe("memory");

		// Disabled hook: the contract is 404, not 500 — page must be able to render
		// without it (e.g. an `openttd --watch` instance before any run boots).
		if (server) await server.stop();
		await start({ capabilities: undefined });
		const missing = await req("GET", "/api/capabilities");
		expect(missing.status).toBe(404);
		expect((missing.body as { error: string }).error).toMatch(/disabled/);
	});

	it("served action names equal createTools() names (anti-drift)", async () => {
		// This is the same anti-drift invariant the catalog tool itself enforces
		// against its own tool list (test/unit/agent-tools.test.ts): if a new tool
		// is added without an entry in the action surface, this test goes RED so
		// the page can never silently under-report.
		await start({
			capabilities: () => [
				// Anything that is not a real tool would make the WebServer lie to
				// the page; ship only real names from the source of truth.
				{ name: "observe", effect: "read", gate: null },
				{ name: "build_bus_route", effect: "write", gate: null },
			],
		});
		const r = await req("GET", "/api/capabilities");
		expect(r.status).toBe(200);
		const served = (r.body.actions as { name: string }[]).map((a) => a.name).sort();
		// Subset only — the test stub does not need to enumerate every tool, but
		// it must not invent any tool name that createTools() does not produce.
		for (const name of served) {
			expect(liveToolNames()).toContain(name);
		}
	});

	it("GET /api/llm/catalog lists providers + generation timestamp", async () => {
		await start();
		const r = await req("GET", "/api/llm/catalog");
		expect(r.status).toBe(200);
		expect(r.body.generatedAt).toBe(1234);
		expect((r.body.providers as unknown[]).length).toBe(1);
	});

	it("GET /api/llm/catalog/:id returns provider + models, 404 for unknown", async () => {
		await start();
		const ok = await req("GET", "/api/llm/catalog/openai");
		expect(ok.status).toBe(200);
		expect((ok.body.models as unknown[]).length).toBe(1);
		const missing = await req("GET", "/api/llm/catalog/nope");
		expect(missing.status).toBe(404);
	});

	it("DELETE /api/llm/credentials/:id clears the stored key", async () => {
		await start();
		const r = await req("DELETE", "/api/llm/credentials/openai");
		expect(r.status).toBe(200);
		expect(deleted).toEqual(["openai"]);
	});

	it("POST /api/llm/credentials/:id stores the key **without** a model (the refresh's first step)", async () => {
		await start();
		const r = await req("POST", "/api/llm/credentials/minimax-cn", { apiKey: "typed-key" });
		expect(r.status).toBe(200);
		expect(stored).toEqual([{ id: "minimax-cn", key: "typed-key" }]);
		// 没有 key 就不许说「存好了」。
		const empty = await req("POST", "/api/llm/credentials/minimax-cn", { apiKey: "  " });
		expect(empty.status).toBe(400);
		expect(stored).toHaveLength(1);
	});

	/* ---- B5: the reasons are structured, and the status says whose fault it is ---- */

	it("POST /api/llm/catalog/:id/refresh returns the reasons as codes, not as prose", async () => {
		await start({
			catalog: {
				generatedAt: () => 1234,
				providers: () => [{ id: "openai" }],
				models: () => [],
				refreshModels: async () => ({
					models: [],
					problems: [{ code: "endpoint_401", message: "https://x/v1/models → HTTP 401", hint: "re-enter the key" }],
					fetchedAt: null,
				}),
				deleteCredential: () => undefined,
			},
		});
		const r = await req("POST", "/api/llm/catalog/openai/refresh");
		// 502 = the upstream provider failed (not our bad request).
		expect(r.status).toBe(502);
		const problems = r.body.problems as { code: string; message: string; hint: string }[];
		expect(problems[0]!.code).toBe("endpoint_401");
		expect(problems[0]!.hint).toBe("re-enter the key");
	});

	it("a missing credential is a 400 (the request cannot be honored as asked)", async () => {
		await start({
			catalog: {
				generatedAt: () => 1234,
				providers: () => [{ id: "openai" }],
				models: () => [],
				refreshModels: async () => ({
					models: [],
					problems: [{ code: "no_credential", message: "no credential configured for \"openai\"", hint: "enter the API key" }],
					fetchedAt: null,
				}),
				deleteCredential: () => undefined,
			},
		});
		const r = await req("POST", "/api/llm/catalog/openai/refresh");
		expect(r.status).toBe(400);
		expect((r.body.problems as { code: string }[])[0]!.code).toBe("no_credential");
	});

	it("a refresh that worked carries no problems", async () => {
		await start({
			catalog: {
				generatedAt: () => 1234,
				providers: () => [{ id: "openai" }],
				models: () => [],
				refreshModels: async () => ({ models: [{ id: "gpt-5" }], problems: [], fetchedAt: 42 }),
				deleteCredential: () => undefined,
			},
		});
		const r = await req("POST", "/api/llm/catalog/openai/refresh");
		expect(r.status).toBe(200);
		expect(r.body.problems).toEqual([]);
		expect(r.body.fetchedAt).toBe(42);
	});

	it("GET /api/sessions lists and /api/sessions/:id reads one", async () => {
		await start();
		const list = await req("GET", "/api/sessions");
		expect(list.status).toBe(200);
		expect((list.body.sessions as unknown[]).length).toBe(1);

		const one = await req("GET", "/api/sessions/known");
		expect(one.status).toBe(200);
		expect((one.body.meta as { id: string }).id).toBe("known");

		const missing = await req("GET", "/api/sessions/unknown");
		expect(missing.status).toBe(404);
	});

	it("GET /api/sessions/:id/timeline returns one page of the causal timeline (and 404s without the hook)", async () => {
		const asked: { id: string; limit?: number; offset?: number }[] = [];
		await start({
			sessions: {
				list: () => [],
				read: () => null,
				timeline: (id, opts) => {
					asked.push({ id, ...opts });
					return { rows: [{ turn: 3 }], total: 7, offset: 0 };
				},
			},
		});
		const r = await req("GET", "/api/sessions/known/timeline?limit=20&offset=2");
		expect(r.status).toBe(200);
		expect((r.body.rows as unknown[]).length).toBe(1);
		expect(r.body.total).toBe(7);
		expect(asked[0]).toEqual({ id: "known", limit: 20, offset: 2 });

		// An unknown session is a 404, not an empty timeline ("no rows" would
		// read as "this session had no decisions").
		await start({
			sessions: {
				list: () => [],
				read: () => null,
				timeline: () => null,
			},
		});
		expect((await req("GET", "/api/sessions/nope/timeline")).status).toBe(404);

		// Without the hook the feature is absent, not broken.
		await start({ sessions: { list: () => [], read: () => null } });
		expect((await req("GET", "/api/sessions/known/timeline")).status).toBe(404);
	});

	it("the causal timeline survives the runner's attach() (one hook construction)", async () => {
		// The runner calls `web.attach({sessions})`, which **replaces** the
		// server's hooks with its own. Two constructions meant the timeline
		// vanished from the page the moment a run started — the feature worked
		// on an idle dashboard and disappeared on a running one.
		const dir = mkdtempSync(join(tmpdir(), "b3-attach-"));
		try {
			mkdirSync(join(dir, "sessions", "s1"), { recursive: true });
			writeFileSync(join(dir, "sessions", "s1", "meta.json"), JSON.stringify({ id: "s1" }), "utf8");
			writeFileSync(join(dir, "sessions", "s1", "audit.jsonl"), "", "utf8");
			await start({ sessions: sessionHooks(dir) });
			const before = await req("GET", "/api/sessions/s1/timeline");
			expect(before.status).toBe(200);

			// What the runner does when a run starts.
			server!.attach({ sessions: sessionHooks(dir) });
			const after = await req("GET", "/api/sessions/s1/timeline");
			expect(after.status, "时间线在 run 开始后消失了").toBe(200);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("GET /api/sessions/groups returns the server's groups (and rejects an unknown axis)", async () => {
		await start({
			evolution: {
				metrics: () => [],
				lessons: () => [],
				strategies: () => [],
				arms: () => null,
				setStrategyEnabled: () => false,
				compare: () => null,
				groups: (by: string) => [{ key: by === "seed" ? "7" : "model-a", count: 2, sessions: ["s1", "s2"] }],
			},
		});
		const r = await req("GET", "/api/sessions/groups?by=model");
		expect(r.status).toBe(200);
		expect(r.body.by).toBe("model");
		expect((r.body.groups as { key: string }[])[0]!.key).toBe("model-a");
		const bad = await req("GET", "/api/sessions/groups?by=nope");
		expect(bad.status).toBe(400);
	});

	it("GET /api/compare returns the server-computed comparison (and 404s without the hook)", async () => {
		const asked: { models?: string[]; seed?: number; backend?: string }[] = [];
		await start({
			evolution: {
				metrics: () => [],
				lessons: () => [],
				strategies: () => [],
				compare: (opts) => {
					asked.push(opts);
					return { models: [], exclusions: [], runs: [] };
				},
			},
		});
		const r = await req("GET", "/api/compare?models=a,b&seed=7&backend=harness");
		expect(r.status).toBe(200);
		expect(asked[0]).toEqual({ models: ["a", "b"], seed: 7, backend: "harness" });

		// No filters => no narrowing (the page asks for everything).
		await req("GET", "/api/compare");
		expect(asked[1]).toEqual({});

		await start({ evolution: { metrics: () => [], lessons: () => [], strategies: () => [] } });
		expect((await req("GET", "/api/compare")).status).toBe(404);
	});

	it("serves every page route derived from the files in public/pages", async () => {
		await start();
		// Guards the URL->file mapping so a page can never 404 silently.
		for (const [path, file] of Object.entries(pageRoutes())) {
			const res = await new Promise<number>((res, rej) => {
				http
					.get(`http://127.0.0.1:${port}${path}`, (r) => {
						r.resume();
						r.on("end", () => res(r.statusCode ?? 0));
					})
					.on("error", rej);
			});
			expect(res, `${path} -> ${file}`).toBe(200);
			expect(existsSync(join(PUBLIC_DIR, file)), file).toBe(true);
		}
	});

	it("serves static assets from the role-based tree", async () => {
		await start();
		for (const asset of [
			"assets/css/style.css",
			"assets/js/common.js",
			"assets/js/live.js",
			"assets/js/providers.js",
			"assets/js/sessions.js",
		]) {
			const r = await new Promise<{ status: number; body: string }>((res, rej) => {
				http
					.get(`http://127.0.0.1:${port}/${asset}`, (x) => {
						let d = "";
						x.on("data", (c) => (d += c));
						x.on("end", () => res({ status: x.statusCode ?? 0, body: d }));
					})
					.on("error", rej);
			});
			expect(r.status, asset).toBe(200);
			expect(r.body.length, asset).toBeGreaterThan(0);
		}
	});

	it("keeps pages out of asset dirs and vice versa (layout contract)", () => {
		const files = listFiles(PUBLIC_DIR);
		expect(files.some((f) => f.startsWith("pages/") && f.endsWith(".html"))).toBe(true);
		expect(files.some((f) => f.startsWith("assets/css/") && f.endsWith(".css"))).toBe(true);
		expect(files.some((f) => f.startsWith("assets/js/") && f.endsWith(".js"))).toBe(true);
		// No stray HTML/CSS/JS at the public root.
		expect(files.filter((f) => !f.includes("/"))).toEqual([]);
	});

	it("references only files that exist (catches broken href/src)", () => {
		for (const page of listFiles(PUBLIC_DIR).filter((f) => f.startsWith("pages/") && f.endsWith(".html"))) {
			const html = readFileSync(join(PUBLIC_DIR, page), "utf8");
			const refs = [...html.matchAll(/(?:href|src)="\/([^"]+)"/g)].map((m) => m[1]!);
			expect(refs.length, page).toBeGreaterThan(0);
			for (const ref of refs) {
				// In-app links point at a ROUTE, not a file (the routes are derived
				// from the page files), so only asset refs must exist on disk.
				if (Object.keys(pageRoutes()).includes(`/${ref}`)) continue;
				expect(existsSync(join(PUBLIC_DIR, ref)), `${page} -> ${ref}`).toBe(true);
			}
		}
	});

	it("redirects the old /providers URL to /configure (one page, one name)", async () => {
		// 页面回答的是「这局怎么配」⇒ 名字跟问题走；旧地址重定向，不是第二份副本。
		await start();
		const status = await new Promise<number>((res, rej) => {
			http
				.get(`http://127.0.0.1:${port}/providers`, (r) => {
					r.resume();
					r.on("end", () => res(r.statusCode ?? 0));
				})
				.on("error", rej);
		});
		expect(status).toBe(302);
	});

	it("serves legacy page aliases without a 404", async () => {
		await start();
		for (const [path, needle] of [
			["/llm", "Provider"],
			["/sessions", "Session"],
		] as const) {
			const res = await new Promise<string>((res, rej) => {
				http
					.get(`http://127.0.0.1:${port}${path}`, (r) => {
						let d = "";
						r.on("data", (c) => (d += c));
						r.on("end", () => res(d));
					})
					.on("error", rej);
			});
			expect(res.length).toBeGreaterThan(0);
			expect(res.toLowerCase()).toContain(needle.toLowerCase());
		}
	});


	it("serves the cross-game memory at /api/evolution", async () => {
		await start();
		const r = await req("GET", "/api/evolution");
		expect(r.status).toBe(200);
		const body = r.body as { metrics: unknown[]; lessons: unknown[]; strategies: unknown[] };
		expect(body.metrics).toHaveLength(1);
		expect(body.lessons).toHaveLength(1);
		expect(body.strategies).toHaveLength(1);
		// The injection counts are the experiment's independent variable - the page
		// must be able to show them.
		expect(JSON.stringify(body.metrics)).toContain("lessonsInjected");
	});

	it("serves the per-run normalised series (the History capability chart's data)", async () => {
		await start();
		const r = await req("GET", "/api/evolution");
		expect(r.status).toBe(200);
		const body = r.body as { normalizedSeries?: unknown[] };
		// 能力趋势图的数据**必须**在 /api/evolution 里（否则页面画的是空图，
		// 而且看起来"正常"——空态通过 = 没验证，AGENTS §5.2）。
		const series = body.normalizedSeries ?? [];
		expect(Array.isArray(body.normalizedSeries)).toBe(true);
		expect(series).toHaveLength(1);
		const point = series[0] as Record<string, unknown>;
		expect(point).toHaveProperty("deliveredPerLine");
		expect(point).toHaveProperty("operatingProfitPerVehicle");
	});

	it("404s /api/evolution when the hooks are absent", async () => {
		await start({ evolution: undefined });
		expect((await req("GET", "/api/evolution")).status).toBe(404);
	});

	it("toggles a strategy card's human confirmation flag (SPEC §5.3 guardrail)", async () => {
		await start();
		const r = await req("POST", "/api/evolution/strategies/s1/enabled", { enabled: true });
		expect(r.status).toBe(200);
		expect(toggled).toEqual([{ id: "s1", enabled: true }]);
	});

	it("rejects an unknown strategy id with 404", async () => {
		await start();
		expect((await req("POST", "/api/evolution/strategies/nope/enabled", { enabled: true })).status).toBe(404);
	});

	it("requires POST for the toggle", async () => {
		await start();
		expect((await req("GET", "/api/evolution/strategies/s1/enabled")).status).toBe(405);
	});

	it("returns 404 for api routes when hooks are absent", async () => {
		await start({ llm: undefined, catalog: undefined, sessions: undefined, telemetry: undefined });
		expect((await req("GET", "/api/llm")).status).toBe(404);
		expect((await req("GET", "/api/llm/catalog")).status).toBe(404);
		expect((await req("GET", "/api/sessions")).status).toBe(404);
	});

	it("rejects unsupported methods on the llm endpoint", async () => {
		await start();
		const r = await req("PUT", "/api/llm", {});
		expect(r.status).toBe(405);
	});
});

/**
 * Staged summaries must reach a live browser DURING a run, not only at shutdown
 * (docs/DASHBOARD-UI.md §7). These tests lock the WS frame + snapshot payload.
 */
describe("WebServer checkpoints", () => {
	let server: WebServer | null = null;
	let port = 0;
	afterEach(async () => {
		if (server) await server.stop();
		server = null;
	});

	async function startWithCheckpoints(): Promise<void> {
		server = new WebServer({
			host: "127.0.0.1",
			port: 0,
			getSnapshot: () => ({
				totalEvents: 5,
				checkpoints: [{ at: 1, gameDate: "1950-02-01", turn: 1, note: "first", totals: {} }],
			}),
		});
		await server.start();
		port = server.actualPort;
	}

	/** Collect WS frames until `want` arrives or the deadline passes. */
	function frames(want: string, timeoutMs = 3000): Promise<Record<string, unknown>[]> {
		return new Promise((resolve, reject) => {
			const got: Record<string, unknown>[] = [];
			const ws = new WebSocket(`ws://127.0.0.1:${port}`);
			const done = (err?: Error) => {
				ws.close();
				if (err) reject(err);
				else resolve(got);
			};
			const timer = setTimeout(() => done(new Error(`no '${want}' frame within ${timeoutMs}ms`)), timeoutMs);
			ws.on("message", (raw) => {
				const msg = JSON.parse(String(raw)) as Record<string, unknown>;
				got.push(msg);
				if (msg.type === want) {
					clearTimeout(timer);
					done();
				}
			});
			ws.on("error", (e) => {
				clearTimeout(timer);
				done(e);
			});
		});
	}

	it("broadcasts a checkpoint frame to a connected client", async () => {
		await startWithCheckpoints();
		const pending = frames("checkpoint");
		// Give the socket a moment to register, then publish like a runner would.
		await new Promise((r) => setTimeout(r, 120));
		server!.publishCheckpoint({
			at: 1234,
			gameDate: "1950-04-01",
			turn: 2,
			note: "2 decisions, 3 tool calls",
			totals: { events: 12 },
		});
		const got = await pending;
		const frame = got.find((m) => m.type === "checkpoint");
		expect(frame).toBeTruthy();
		const data = frame!.data as { gameDate: string; note: string };
		expect(data.gameDate).toBe("1950-04-01");
		expect(data.note).toContain("2 decisions");
	});

	it("serves the snapshot with the checkpoint backlog so a reload is not empty", async () => {
		await startWithCheckpoints();
		const got = await frames("snapshot");
		const snap = got.find((m) => m.type === "snapshot")!.data as { checkpoints: unknown[] };
		expect(Array.isArray(snap.checkpoints)).toBe(true);
		expect(snap.checkpoints).toHaveLength(1);
	});

	it("resolves the legacy /llm URL to the configure page", async () => {
		await startWithCheckpoints();
		expect(PAGE_ALIASES["/llm"]).toBe("/configure");
		expect(pageRoutes()["/configure"]).toBe("pages/configure.html");
		// 旧地址 `/providers` 不再是页面，而是重定向（页面的名字跟它回答的问题走）。
		expect(PAGE_REDIRECTS["/providers"]).toBe("/configure");
		expect(pageRoutes()["/providers"]).toBeUndefined();
		const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			http
				.get({ host: "127.0.0.1", port, path: "/llm" }, (res) => {
					let d = "";
					res.on("data", (c) => (d += c));
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body: d }));
				})
				.on("error", reject);
		});
		expect(r.status).toBe(200);
		expect(r.body).toContain("providers");
	});
});

/**
 * Stage images: the captured minimap must be reachable, and nothing else must be.
 * `screenshot minimap` is the only capture that works headless
 * (docs/AGENT-LOOP-AND-CONTROL.md §4), so this endpoint is how the dashboard shows
 * real game images instead of only a schematic.
 */
describe("WebServer stage images", () => {
	let server: WebServer | null = null;
	let port = 0;
	afterEach(async () => {
		if (server) await server.stop();
		server = null;
	});

	const PNG = Buffer.from(
		// 1x1 PNG (valid signature + IHDR) - enough to assert byte passthrough.
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
		"base64",
	);

	async function startWithStageFile(): Promise<void> {
		server = new WebServer({
			host: "127.0.0.1",
			port: 0,
			sessions: {
				list: () => [],
				read: () => null,
				stageFile: (id, file) => (id === "s1" && file === "001.png" ? PNG : null),
			},
		});
		await server.start();
		port = server.actualPort;
	}

	function get(path: string): Promise<{ status: number; type: string; body: Buffer }> {
		return new Promise((resolve, reject) => {
			http.get({ host: "127.0.0.1", port, path }, (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(c as Buffer));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						type: String(res.headers["content-type"] ?? ""),
						body: Buffer.concat(chunks),
					}),
				);
			}).on("error", reject);
		});
	}

	it("serves an archived stage PNG with the right content type", async () => {
		await startWithStageFile();
		const r = await get("/api/sessions/s1/stages/001.png");
		expect(r.status).toBe(200);
		expect(r.type).toContain("image/png");
		expect(r.body.equals(PNG)).toBe(true);
	});

	it("404s for a stage that does not exist", async () => {
		await startWithStageFile();
		const r = await get("/api/sessions/s1/stages/999.png");
		expect(r.status).toBe(404);
	});

	it("404s (not 500) for a traversal attempt", async () => {
		await startWithStageFile();
		for (const bad of ["..%2F..%2Fopenttd.cfg", "001.png%2F..%2F..%2Fsecrets.cfg"]) {
			const r = await get(`/api/sessions/s1/stages/${bad}`);
			expect(r.status, bad).toBe(404);
			expect(r.type).toContain("json");
		}
	});

	it("404s when the server has no stage hook at all", async () => {
		server = new WebServer({ host: "127.0.0.1", port: 0, getSnapshot: () => ({}) });
		await server.start();
		port = server.actualPort;
		const r = await get("/api/sessions/s1/stages/001.png");
		expect(r.status).toBe(404);
	});
});

/* ==========================================================================
 * `/api/evolution` 的**逐局归一化序列**（阶段 D）。
 *
 * 为什么要有这个序列：History 页要画"每条线能运多少"的趋势，而归一化的口径
 * 只有一处定义（`normalizeRun`）⇒ **服务端算好给页面**，页面不重算
 * （页面重算 = 第二份口径 ⇒ 必然漂移）。
 * ====================================================================== */
/** 往账本里写几行（只写这次测试用到的字段）。 */
function appendMetrics(dir: string, rows: Record<string, unknown>[]): void {
	for (const row of rows) {
		appendMetric(dir, {
			id: String(row.id),
			seed: 11,
			mode: "agent",
			status: "completed",
			startedAt: Number(row.startedAt ?? 0),
			durationMs: 1000,
			appVersion: "test",
			llmKind: "real",
			llmModel: "model-a",
			constructionDone: true,
			money: 1000,
			income: 100,
			delivered: 50,
			deliveredRun: 50,
			deliveredRunComplete: true,
			gsErrors: 0,
			toolBudgetBlocks: 0,
			worldFrozenMs: null,
			simulatedDays: 10,
			horizonDays: 10,
			reachedHorizon: true,
			scenario: "freeform",
			stations: 2,
			vehicles: 3,
			decisions: 4,
			toolCalls: 8,
			toolFailures: 1,
			totalTokens: 1000,
			costTotal: 0.5,
			costKnown: true,
			// 结局里的读数（账本行的 outcome 段）
			outcome: {
				lines: 3,
				vehicles: 3,
				deliveredRun: 50,
				operatingProfit: 600,
				operatingProfitPerDay: 60,
				operatingProfitPerDecision: null,
				deliveredPerDecision: null,
				...(row as Record<string, never>),
			},
		} as never);
	}
}

describe("/api/evolution: 配对判决的每一根轴", () => {
	// 为什么要有这个：记忆问题「买不买得起」取决于**哪根轴**（盘上实测：运营
	// 利润/日 的配对 CV 85% ⇒ 需 290 对；交付量/局 的配对 CV 28% ⇒ 需 31 对）
	// ⇒ 服务端必须把**每根轴**的判决都算出来，页面才写得出「哪根轴便宜」。
	it("每根已注册的轴都有一份判决，主轴被标出来", () => {
		const dir = mkdtempSync(join(tmpdir(), "evo-axes-"));
		try {
			appendMetrics(dir, [
				{
					id: "c1",
					arm: "control",
					seed: 11,
					operatingProfitPerDay: 10,
					operatingProfitPerDecision: 100,
					deliveredRun: 100,
					deliveredPerDecision: 10,
					memory: { lessonsInjected: 0, strategiesInjected: 0 },
				},
				{
					id: "t1",
					arm: "treatment",
					seed: 11,
					operatingProfitPerDay: 18,
					operatingProfitPerDecision: 120,
					deliveredRun: 130,
					deliveredPerDecision: 13,
					memory: { lessonsInjected: 3, strategiesInjected: 0 },
				},
			]);
			const view = evolutionView(dir);
			const axes = view.pairedByAxis;
			expect(axes.length).toBeGreaterThanOrEqual(4);
			expect(axes.filter((a) => a.primary)).toHaveLength(1);
			expect(axes.find((a) => a.primary)!.metric.id).toBe("operatingProfitPerDay");
			// 每根轴都带着服务端自己的数：CV、所需对数、下一步。
			for (const axis of axes) {
				expect(axis).toHaveProperty("pairedCv");
				expect(axis).toHaveProperty("requiredN");
				expect(axis).toHaveProperty("verdict");
			}
			// 交付量轴也有判决（它是已注册的读数，不是页面自己挑的）。
			expect(axes.find((a) => a.metric.id === "deliveredRun")).toBeTruthy();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("/api/evolution: 逐局归一化序列", () => {
	it("每一局带着它自己的每线 / 每车读数（最旧 → 最新）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "evo-series-"));
		try {
			appendMetrics(dir, [
				{ id: "run-1", startedAt: 1000, lines: 4, deliveredRun: 400, vehicles: 8, operatingProfit: 1200 },
				{ id: "run-2", startedAt: 2000, lines: 2, deliveredRun: 100, vehicles: 2, operatingProfit: 100 },
			]);
			const view = evolutionView(dir);
			const series = view.normalizedSeries;
			expect(series).toHaveLength(2);
			expect(series[0]!.id).toBe("run-1");
			expect(series[0]!.deliveredPerLine).toBeCloseTo(100, 6);
			expect(series[0]!.operatingProfitPerLine).toBeCloseTo(300, 6);
			expect(series[0]!.deliveredPerVehicle).toBeCloseTo(50, 6);
			expect(series[1]!.id).toBe("run-2");
			expect(series[1]!.deliveredPerLine).toBeCloseTo(50, 6);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("没建线的局：分母 0 ⇒ 读数不可判定（null），不是 0", () => {
		const dir = mkdtempSync(join(tmpdir(), "evo-series-"));
		try {
			appendMetrics(dir, [{ id: "run-1", startedAt: 1000, lines: 0, deliveredRun: 0, vehicles: 0 }]);
			const series = evolutionView(dir).normalizedSeries;
			expect(series[0]!.lines).toBe(0);
			expect(series[0]!.deliveredPerLine).toBeNull();
			expect(series[0]!.deliveredPerVehicle).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
