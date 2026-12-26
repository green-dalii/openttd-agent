/* eslint-disable no-console -- the 404 page is also reported to the operator's terminal */
/**
 * WebServer — HTTP static + WebSocket relay for the live dashboard.
 *
 * 职责: 提供原生仪表盘静态资源 (web/public) + WS 通道。Runner 把 WorldState
 *   快照与增量事件经 `publish` 推给浏览器; 浏览器请求 `snapshot` 时回全量。
 * 技术: node:http + ws 包 (SPEC §6.2 允许的最小依赖)。
 * 禁止: 持有游戏状态 (只转发); 不透传非必要控制指令 (v0.1 只读仪表盘)。
 */

import http from "node:http";
import { promises as fs, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { stringifyJson } from "../util/json.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.resolve(__dirname, "public");

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
};

export type WireMessage =
	| { type: "snapshot"; data: unknown }
	| { type: "event"; data: unknown }
	| { type: "telemetry"; data: unknown }
	| { type: "step"; data: unknown }
	| { type: "checkpoint"; data: unknown }
	| { type: "run"; data: unknown }
	| { type: "stage"; data: unknown }
	| { type: "stageImage"; data: unknown };

/** Provider catalog access (docs/DASHBOARD-API.md §3.1). */export interface CatalogHooks {
	/** Catalog generation timestamp (ms) or null. */
	generatedAt: () => number | null;
	/** Providers annotated with credential status (sync: file + env reads only). */
	providers: () => unknown[];
	/** Models for one provider (snapshot + persisted live overlay), or null when unknown. */
	models: (providerId: string) => unknown | null;
	/**
	 * Ask the provider for its current model list and merge it in (P5).
	 * Never throws: returns `{models, error, fetchedAt}` where `error` explains
	 * why the list could not be refreshed.
	 */
	refreshModels?: (
		providerId: string,
		opts: { force?: boolean },
	) => Promise<{ models: unknown[]; problems: unknown[]; fetchedAt: number | null }>;
	/** Forget a stored credential (logout). */
	deleteCredential: (providerId: string) => void;
	/**
	 * Store a key **without** a model selection (the Providers page's refresh
	 * button does this first: an unauthenticated refresh is skipped by the
	 * provider layer, and the model the user wants may only show up *after* the
	 * refresh).
	 */
	setCredential?: (providerId: string, apiKey: string) => void;
}

/** Session history access (docs/DASHBOARD-API.md §3.3). */
export interface SessionHooks {
	list: () => unknown[];
	read: (id: string, limit?: number) => unknown | null;
	/** Raw bytes of an archived stage image (e.g. "001.png"), or null. */
	stageFile?: (id: string, file: string) => Buffer | null;
	/**
	 * One page of the session's causal timeline (B3).
	 *
	 * The web layer does NOT build it: the timeline's rules (which tools
	 * belong to which decision, what counts as the effect) are the agent
	 * layer's. Here it is only forwarded.
	 */
	timeline?: (id: string, opts: { limit?: number; offset?: number }) => unknown | null;
}

/**
 * Cross-game memory access (SPEC §6.1 view 4, docs/EVOLUTION.md).
 *
 * Read-only by construction: the page browses lessons/strategies and can toggle
 * injection confirmation, but the engine itself cannot write through the web API.
 */
export interface EvolutionHooks {
	/** The metrics ledger (one entry per finished game). */
	metrics: () => unknown[];
	/** Ledger rows dropped as duplicate session ids (Issue #58) — `[{id, dropped}]`. */
	collisions?: () => unknown[];
	/** Distilled lessons. */
	lessons: () => unknown[];
	/** The strategy candidate pool (already annotated with the promotion verdict). */
	strategies: () => unknown[];
	/** Arm comparison (SPEC §5.2 #3). Computed server-side so it is defined once. */
	arms?: () => unknown;
	/**
	 * The per-run normalised readings (oldest → newest) — the History
	 * capability chart's data.
	 *
	 * Additive: absent => the page shows no capability trend (it must not
	 * invent one, and it must not draw zeros for runs with no line).
	 */
	normalizedSeries?: () => unknown[];
	/**
	 * The **paired** (same seed) comparison of the two memory arms.
	 *
	 * 为什么与服务端一起算：「够不够样本」「CI 含不含 0」「哪一对作废」都是规则
	 * ⇒ 页面重算就会有两份口径（D136/C1 的同一类问题）。
	 */
	paired?: () => unknown;
	/** The same comparison on the per-decision reading (the quality axis). */
	pairedPerDecision?: () => unknown;
	/**
	 * The paired comparison on **every registered reading** (one verdict per
	 * axis: its own interval, paired CV and required n).
	 *
	 * 为什么：记忆问题「买不买得起」取决于**哪根轴** ⇒ 只暴露最贵的那根轴，
	 * 读者就看不到这个问题其实买得起（2026-12-15）。
	 */
	pairedByAxis?: () => unknown;
	/** Route feature groups over the ledger union (Issue #107 P2): server aggregates, page displays. */
	routeFeatures?: () => unknown;
	/** Flip the human confirmation flag on one strategy card (SPEC §5.3 guardrail). */
	setStrategyEnabled?: (id: string, enabled: boolean) => boolean;
	/**
	 * The Compare page's payload (B4): the four axes per model, the exclusion
	 * counts by reason, and the paired comparison of two selected models.
	 *
	 * Computed **server-side**: the page must not recompute a comparability
	 * judgement (that is `scorecard.ts` / `bench-stats.ts`).
	 */
	compare?: (opts: { models?: string[]; seed?: number; backend?: string; group?: string }) => unknown;
	/**
	 * The runs grouped by the ledger's own fields (B6): `model` / `seed` /
	 * `backend`. The key comes from the metric row, so the page cannot group
	 * the runs by a guess of its own.
	 */
	groups?: (by: "model" | "seed" | "backend") => unknown;
}

