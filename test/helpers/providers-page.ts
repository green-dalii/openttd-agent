/**
 * Test harness — the Providers page's Alpine component, loaded for real.
 *
 * 职责: 把 `providers.js` / `providers-view.js` / `configure-view.js` 装进一个
 * 假的浏览器环境，返回**真的组件实例** + 请求日志 + toast 日志。
 * 为什么: `@click` 是 Alpine 的活，测模板等于没测；这里驱动的就是浏览器里跑的那份代码。
 *
 * 路由表: `routes` 用 `"METHOD url"`（或 url 前缀）覆盖某个请求的返回值；
 * 未命中时走默认（200 + 一个最小的 selection 形状）。
 */

import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

/** Only the surface these tests drive; avoids `any` while staying honest about it. */
export interface TestComponent {
	custom: boolean;
	providerId: string;
	model: string;
	form: { baseUrl: string; api: string; model: string; key: string };
	catalogKey: string;
	saving: boolean;
	savingKey: boolean;
	providers: Array<Record<string, unknown>>;
	/** The next-run preview the server sent (the page renders it as-is). */
	preview: Record<string, unknown> | null;
	/** The preview's rows: label → the value the server sent. */
	previewRows(): [string, string][];
	models: Array<Record<string, unknown>>;
	msg: { text: string; kind: string };
	saveReady(): boolean;
	saveHint(): string;
	canSaveKey(): boolean;
	keySaveHint(): string;
	modelSelectDisabled(): boolean;
	modelGateHint(): string;
	saveBody(): Record<string, unknown>;
	setMode(mode: string): void;
	save(): Promise<void>;
	saveKey(): Promise<void>;
	refreshModels(): Promise<void>;
	[key: string]: unknown;
}

export interface FetchCall {
	url: string;
	method: string;
	body?: string;
}

export interface ToastCall {
	msg: string;
	kind?: string;
}

export interface RouteResponse {
	ok?: boolean;
	status?: number;
	json?: unknown;
}

export interface HarnessOptions {
	/** Default status for every request (200). */
	status?: number;
	/** Default error body (`{error}`) when the request fails. */
	error?: string;
	/** Every request rejects (connection refused). */
	fetchThrows?: boolean;
	/** Per-route overrides, keyed by "METHOD url" or by url prefix. */
	routes?: Record<string, RouteResponse>;
}

/** Load the real Alpine component from providers.js. */
export function loadProvidersPage(opts: HarnessOptions = {}) {
	const fetchLog: FetchCall[] = [];
	const toasts: ToastCall[] = [];
	let registered: (() => Record<string, unknown>) | null = null;

	function routeFor(method: string, url: string): RouteResponse {
		const routes = opts.routes || {};
		const exact = `${method} ${url}`;
		if (routes[exact]) return routes[exact];
		for (const [key, value] of Object.entries(routes)) {
			const [m, ...rest] = key.split(" ");
			const path = rest.join(" ");
			if (m === method && url.startsWith(path)) return value;
		}
		return {};
	}

	const sandbox: Record<string, unknown> = {
		document: {
			getElementById: () => null,
			addEventListener: (name: string, fn: () => void) => {
				if (name === "alpine:init") fn();
			},
			querySelector: () => null,
			querySelectorAll: () => [],
			createElement: () => ({ style: {}, classList: { add: () => {} }, appendChild: () => {} }),
			body: { appendChild: () => {} },
			documentElement: {},
		},
		fetch: (url: string, init?: { method?: string; body?: unknown }) => {
			const method = String(init?.method ?? "GET").toUpperCase();
			fetchLog.push({
				url: String(url),
				method,
				...(init?.body === undefined ? {} : { body: String(init.body) }),
			});
			if (opts.fetchThrows) return Promise.reject(new Error("connection refused"));
			const route = routeFor(method, String(url));
			const status = route.status ?? opts.status ?? 200;
			const body =
				route.json !== undefined
					? route.json
					: opts.error !== undefined
						? { error: opts.error }
						: {
								selection: { source: "catalog", providerId: "deepseek", model: "m" },
								models: [],
								providers: [],
							};
			return Promise.resolve({
				ok: route.ok ?? status < 400,
				status,
				json: () => Promise.resolve(body),
			});
		},
		console,
		JSON,
		Object,
		Array,
		Number,
		String,
		Math,
		Date,
		Set,
		Map,
		Intl,
		Promise,
		Error,
		setTimeout: (fn: () => void) => {
			fn();
			return 0;
		},
		UI: {
			$: () => null,
			esc: (v: unknown) => String(v),
			toast: (msg: string, kind?: string) =>
				toasts.push({ msg: String(msg), ...(kind ? { kind } : {}) }),
			renderChrome: () => {},
			segmented: () => {},
			combobox: () => null,
			confirmDialog: () => Promise.resolve(true),
			getPref: (_k: string, d: unknown) => d,
			setPref: () => {},
			fmtInt: (v: unknown) => String(v),
			fmtTok: (v: unknown) => String(v),
			fmtMoney: (v: unknown) => `£${v}`,
			// The page's own vocabulary, looked up by id (common.js `term`).
			// The stub returns a **different** text than the fallback whenever it
			// knows the id, so a test can tell "localised by id" from "printed
			// the server's id".
			term: (id: string, fallback: string) => (id.includes("knob.") ? `zh:${id}` : fallback),
		},
	};
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	sandbox.Alpine = {
		data: (_name: string, factory: () => Record<string, unknown>) => {
			registered = factory;
		},
	};
	vm.createContext(sandbox);
	const src = readFileSync(join(PUBLIC_DIR, "assets/js/providers.js"), "utf8");
	const viewSrc = readFileSync(join(PUBLIC_DIR, "assets/js/providers-view.js"), "utf8");
	// The providers component also carries the run knobs (B2), so its view
	// module must be loaded too — otherwise the component throws on load and
	// the test would fail for a reason that has nothing to do with the save path.
	const configureSrc = readFileSync(join(PUBLIC_DIR, "assets/js/configure-view.js"), "utf8");
	vm.runInContext(viewSrc, sandbox);
	vm.runInContext(configureSrc, sandbox);
	vm.runInContext(src, sandbox);
	if (!registered) throw new Error("providers component did not register via Alpine.data");
	const make = registered as unknown as () => Record<string, unknown>;
	const component = make() as TestComponent;
	return { component, fetchLog, toasts };
}

/** A catalog provider entry as the server sends it. */
export function catalogProvider(
	id: string,
	opts: { configured?: boolean; source?: string; envVar?: string; envKeys?: string[] } = {},
): Record<string, unknown> {
	return {
		id,
		apis: ["anthropic-messages"],
		envKeys: opts.envKeys ?? [],
		modelCount: 3,
		auth: {
			configured: opts.configured ?? false,
			source: opts.source ?? (opts.configured ? "store" : "none"),
			envVar: opts.envVar ?? "",
		},
	};
}
