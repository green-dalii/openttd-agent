/**
 * Unit tests — Phase 0a (#121): security hardening, lifecycle cleanup, and frontend fixes.
 *
 * 职责: 锁定 #121 的全部安全、生命周期与前端修复（TDD 先红后绿）。
 * 事实来源: docs/CODESIGN-AUDIT-2026-12-25.md §2.4, Issue #121。
 */

import { describe, expect, it, afterEach } from "vitest";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { loadConfig } from "../../src/config.js";
import { redactConfig } from "../../src/cli/run.js";
import { WebServer } from "../../src/web/server.js";
import { FileCredentialStore } from "../../src/agent/file-credential-store.js";
import { runServe } from "../../src/agent/serve.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "ottd-p0a-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length) {
		const d = tmpDirs.pop()!;
		rmSync(d, { recursive: true, force: true });
	}
});

describe("Phase 0a: CLI secret redaction & random default admin password", () => {
	it("redactConfig masks adminPassword, llm.apiKey, and llmProvided.apiKey", () => {
		const cfg = loadConfig({
			OPENTTD_ADMIN_PASSWORD: "super-secret-admin",
			LLM_API_KEY: "sk-live-secret-12345",
			LLM_MODEL: "gpt-4o-mini",
			LLM_BASE_URL: "https://example.invalid/v1",
		});
		const out = JSON.stringify(redactConfig(cfg));
		expect(out).not.toContain("super-secret-admin");
		expect(out).not.toContain("sk-live-secret-12345");
	});

	it("loadConfig generates a random strong default adminPassword when unset", () => {
		const a = loadConfig({});
		const b = loadConfig({});
		expect(a.adminPassword).not.toBe("openttd-admin");
		expect(a.adminPassword.length).toBeGreaterThanOrEqual(16);
		expect(a.adminPassword).not.toBe(b.adminPassword);
	});
});

describe("Phase 0a: WebServer localhost CSRF, CSWSH, Host, method & error hardening", () => {
	let srv: WebServer | null = null;

	afterEach(async () => {
		if (srv) {
			await srv.stop();
			srv = null;
		}
	});

	function rawRequest(
		port: number,
		opts: { method: string; path: string; headers?: Record<string, string>; body?: string },
	): Promise<{ status: number; body: string }> {
		return new Promise((resolve, reject) => {
			const req = http.request(
				{ host: "127.0.0.1", port, method: opts.method, path: opts.path, headers: opts.headers },
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(c as Buffer));
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
				},
			);
			req.on("error", reject);
			if (opts.body !== undefined) req.write(opts.body);
			req.end();
		});
	}

	async function startServer() {
		srv = new WebServer({
			port: 0,
			llm: { get: () => ({ ok: true }), save: () => ({ ok: true }) },
			catalog: {
				generatedAt: () => 1,
				providers: () => [{ id: "openai" }],
				models: () => [],
				refreshModels: async () => ({ models: [], problems: [], fetchedAt: 1 }),
				setCredential: () => undefined,
				deleteCredential: () => undefined,
			},
		});
		await srv.start();
		return srv.actualPort;
	}

	it("rejects non-loopback Host header with 403 (DNS rebinding guard)", async () => {
		const port = await startServer();
		const res = await rawRequest(port, {
			method: "GET",
			path: "/api/llm",
			headers: { host: "evil.example.com:8187" },
		});
		expect(res.status).toBe(403);
	});

	it("rejects cross-origin POST and simple-request CSRF content types", async () => {
		const port = await startServer();
		const crossOrigin = await rawRequest(port, {
			method: "POST",
			path: "/api/llm",
			headers: {
				origin: "https://evil.example",
				"content-type": "application/json",
			},
			body: JSON.stringify({ model: "x" }),
		});
		expect(crossOrigin.status).toBe(403);

		const crossSiteHeader = await rawRequest(port, {
			method: "POST",
			path: "/api/llm",
			headers: {
				"sec-fetch-site": "cross-site",
				"content-type": "application/json",
			},
			body: JSON.stringify({ model: "x" }),
		});
		expect(crossSiteHeader.status).toBe(403);

		const simpleTextPost = await rawRequest(port, {
			method: "POST",
			path: "/api/llm",
			headers: {
				origin: `http://127.0.0.1:${port}`,
				"content-type": "text/plain",
			},
			body: JSON.stringify({ model: "x" }),
		});
		expect(simpleTextPost.status).toBe(415);
	});

	it("rejects cross-origin WebSocket upgrade (CSWSH guard)", async () => {
		const port = await startServer();
		const status = await new Promise<number>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
				headers: { origin: "https://evil.example" },
			});
			ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
			ws.on("open", () => {
				ws.close();
				resolve(101);
			});
			ws.on("error", (err) => {
				// unexpected-response fires before error; ignore duplicate error if resolved
				if (!String(err).includes("Unexpected server response")) reject(err);
			});
		});
		expect(status).toBe(403);
	});

	it("requires POST for /api/llm/catalog/:id/refresh and rejects GET with 405", async () => {
		const port = await startServer();
		const getRes = await rawRequest(port, { method: "GET", path: "/api/llm/catalog/openai/refresh" });
		expect(getRes.status).toBe(405);
		const postRes = await rawRequest(port, { method: "POST", path: "/api/llm/catalog/openai/refresh" });
		expect(postRes.status).toBe(200);
	});

	it("returns 413 for oversized body and 400 for malformed JSON on credentials POST", async () => {
		const port = await startServer();
		const badJson = await rawRequest(port, {
			method: "POST",
			path: "/api/llm/credentials/openai",
			headers: { "content-type": "application/json" },
			body: "{not-json",
		});
		expect(badJson.status).toBe(400);

		const big = await rawRequest(port, {
			method: "POST",
			path: "/api/llm/credentials/openai",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ apiKey: "a".repeat(70 * 1024) }),
		});
		expect(big.status).toBe(413);
	});
});