/**
 * Run control (docs/AGENT-LOOP-AND-CONTROL.md §3.2). Injected so the web layer
 * stays agnostic of the agent/game layers. Absent => the control API 404s and
 * the pages hide the controls.
 */
export interface RunHooks {
	status: () => unknown;
	/**
	 * Start a run.
	 *
	 * `knobs` are the run's settings as the page sent them. They are passed
	 * through **unvalidated**: the web layer does not know the rules, and the
	 * agent layer owns them (a second copy of the rules would drift). An
	 * illegal knob must be refused with a reason and no game process started.
	 */
	start: (mode: "agent" | "watch", knobs?: RunKnobRequest) => Promise<void> | void;
	/** The next-run preview: what the next run would actually use. */
	preview?: (knobs?: RunKnobRequest) => Promise<unknown> | unknown;
	stop: () => Promise<void> | void;
	pause: () => Promise<void> | void;
	resume: () => Promise<void> | void;
	/**
	 * The comparison plan: what a matrix of runs would do (Issue #48).
	 *
	 * Absent => the endpoints answer 404 (a feature that is not wired is not
	 * silently "nothing to do").
	 */
	plan?: PlanHooks;
	/**
	 * The **full** industry / cargo list, straight from the running game
	 * ("数据按需全量": the observation carries a sample; the page asks for the
	 * whole thing when the user expands it).
	 *
	 * Absent => the endpoint answers 404 (no run, no channel ⇒ say so).
	 */
	fullData?: (kind: "industries" | "cargo") => Promise<unknown>;
	/**
	 * The **route diagnosis** (Issue #113): why a route is not moving.
	 *
	 * Absent => the endpoint answers 404 (a feature that is not wired is not
	 * silently "nothing to find"). The reasons are computed **server-side** by
	 * the same code the agent's `diagnose_route` tool uses ⇒ the operator and
	 * the model read the same verdict.
	 */
	routeDiagnosis?: (job?: number) => Promise<unknown>;
}

/**
 * The plan hooks (Issue #48): a comparison can be planned and launched from
 * the Compare page.
 */
export interface PlanHooks {
	/** The plan: how many runs, which models and seeds, the caps, the cost. */
	preview: (input: Record<string, unknown>) => Promise<unknown> | unknown;
	/** Launch the plan (one run per cell, in order). */
	launch: (input: Record<string, unknown>) => Promise<unknown> | unknown;
	/** The queue's state (which cell is running, what failed). */
	state: () => unknown;
}

/**
 * The run knobs as they arrive from the page.
 *
 * Values are **unvalidated** (`unknown` per field): the page forwards what the
 * user typed, and the agent layer parses it strictly. Numbers and strings are
 * both accepted; `null`/absent means "not set".
 */
export type RunKnobRequest = Record<string, unknown>;

export interface WebServerOptions {
	host?: string;
	port?: number;
	/** Called when a client subscribes; return the current snapshot payload. */
	getSnapshot?: () => unknown;
	onFirstClient?: () => void;
	/**
	 * LLM settings read/write hooks (SPEC §4). Injected so this module stays
	 * agnostic of the agent layer. When absent, /api/llm returns 404.
	 */
	llm?: {
		/**
		 * Safe view (never includes the raw key).
		 *
		 * May be async: the view reports the **resolved** selection facts (the
		 * model's own api/context/limits), which needs the catalog overlay — so
		 * the view and the runner cannot disagree.
		 */
		get: () => unknown | Promise<unknown>;
		/**
		 * Validate + persist; returns the new safe view. Throws on bad input.
		 * May be async: resolving a catalog model can require a store read.
		 */
		save: (body: unknown) => unknown | Promise<unknown>;
	};
	/** Live agent telemetry snapshot. Absent => 404. */
	telemetry?: () => unknown;
	/**
	 * Static action surface (AB-1, SPEC §10.91).
	 *
	 * Returns the catalog from `actionCatalog()` so the dashboard can render
	 * what the agent can do right now without inventing a second source. Absent
	 * => 404. Pure / sync — the list is already memoized inside the catalog.
	 */
	capabilities?: () => unknown;
	/** Built-in provider directory. Absent => 404. */
	catalog?: CatalogHooks;
	/** Past sessions. Absent => 404. */
	sessions?: SessionHooks;
	/** The comparison plan (Issue #48). Absent => the plan endpoints 404. */
	plan?: PlanHooks;
	/** Cross-game memory (SPEC §6.1 view 4). Absent => /api/evolution 404s. */
	evolution?: EvolutionHooks;
	/** Start/stop/pause/resume the game run. Absent => 404. */
	run?: RunHooks;
	/** App version, surfaced at /api/version and in the page footer. */
	version?: string;
}

/**
 * Page routes: URL -> file under `public/`. The tree is split by role so the
 * layout stays obvious as pages grow (docs/DASHBOARD-API.md §1):
 *
 *   public/pages/*.html        one file per page
 *   public/assets/css/*.css    styles
 *   public/assets/js/*.js      shared + per-page scripts
 *
 * URLs stay flat (`/configure`, not `/pages/configure.html`) so links keep
 * working even if files move.
 *
 * **The routes are derived from the files, not written by hand.** A hand-written
 * table drifts: a page exists on disk but nothing routes to it, and the browser
 * shows a bare "not found" — which reads as "the page was never built". Deriving
 * the URL from the file name makes "add a page" mean "add a file", and makes
 * "the nav links to a page that does not exist" impossible to ship unnoticed.
 * The Run page is the one exception: it is served at "/" (see HOME_PAGE).
 */
export const HOME_PAGE = "pages/live.html";

/**
 * The 404 page: a **real page in the app shell** (P3-2).
 *
 * 为什么不是一段裸字符串：仪表盘最常见的坏状态就是"点过去看到 not found"
 * ⇒ 一段没有主题、没有导航、整页英文的字符串读起来像"仪表盘坏了"。
 */
export const NOT_FOUND_PAGE = "pages/404.html";

/** Escape a string for HTML text. */
function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * The routes the server serves right now: URL -> file under `public/`.
 *
 * Read from disk on every call, so a page file added while the server runs is
 * picked up without a restart. `dir` is a parameter only so the tests can
 * point it at a fixture directory.
 */
export function pageRoutes(dir: string = path.join(PUBLIC_DIR, "pages")): Record<string, string> {
	const routes: Record<string, string> = { "/": HOME_PAGE };
	let files: string[] = [];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".html"));
	} catch {
		return routes;
	}
	for (const file of files) {
		const stem = file.slice(0, -".html".length);
		if (stem === "live") continue; // the Run page is served at "/"
		// The 404 page is served **with a 404 status** for unknown addresses,
		// not as a page of its own (P3-2). It is still a page file, so it
		// shares the theme, the navigation and the language switch.
		if (stem === "404") continue;
		routes[`/${stem}`] = `pages/${file}`;
	}
	return routes;
}

/**
 * Extra URLs that must resolve to a page above. `/llm` was the pre-v0.4 name of
 * the providers page; kept so bookmarks and docs do not 404 (docs §0).
 */
export const PAGE_ALIASES: Record<string, string> = {
	"/llm": "/configure",
};

/**
 * URLs that **moved** — answered with a redirect, not a second copy of the page.
 *
 * `/evolution` became the "Memory" section inside History (B6): the old page
 * managed the agent's *memory* (lessons / strategies), so its name did not match
 * its content, and it did not belong next to "Is it getting better?" (CoDesign
 * F9). Keeping a second copy would be two memory pages that drift apart.
 */
export const PAGE_REDIRECTS: Record<string, string> = {
	"/evolution": "/sessions#memory",
	// The page used to be called "providers" because it listed providers and
	// their models. It answers a different question now - "how is this run
	// configured?" - so it is named after that. Old links still resolve.
	"/providers": "/configure",
};

export class WebServer {
	readonly port: number;
	readonly host: string;

	private httpServer: http.Server;
	private wss: WebSocketServer;
	private getSnapshot: () => unknown;
	private runHooks?: RunHooks;
	private planHooks?: PlanHooks;
	private version?: string;
	private sessionHooks?: SessionHooks;
	private evolutionHooks?: EvolutionHooks;
	private onFirstClient?: () => void;
	private llmHooks?: WebServerOptions["llm"];
	private telemetryHook?: WebServerOptions["telemetry"];
	private capabilitiesHook?: WebServerOptions["capabilities"];
	private catalogHooks?: CatalogHooks;
	private clients = new Set<WebSocket>();
	private started = false;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private alive = new WeakMap<WebSocket, boolean>();

	constructor(opts: WebServerOptions = {}) {
		this.host = opts.host ?? "127.0.0.1";
		this.port = opts.port ?? 0; // 0 = OS-assigned
		this.getSnapshot = opts.getSnapshot ?? (() => ({}));
		this.onFirstClient = opts.onFirstClient;
		this.runHooks = opts.run;
		this.planHooks = opts.plan;
		this.version = opts.version;
		this.sessionHooks = opts.sessions;
		this.evolutionHooks = opts.evolution;
		this.llmHooks = opts.llm;
		this.telemetryHook = opts.telemetry;
		this.capabilitiesHook = opts.capabilities;
		this.catalogHooks = opts.catalog;

		this.httpServer = http.createServer((req, res) => this.serveStatic(req, res));
		this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

		this.httpServer.on("upgrade", (req, socket, head) => {
			if (!isAllowedHostHeader(req.headers.host) || !isAllowedUpgradeOrigin(req.headers)) {
				socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			this.wss.handleUpgrade(req, socket, head, (ws) => {
				this.wss.emit("connection", ws, req);
			});
		});

		this.wss.on("connection", (ws) => {
			this.clients.add(ws);
			this.alive.set(ws, true);
			ws.on("pong", () => this.alive.set(ws, true));
			if (this.clients.size === 1) this.onFirstClient?.();
			// Send full snapshot immediately.
			const snap = this.getSnapshot();
			this.send(ws, { type: "snapshot", data: snap });
			// Avoid sending a second multi-MB telemetry frame when snapshot already embeds it.
			const snapshotHasTelemetry =
				snap !== null && typeof snap === "object" && "telemetry" in snap && (snap as { telemetry?: unknown }).telemetry != null;
			if (this.telemetryHook && !snapshotHasTelemetry) {
				this.send(ws, { type: "telemetry", data: this.telemetryHook() });
			}
			ws.on("message", () => {
				// v0.1: read-only dashboard; ignore inbound for now.
			});
			ws.on("close", () => this.clients.delete(ws));
			ws.on("error", () => this.clients.delete(ws));
		});
	}

	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;
		await new Promise<void>((resolve) => {
			this.httpServer.listen(this.port, this.host, () => resolve());
		});
		this.heartbeatTimer = setInterval(() => {
			for (const ws of this.clients) {
				if (this.alive.get(ws) === false) {
					this.clients.delete(ws);
					ws.terminate();
					continue;
				}
				this.alive.set(ws, false);
				try {
					ws.ping();
				} catch {
					this.clients.delete(ws);
					ws.terminate();
				}
			}
		}, WS_HEARTBEAT_MS);
		this.heartbeatTimer.unref();
	}

	get actualPort(): number {
		const addr = this.httpServer.address();
		return addr && typeof addr === "object" ? addr.port : this.port;
	}

	/** Push an incremental event to all connected browsers. */
	publishEvent(data: unknown): void {
		this.broadcast({ type: "event", data });
	}

	/** Push a fresh snapshot to all connected browsers. */
	publishSnapshot(data: unknown): void {
		this.broadcast({ type: "snapshot", data });
	}