describe("Phase 0a: FileCredentialStore concurrent safety & serve.ts lifecycle", () => {
	it("serializes concurrent writes across different providers without losing credentials", async () => {
		const dir = makeTmp();
		const file = path.join(dir, "credentials.json");
		const store = new FileCredentialStore(file);
		await Promise.all([
			store.modify("openai", async () => ({ type: "api_key", key: "k-openai" })),
			store.modify("anthropic", async () => ({ type: "api_key", key: "k-anthropic" })),
			store.modify("minimax-cn", async () => ({ type: "api_key", key: "k-minimax" })),
		]);
		store.set("google", { type: "api_key", key: "k-google" });
		const persisted = JSON.parse(readFileSync(file, "utf8")) as Record<string, { key: string }>;
		expect(Object.keys(persisted).sort()).toEqual(["anthropic", "google", "minimax-cn", "openai"]);
	});

	it("runServe.stop removes SIGINT/SIGTERM listeners and cancels planQueue", async () => {
		const dir = makeTmp();
		const cfg = loadConfig({ OPENTTD_DATA_DIR: dir });
		const beforeInt = process.listenerCount("SIGINT");
		const beforeTerm = process.listenerCount("SIGTERM");
		const handle = await runServe(cfg, {
			webPort: 0,
			launcher: async () => 0,
		});
		expect(process.listenerCount("SIGINT")).toBe(beforeInt + 1);
		expect(process.listenerCount("SIGTERM")).toBe(beforeTerm + 1);
		await handle.stop();
		expect(process.listenerCount("SIGINT")).toBe(beforeInt);
		expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
	});
});

describe("Phase 0a: live.html brainIsReal() invocation", () => {
	it("invokes brainIsReal() as a method rather than testing function truthiness", () => {
		const html = readFileSync(path.join(process.cwd(), "src/web/public/pages/live.html"), "utf8");
		expect(html).toContain(":class=\"brainIsReal() ? '' : 'warn'\"");
		expect(html).not.toContain(":class=\"brainIsReal ? '' : 'warn'\"");
	});
});