	/** Push an agent telemetry snapshot (docs §4). Callers must throttle. */
	publishTelemetry(data: unknown): void {
		this.broadcast({ type: "telemetry", data });
	}

	/**
	 * Late-bind the live data hooks.
	 *
	 * In supervised mode the server outlives any single run, and a run's snapshot
	 * closure only exists once that run has booted. Re-binding keeps one server
	 * (one port, one WS fan-out) across start/stop cycles instead of tearing it
	 * down each time (docs/AGENT-LOOP-AND-CONTROL.md §3.1).
	 */
	attach(hooks: {
		getSnapshot?: () => unknown;
		telemetry?: () => unknown;
		sessions?: SessionHooks;
		/** Cross-game memory (SPEC §6.1 view 4). */
		evolution?: EvolutionHooks;
		version?: string;
	}): void {
		if (hooks.getSnapshot) this.getSnapshot = hooks.getSnapshot;
		if (hooks.telemetry) this.telemetryHook = hooks.telemetry;
		else this.telemetryHook = undefined;
		if (hooks.sessions) this.sessionHooks = hooks.sessions;
		if (hooks.evolution) this.evolutionHooks = hooks.evolution;
		if (hooks.version) this.version = hooks.version;
	}

	/** Push a stage snapshot (data-rendered map diagram) for the timeline. */
	publishStage(data: unknown): void {
		this.broadcast({ type: "stage", data });
	}

	/** Announce a newly captured stage image so pages can show it immediately. */
	publishStageImage(data: unknown): void {
		this.broadcast({ type: "stageImage", data });
	}

	/** Push a run-state change (start/stop/pause/resume) to the pages. */
	publishRun(data: unknown): void {
		this.broadcast({ type: "run", data });
	}

	/** Push one agent step (message/tool) for immediate UI append. */
	publishStep(data: unknown): void {
		this.broadcast({ type: "step", data });
	}

	/**
	 * Push a staged summary ("阶段性总结"). Emitted while a run is still going, so
	 * the Live page's timeline fills up during the game instead of only at
	 * shutdown. Late subscribers get the backlog from the snapshot payload.
	 */
	publishCheckpoint(data: unknown): void {
		this.broadcast({ type: "checkpoint", data });
	}

	clientCount(): number {
		return this.clients.size;
	}

	async stop(): Promise<void> {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		for (const ws of this.clients) {
			try {
				ws.close();
			} catch {
				/* ignore */
			}
		}
		this.clients.clear();
		this.wss.close();
		this.httpServer.closeAllConnections();
		await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
	}

	private broadcast(msg: WireMessage): void {
		if (this.clients.size === 0) return;
		const payload = stringifyJson(msg);
		for (const ws of this.clients) this.sendRaw(ws, payload);
	}

	private send(ws: WebSocket, msg: WireMessage): void {
		this.sendRaw(ws, stringifyJson(msg));
	}

	private sendRaw(ws: WebSocket, payload: string): void {
		if (ws.readyState !== ws.OPEN) return;
		if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
			return;
		}
		try {
			ws.send(payload);
		} catch {
			/* dropped */
		}
	}

	private async serveStatic(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		try {
			if (!isAllowedHostHeader(req.headers.host)) {
				res.writeHead(403, { "content-type": "application/json" }).end('{"error":"forbidden host"}');
				return;
			}
			const mutationError = checkMutationRequest(req);
			if (mutationError) {
				res.writeHead(mutationError.status, { "content-type": "application/json" }).end(
					stringifyJson({ error: mutationError.error }),
				);
				return;
			}
			const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
			if (url.pathname === "/api/llm") {
				await this.handleLlmApi(req, res);
				return;
			}
			if (url.pathname.startsWith("/api/")) {
				await this.handleApi(req, res, url);
				return;
			}
			let p = decodeURIComponent(url.pathname);
			if (p.endsWith("/") && p !== "/") p = p.slice(0, -1);
			// A page that moved: redirect to where it lives now (one copy, not two).
			const moved = PAGE_REDIRECTS[p];
			if (moved) {
				res.writeHead(302, { location: moved }).end();
				return;
			}
			// Legacy URLs resolve to their current page before the route lookup.
			if (PAGE_ALIASES[p]) p = PAGE_ALIASES[p]!;
			// Page routes are derived from the files in `public/pages/` (pageRoutes).
			const routes = pageRoutes();
			const route = routes[p];
			if (route) {
				p = `/${route}`;
			} else if (!path.extname(p)) {
				// A URL that looks like a page but is not one. Answer with the page
				// list instead of a bare "not found": the browser then shows which
				// pages exist, instead of a page that looks like a broken dashboard.
				this.sendPageNotFound(res, p, routes);
				return;
			}
			// Prevent path traversal (trailing sep stops sibling-prefix bypasses).
			const filePath = path.normalize(path.join(PUBLIC_DIR, p));
			const publicPrefix = PUBLIC_DIR.endsWith(path.sep) ? PUBLIC_DIR : `${PUBLIC_DIR}${path.sep}`;
			if (filePath !== PUBLIC_DIR && !filePath.startsWith(publicPrefix)) {
				res.writeHead(403).end("forbidden");
				return;
			}
			const data = await fs.readFile(filePath);
			const ext = path.extname(filePath).toLowerCase();
			const type = MIME[ext] ?? "application/octet-stream";
			// Static assets are served with an ETag and `no-cache` (revalidate, but you
			// may reuse). Without ANY validator the browser is allowed to reuse its
			// heuristic copy, so a refresh can keep running last week's JS - which makes
			// a fixed bug look unfixed. This is a no-build-chain app whose JS changes on
			// every commit, so revalidation must be the default.
			const etag = `W/"${data.length.toString(16)}-${statEtag(filePath)}"`;
			if (req.headers["if-none-match"] === etag) {
				res.writeHead(304, { etag, "cache-control": "no-cache" }).end();
				return;
			}
			res.writeHead(200, { "content-type": type, etag, "cache-control": "no-cache" });
			res.end(data);
		} catch {
			res.writeHead(404).end("not found");
		}
	}

	/**
	 * 404 for a URL that is not a page: list the pages that do exist.
	 *
	 * 为什么要有这一页：仪表盘最常见的坏状态是"导航点过去是 not found"，而
	 * 一个光秃秃的 "not found" 看起来像"这个页面根本没做"。这一页把真实情况
	 * 说清楚 —— 有哪些页面、你点的那个不在其中 —— 并且提醒：进程比磁盘上的
	 * 文件旧时就会出现这个现象（路由表在进程内存里）。
	 */
	private sendPageNotFound(
		res: http.ServerResponse,
		requested: string,
		routes: Record<string, string>,
	): void {
		// The operator sees the mismatch in the terminal too: the request, and the
		// pages this process knows about.
		console.warn(`[web] 404 ${requested} (pages: ${Object.keys(routes).join(", ")})`);
		// The body is the **app shell** (P3-2): the same theme, the same
		// navigation, the same language switch as every other page.
		//
		// 为什么不能是一段裸 HTML（2026-12-06）：仪表盘最常见的坏状态就是"点过去
		// 看到 not found" ⇒ 一段没有主题、没有导航、**整页英文**的字符串读起来
		// 像"仪表盘坏了"，而且在中文界面里它是一整页英文。
		const file = path.join(PUBLIC_DIR, NOT_FOUND_PAGE);
		let body: string;
		try {
			body = readFileSync(file, "utf8");
		} catch {
			// The shell file is missing (an old checkout): fall back to a short
			// plain answer rather than a stack trace.
			body =
				`<!doctype html><html lang="en"><head><meta charset="utf-8">` +
				`<title>Page not found — openttd-agent</title></head><body>` +
				`<h1>No page is served at <code>${escapeHtml(requested)}</code></h1></body></html>`;
		}
		res.writeHead(404, { "content-type": "text/html; charset=utf-8" }).end(body);
	}

	/**
	 * Dispatch the non-LLM API routes (docs §3). Every hook is optional: a
	 * disabled feature answers 404 rather than 500.
	 */
	private async handleApi(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		url: URL,
	): Promise<void> {
		const json = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" }).end(stringifyJson(body));
		};
		const segments = url.pathname.split("/").filter(Boolean); // ["api", ...]
		try {
			// GET /api/version — which build produced these logs?
			if (url.pathname === "/api/version" && req.method === "GET") {
				return json(200, { version: this.version ?? "unknown" });
			}

			// GET /api/pages — which pages **this process** serves.
			//
			// Why the server owns this: the route table lives in the running
			// process, so a dashboard older than the files on disk serves fewer
			// pages than the disk has. The 404 page lists these, so the reader
			// is never sent to an address that 404s again.
			if (url.pathname === "/api/pages" && req.method === "GET") {
				return json(200, { pages: Object.keys(pageRoutes()).sort() });
			}

			/**
			 * GET /api/sessions/:id/stages/:n.png — the captured minimap.
			 * Path components are validated (no traversal) before touching disk.
			 */
			if (segments[1] === "sessions" && segments[3] === "stages" && req.method === "GET") {
				if (!this.sessionHooks?.stageFile) return json(404, { error: "stages disabled" });
				const id = decodeURIComponent(segments[2] ?? "");
				const file = decodeURIComponent(segments[4] ?? "");
				const data = this.sessionHooks.stageFile(id, file);
				if (!data) return json(404, { error: "no such stage image" });
				res.writeHead(200, { "content-type": "image/png", "cache-control": "no-cache" });
				res.end(data);
				return;
			}

			// /api/run[...] — control surface (docs §3.2)
			if (segments[1] === "run") {
				if (!this.runHooks) return json(404, { error: "run control disabled" });
				const action = segments[2];
				if (!action && req.method === "GET") return json(200, this.runHooks.status());
				if (action === "start" && req.method === "POST") {
					const raw = await readBody(req);
					let body: Record<string, unknown> = {};
					try {
						body = raw.length ? (JSON.parse(raw) as Record<string, unknown>) : {};
					} catch {
						return json(400, { error: "invalid JSON body" });
					}
					const mode = body.mode === "watch" ? "watch" : "agent";
					try {
						await this.runHooks.start(mode, body.knobs as RunKnobRequest | undefined);
					} catch (e) {
						// 400: the knobs are illegal (the agent layer says which and
						// how to fix it) — no game process was started.
						// 409: a run is already active (a conflict, not a bad request).
						const problems = (e as { problems?: unknown }).problems;
						const message = e instanceof Error ? e.message : String(e);
						if (Array.isArray(problems)) return json(400, { error: message, problems });
						return json(409, { error: message });
					}
					return json(200, this.runHooks.status());
				}
				if (action === "preview" && req.method === "POST") {
					if (!this.runHooks.preview) return json(404, { error: "preview not available" });
					const raw = await readBody(req);
					let body: Record<string, unknown> = {};
					try {
						body = raw.length ? (JSON.parse(raw) as Record<string, unknown>) : {};
					} catch {
						return json(400, { error: "invalid JSON body" });
					}
					try {
						return json(200, await this.runHooks.preview(body.knobs as RunKnobRequest | undefined));
					} catch (e) {
						const problems = (e as { problems?: unknown }).problems;
						const message = e instanceof Error ? e.message : String(e);
						if (Array.isArray(problems)) return json(400, { error: message, problems });
						return json(409, { error: message });
					}
				}
				if (action === "full" && req.method === "GET") {
					// 按需全量：问正在跑的游戏要完整列表（观测面仍只带取样）。
					if (!this.runHooks.fullData) return json(404, { error: "full data is not available" });
					const kind = segments[3] === "cargo" ? "cargo" : "industries";
					const data = await this.runHooks.fullData(kind);
					if (!data) {
						// 没有拿到就**说没拿到**（不是"空列表"）。
						return json(503, { error: "the game did not answer with the full list" });
					}
					return json(200, data);
				}
				if (action === "diagnose" && req.method === "GET") {
					// 线路诊断（Issue #113）：**按需**问正在跑的游戏"这条线为什么不发货"。
					// 理由在服务端算（与 agent 工具同一份）⇒ 页面与模型不会各说各话。
					if (!this.runHooks.routeDiagnosis) {
						return json(404, { error: "the route diagnosis is not available" });
					}
					const jobRaw = url.searchParams.get("job");
					const job = jobRaw === null ? undefined : Number(jobRaw);
					if (job !== undefined && !Number.isFinite(job)) {
						return json(400, { error: "job must be a number" });
					}
					const data = await this.runHooks.routeDiagnosis(job);
					if (!data) {
						return json(503, { error: "the game did not answer with a diagnosis" });
					}
					return json(200, data);
				}
				if (action === "stop" && req.method === "POST") {
					try {
						await this.runHooks.stop();
					} catch (e) {
						return json(409, { error: e instanceof Error ? e.message : String(e) });
					}
					return json(200, this.runHooks.status());
				}
				if ((action === "pause" || action === "resume") && req.method === "POST") {
					try {
						await (action === "pause" ? this.runHooks.pause() : this.runHooks.resume());
					} catch (e) {
						return json(409, { error: e instanceof Error ? e.message : String(e) });
					}
					return json(200, this.runHooks.status());
				}
				return json(405, { error: "method not allowed" });
			}

			// GET /api/telemetry
			if (url.pathname === "/api/telemetry" && req.method === "GET") {
				if (!this.telemetryHook) return json(404, { error: "telemetry disabled" });
				return json(200, this.telemetryHook());
			}

			// GET /api/capabilities — static action surface (AB-1, SPEC §10.91).
			// The hook returns the catalog (an array of {name, effect, gate} entries);
			// we wrap it with `generatedFrom: "actions"` so the wire shape is
			// self-describing for the dashboard. The hook is wired in
			// src/agent/serve.ts and src/agent/runner.ts; the page-side contract
			// lives in docs/DASHBOARD-API.md §3.6.
			if (url.pathname === "/api/capabilities" && req.method === "GET") {
				if (!this.capabilitiesHook) return json(404, { error: "capabilities disabled" });
				const list = this.capabilitiesHook();
				return json(200, { actions: list, generatedFrom: "actions" });
			}

			// /api/llm/catalog[...]
			if (segments[1] === "llm" && segments[2] === "catalog") {
				if (!this.catalogHooks) return json(404, { error: "catalog disabled" });
				if (segments.length === 3) {
					if (req.method !== "GET") return json(405, { error: "method not allowed" });
					return json(200, {
						generatedAt: this.catalogHooks.generatedAt(),
						providers: this.catalogHooks.providers(),
					});
				}
				const id = decodeURIComponent(segments[3] ?? "");
				if (segments[4] === "refresh") {
					if (req.method !== "POST") return json(405, { error: "method not allowed" });
					if (!this.catalogHooks.refreshModels) return json(404, { error: "live refresh disabled" });
					const result = await this.catalogHooks.refreshModels(id, { force: true });
					const problems = Array.isArray(result.problems) ? result.problems : [];
					// B5: the reasons are **structured** (code + message + hint), so the
					// page renders them instead of guessing from a sentence. The status
					// says whose fault it is: 400 = the request cannot be honored as
					// asked (no key), 502 = the upstream provider failed.
					if (problems.length) {
						const codes = problems.map((p) => (p as { code?: string }).code);
						const status = codes.includes("no_credential") ? 400 : codes.includes("unknown_provider") ? 404 : 502;
						const message = problems.map((p) => (p as { message?: string }).message).filter(Boolean).join("; ");
						return json(status, { error: message, problems, provider: id, models: result.models, fetchedAt: result.fetchedAt });
					}
					return json(200, { provider: id, ...result });
				}
				if (req.method !== "GET") return json(405, { error: "method not allowed" });
				const models = this.catalogHooks.models(id);
				if (models === null) return json(404, { error: `unknown provider "${id}"` });
				const provider = this.catalogHooks
					.providers()
					.find((p) => (p as { id?: string }).id === id);
				return json(200, { provider: provider ?? null, models });
			}

			// /api/llm/credentials/:id
			if (segments[1] === "llm" && segments[2] === "credentials") {
				if (!this.catalogHooks) return json(404, { error: "catalog disabled" });
				const id = decodeURIComponent(segments[3] ?? "");
				if (!id) return json(400, { error: "missing provider id" });
				if (req.method === "DELETE") {
					this.catalogHooks.deleteCredential(id);
					return json(200, { ok: true });
				}
				// POST: store the key on its own. The refresh button uses this so a
				// model that is only visible *after* a live refresh is reachable
				// (save refuses an unknown model, refresh refuses an unauthenticated
				// one — without this the two refuse each other).
				if (req.method === "POST") {
					if (!this.catalogHooks.setCredential) {
						return json(404, { error: "credential storage disabled" });
					}
					const raw = await readBody(req);
					let parsed: { apiKey?: unknown };
					try {
						parsed = raw.length ? (JSON.parse(raw) as { apiKey?: unknown }) : {};
					} catch {
						return json(400, { error: "invalid JSON body" });
					}
					const key = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
					if (!key) return json(400, { error: "missing apiKey" });
					this.catalogHooks.setCredential(id, key);
					return json(200, { ok: true, providerId: id });
				}
				return json(405, { error: "method not allowed" });
			}

			// /api/sessions[/:id]
			if (segments[1] === "sessions") {
				if (!this.sessionHooks) return json(404, { error: "sessions disabled" });
				if (req.method !== "GET") return json(405, { error: "method not allowed" });
				if (segments.length === 2) return json(200, { sessions: this.sessionHooks.list() });
				// GET /api/sessions/groups?by=model|seed|backend — the runs grouped
				// by the ledger's own fields (B6). The key comes from the server:
				// the page must not group the runs itself.
				if (segments[2] === "groups") {
					if (!this.evolutionHooks?.groups) return json(404, { error: "groups disabled" });
					const by = url.searchParams.get("by") ?? "model";
					if (by !== "model" && by !== "seed" && by !== "backend") {
						return json(400, { error: `unknown grouping "${by}"` });
					}
					return json(200, { by, groups: this.evolutionHooks.groups(by) });
				}
				const id = decodeURIComponent(segments[2] ?? "");
				// GET /api/sessions/:id/timeline — the causal timeline (B3).
				if (segments[3] === "timeline") {
					if (!this.sessionHooks.timeline) return json(404, { error: "timeline disabled" });
					const limitRaw = Number(url.searchParams.get("limit"));
					const offsetRaw = Number(url.searchParams.get("offset"));
					const page = this.sessionHooks.timeline(id, {
						...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
						...(Number.isFinite(offsetRaw) && offsetRaw > 0 ? { offset: offsetRaw } : {}),
					});
					if (!page) return json(404, { error: `unknown session "${id}"` });
					return json(200, page);
				}
				const limitRaw = Number(url.searchParams.get("limit"));
				const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
				const one = this.sessionHooks.read(id, limit);
				if (!one) return json(404, { error: `unknown session "${id}"` });
				return json(200, one);
			}


			// /api/evolution — the cross-game memory + metrics ledger (SPEC §6.1 #4).
			if (segments[1] === "evolution") {
				if (!this.evolutionHooks) return json(404, { error: "evolution disabled" });
				// Toggle one strategy card's human confirmation flag (SPEC §5.3:
				// the engine only advises; nothing takes effect until a human says so).
				if (segments[2] === "strategies" && segments[4] === "enabled") {
					if (req.method !== "POST") return json(405, { error: "method not allowed" });
					if (!this.evolutionHooks.setStrategyEnabled) {
						return json(404, { error: "strategy toggle disabled" });
					}
					const id = decodeURIComponent(segments[3] ?? "");
					if (!id) return json(400, { error: "missing strategy id" });
					let body: unknown = null;
					try {
						const raw = await readBody(req);
						body = raw.length ? JSON.parse(raw) : {};
					} catch {
						return json(400, { error: "invalid JSON body" });
					}
					const enabled = Boolean((body as { enabled?: unknown } | null)?.enabled);
					if (!this.evolutionHooks.setStrategyEnabled(id, enabled)) {
						return json(404, { error: `unknown strategy "${id}"` });
					}
					return json(200, { ok: true, id, enabled });
				}
				if (req.method !== "GET") return json(405, { error: "method not allowed" });
				return json(200, {
					metrics: this.evolutionHooks.metrics(),
					// Rows the ledger dropped as duplicate ids (Issue #58). Additive:
					// a page that ignores it behaves as before, but History must show it.
					collisions: this.evolutionHooks.collisions ? this.evolutionHooks.collisions() : [],
					lessons: this.evolutionHooks.lessons(),
					strategies: this.evolutionHooks.strategies(),
					arms: this.evolutionHooks.arms ? this.evolutionHooks.arms() : null,
					// The per-run normalised readings (the capability chart's data).
					// Additive: a page that ignores it behaves as before.
					normalizedSeries: this.evolutionHooks.normalizedSeries
						? this.evolutionHooks.normalizedSeries()
						: [],
					// The paired (same seed) memory comparison - additive, so a page
					// that ignores it behaves as before.
					paired: this.evolutionHooks.paired ? this.evolutionHooks.paired() : null,
					pairedPerDecision: this.evolutionHooks.pairedPerDecision
						? this.evolutionHooks.pairedPerDecision()
						: null,
					// 每根轴一个判决（服务端算；页面只写出来，不重算）。
					pairedByAxis: this.evolutionHooks.pairedByAxis
						? this.evolutionHooks.pairedByAxis()
						: [],
					// Route feature groups (server aggregates by world-independent key).
					routeFeatures: this.evolutionHooks.routeFeatures
						? this.evolutionHooks.routeFeatures()
						: [],
				});
			}

			// /api/compare/plan, /api/compare/launch — the comparison plan
			// (Issue #48). The plan is computed **server-side** (the page does
			// not estimate a run) and the launch runs the cells one by one.
			if (segments[1] === "compare" && segments[2] === "plan") {
				if (!this.planHooks) return json(404, { error: "plan disabled" });
				if (req.method === "GET") return json(200, this.planHooks.state());
				if (req.method !== "POST") return json(405, { error: "method not allowed" });
				const raw = await readBody(req);
				let body: Record<string, unknown> = {};
				try {
					body = raw.length ? (JSON.parse(raw) as Record<string, unknown>) : {};
				} catch {
					return json(400, { error: "invalid JSON body" });
				}
				try {
					return json(200, await this.planHooks.preview(body));
				} catch (e) {
					const problems = (e as { problems?: unknown }).problems;
					const message = e instanceof Error ? e.message : String(e);
					return json(400, { error: message, problems: Array.isArray(problems) ? problems : [] });
				}
			}
			if (segments[1] === "compare" && segments[2] === "launch") {
				if (!this.planHooks) return json(404, { error: "plan disabled" });
				if (req.method !== "POST") return json(405, { error: "method not allowed" });
				const raw = await readBody(req);
				let body: Record<string, unknown> = {};
				try {
					body = raw.length ? (JSON.parse(raw) as Record<string, unknown>) : {};
				} catch {
					return json(400, { error: "invalid JSON body" });
				}
				try {
					return json(200, await this.planHooks.launch(body));
				} catch (e) {
					const problems = (e as { problems?: unknown }).problems;
					const message = e instanceof Error ? e.message : String(e);
					// 400: the plan itself is illegal (nothing started).
					// 409: something is already running (a conflict, not a bad request).
					if (Array.isArray(problems)) return json(400, { error: message, problems });
					return json(409, { error: message });
				}
			}

			// GET /api/compare — the Compare page's payload (B4). Read-only: it
			// computes the four axes, the exclusion counts and the paired verdict
			// from the metric rows; the page only draws them.
			if (segments[1] === "compare") {
				if (!this.evolutionHooks?.compare) return json(404, { error: "compare disabled" });
				if (req.method !== "GET") return json(405, { error: "method not allowed" });
				const modelsRaw = url.searchParams.get("models");
				const models = modelsRaw
					? modelsRaw.split(",").map((m) => m.trim()).filter((m) => m !== "")
					: undefined;
				const seedRaw = Number(url.searchParams.get("seed"));
				const backendRaw = url.searchParams.get("backend");
				// The group to compare (Issue #13's decision (b)): the runs that
				// answered the same question are grouped by the manifest's own
				// fields; the page picks one, the server does the rest.
				const groupRaw = url.searchParams.get("group");
				return json(
					200,
					this.evolutionHooks.compare({
						...(models && models.length ? { models } : {}),
						...(Number.isFinite(seedRaw) && seedRaw > 0 ? { seed: seedRaw } : {}),
						...(backendRaw ? { backend: backendRaw } : {}),
						...(groupRaw ? { group: groupRaw } : {}),
					}),
				);
			}

			return json(404, { error: "not found" });
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				json(413, { error: e.message });
				return;
			}
			json(500, { error: e instanceof Error ? e.message : String(e) });
		}
	}

	/**
	 * GET  /api/llm -> current settings (key redacted)
	 * POST /api/llm -> save settings { baseUrl, model, apiKey?, api?, provider? }
	 * Localhost-only by construction (server binds 127.0.0.1). The raw key is
	 * never returned.
	 */
	private async handleLlmApi(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		if (!this.llmHooks) {
			res.writeHead(404, { "content-type": "application/json" }).end('{"error":"llm api disabled"}');
			return;
		}
		const json = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" }).end(stringifyJson(body));
		};
		try {
			if (req.method === "GET") {
				json(200, await this.llmHooks.get());
				return;
			}
			if (req.method === "POST") {
				const raw = await readBody(req);
				const parsed: unknown = raw.length ? JSON.parse(raw) : {};
				json(200, await this.llmHooks.save(parsed));
				return;
			}
			json(405, { error: "method not allowed" });
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				json(413, { error: e.message });
				return;
			}
			// B5 的形状，B1 先用起来：`problems[]` 让页面按 code 渲染，
			// `error` 保留给"还只会显示一句话"的旧代码。
			const problems = (e as { problems?: unknown }).problems;
			const message = e instanceof Error ? e.message : String(e);
			json(400, Array.isArray(problems) ? { error: message, problems } : { error: message });
		}
	}
}

const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;
const WS_HEARTBEAT_MS = 30_000;
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);
const SIMPLE_CSRF_CONTENT_TYPES = new Set([
	"text/plain",
	"application/x-www-form-urlencoded",
	"multipart/form-data",
]);

class BodyTooLargeError extends Error {
	constructor() {
		super("request body too large");
		this.name = "BodyTooLargeError";
	}
}

function isLoopbackHostname(hostname: string): boolean {
	const h = hostname.toLowerCase();
	return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

/** Reject DNS-rebinding requests carrying a non-loopback Host header. */
function isAllowedHostHeader(host: string | undefined): boolean {
	if (!host) return true;
	try {
		const parsed = new URL(`http://${host}`);
		return isLoopbackHostname(parsed.hostname);
	} catch {
		return false;
	}
}

/** Reject cross-site WebSocket handshakes (CSWSH). */
function isAllowedUpgradeOrigin(headers: http.IncomingHttpHeaders): boolean {
	const fetchSite = typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"].toLowerCase() : "";
	if (fetchSite === "cross-site") return false;
	const origin = typeof headers.origin === "string" ? headers.origin : "";
	if (!origin) return true;
	try {
		const parsed = new URL(origin);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHostname(parsed.hostname);
	} catch {
		return false;
	}
}

/** Reject cross-origin mutations and simple-request CSRF content types. */
function checkMutationRequest(req: http.IncomingMessage): { status: number; error: string } | null {
	const method = (req.method ?? "GET").toUpperCase();
	if (!MUTATING_METHODS.has(method)) return null;
	const fetchSite =
		typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].toLowerCase() : "";
	if (fetchSite === "cross-site") {
		return { status: 403, error: "cross-site mutation refused" };
	}
	const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
	if (origin) {
		try {
			const parsed = new URL(origin);
			if (!isLoopbackHostname(parsed.hostname)) {
				return { status: 403, error: "cross-origin mutation refused" };
			}
		} catch {
			return { status: 403, error: "invalid origin header" };
		}
	}
	const contentTypeRaw = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
	const mime = contentTypeRaw.split(";")[0]?.trim().toLowerCase() ?? "";
	if (mime && SIMPLE_CSRF_CONTENT_TYPES.has(mime)) {
		return { status: 415, error: "unsupported content-type for mutation" };
	}
	return null;
}

/** Read a small request body (bounded). */
async function readBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const c of req) {
		const buf = c as Buffer;
		total += buf.length;
		if (total > maxBytes) throw new BodyTooLargeError();
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** mtime as an ETag component; 0 when unavailable so the tag stays deterministic. */
function statEtag(file: string): string {
	try {
		return Math.floor(statSync(file).mtimeMs).toString(36);
	} catch {
		return "0";
	}
}
