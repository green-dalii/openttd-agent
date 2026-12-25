/**
 * Unit tests — startup preflight (docs/STARTUP-AND-LIFECYCLE.md §2).
 *
 * 职责: 锁定「先决条件不满足就不许启动」的判定与**副作用前的顺序**。
 *   纯测试：临时目录 + 注入的探测函数，不 spawn 游戏、不联网。
 * 禁止: 在此发起真实网络请求（LLM 探测用注入的 stub）。
 */

import { beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { runPreflight, formatPreflight } from "../../src/agent/preflight.js";
import { scrubSecret } from "../../src/agent/provider.js";
import { applyLlmSettingsFile } from "../../src/agent/llm-settings.js";
import { loadConfig } from "../../src/config.js";

function tmp(): string {
	return mkdtempSync(path.join(tmpdir(), "preflight-"));
}

/**
 * Allocate two ephemeral free TCP ports on 127.0.0.1 so preflight tests never
 * collide with a live OpenTTD run on 3977/3979 and never depend on `lsof`.
 */
let freeAdminPort = 3977;
let freeGamePort = 3979;

async function reserveFreePort(): Promise<number> {
	const srv = createServer();
	await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
	const port = (srv.address() as { port: number }).port;
	await new Promise<void>((res) => srv.close(() => res()));
	return port;
}

beforeAll(async () => {
	freeAdminPort = await reserveFreePort();
	freeGamePort = await reserveFreePort();
	while (freeGamePort === freeAdminPort) {
		freeGamePort = await reserveFreePort();
	}
});

/**
 * A config whose binary points at a real executable (node itself), passed
 * through the same merge the CLI uses (llm.json -> env overrides).
 */
function cfgFor(dir: string, over: Record<string, string> = {}) {
	return applyLlmSettingsFile(
		loadConfig({
			OPENTTD_DATA_DIR: dir,
			OPENTTD_BINARY: process.execPath,
			OPENTTD_ADMIN_PORT: String(freeAdminPort),
			OPENTTD_GAME_PORT: String(freeGamePort),
			...over,
		}),
	);
}

describe("preflight (ephemeral ports)", () => {
	it("fails on a missing OpenTTD binary and says how to fix it", async () => {
		const dir = tmp();
		try {
			const cfg = cfgFor(dir, { OPENTTD_BINARY: path.join(dir, "nope-openttd") });
			const r = await runPreflight(cfg, { mode: "watch" });
			expect(r.ok).toBe(false);
			const binary = r.checks.find((c) => c.id === "binary")!;
			expect(binary.status).toBe("fail");
			expect(binary.hint).toMatch(/OPENTTD_BINARY/);
			expect(formatPreflight(r)).toMatch(/ERROR|✗/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails when the binary is not executable", async () => {
		const dir = tmp();
		try {
			const bin = path.join(dir, "not-exec");
			writeFileSync(bin, "#!/bin/sh\n");
			chmodSync(bin, 0o644);
			const r = await runPreflight(cfgFor(dir, { OPENTTD_BINARY: bin }), { mode: "watch" });
			expect(r.checks.find((c) => c.id === "binary")!.status).toBe("fail");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("creates and verifies the data dir is writable", async () => {
		const dir = path.join(tmp(), "nested", "data");
		const base = path.dirname(dir);
		try {
			const r = await runPreflight(cfgFor(dir), { mode: "watch" });
			expect(r.checks.find((c) => c.id === "dataDir")!.status).toBe("pass");
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("fails when a required port is already taken", async () => {
		const dir = tmp();
		const blocker = createServer();
		await new Promise<void>((res) => blocker.listen(0, "127.0.0.1", () => res()));
		const taken = (blocker.address() as { port: number }).port;
		try {
			const r = await runPreflight(
				cfgFor(dir, { OPENTTD_ADMIN_PORT: String(taken), OPENTTD_GAME_PORT: String(taken + 1) }),
				{ mode: "watch" },
			);
			const ports = r.checks.find((c) => c.id === "ports")!;
			expect(ports.status).toBe("fail");
			expect(ports.detail).toContain(String(taken));
			expect(ports.hint).toMatch(/OPENTTD_ADMIN_PORT|process/i);
		} finally {
			await new Promise<void>((res) => blocker.close(() => res()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("requires a configured LLM in agent mode (this is the whole point)", async () => {
		const dir = tmp();
		try {
			// Nothing configured: no provider, no model, no env key.
			const r = await runPreflight(cfgFor(dir), { mode: "agent" });
			expect(r.ok).toBe(false);
			const llm = r.checks.find((c) => c.id === "llmConfigured")!;
			expect(llm.status).toBe("fail");
			expect(llm.hint).toMatch(/Providers|LLM_PROVIDER|--offline-demo/);
			// and it must be blunt that no simulation will start
			expect(formatPreflight(r)).toMatch(/refus|abort|not start|ERROR/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("lets an explicit offline demo bypass the LLM requirement", async () => {
		const dir = tmp();
		try {
			const r = await runPreflight(cfgFor(dir), { mode: "agent", offlineDemo: true });
			const llm = r.checks.find((c) => c.id === "llmConfigured")!;
			expect(llm.status).toBe("warn"); // allowed, but called out
			expect(r.ok).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does NOT require an LLM in watch mode (pure observation)", async () => {
		const dir = tmp();
		try {
			const r = await runPreflight(cfgFor(dir), { mode: "watch" });
			expect(r.checks.some((c) => c.id === "llmConfigured")).toBe(false);
			expect(r.ok).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("probes the real brain and reports an unreachable endpoint as a failure", async () => {
		const dir = tmp();
		try {
			// A custom endpoint on a closed port: configured but not reachable.
			writeFileSync(
				path.join(dir, "llm.json"),
				JSON.stringify({
					providerId: "dead",
					baseUrl: "http://127.0.0.1:1/v1",
					model: "x",
					api: "openai-completions",
					source: "custom",
				}),
			);
			const r = await runPreflight(cfgFor(dir), { mode: "agent", llmProbeTimeoutMs: 1500 });
			expect(r.ok).toBe(false);
			const reach = r.checks.find((c) => c.id === "llmReachable")!;
			expect(reach.status).toBe("fail");
			// The message must never contain a key.
			expect(reach.detail + (reach.hint ?? "")).not.toMatch(/sk-/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never leaks a key into the rendered report", async () => {
		const dir = tmp();
		try {
			const cfg = applyLlmSettingsFile(
				loadConfig({
					OPENTTD_DATA_DIR: dir,
					OPENTTD_BINARY: process.execPath,
					LLM_BASE_URL: "http://127.0.0.1:1/v1",
					LLM_MODEL: "x",
					LLM_API_KEY: "sk-super-secret-value",
				}),
			);
			const r = await runPreflight(cfg, { mode: "agent", llmProbeTimeoutMs: 1200 });
			expect(formatPreflight(r)).not.toContain("sk-super-secret-value");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips non-safety checks with skipUnsafe but still blocks on the binary", async () => {
		const dir = tmp();
		try {
			const cfg = cfgFor(dir, { OPENTTD_BINARY: path.join(dir, "missing") });
			const r = await runPreflight(cfg, { mode: "watch", skipUnsafe: true });
			// binary is safety-critical => still checked and still failing
			expect(r.checks.find((c) => c.id === "binary")!.status).toBe("fail");
			expect(r.ok).toBe(false);
			// ports is not => skipped
			expect(r.checks.find((c) => c.id === "ports")!.status).toBe("skip");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("warns (not fails) when GameScript files are missing", async () => {
		const dir = tmp();
		try {
			const r = await runPreflight(cfgFor(dir), { mode: "watch" });
			const gs = r.checks.find((c) => c.id === "gsFiles")!;
			expect(["warn", "pass"]).toContain(gs.status);
			expect(r.ok).toBe(true); // a warning must never block a start
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs checks in a deterministic order with the binary first", async () => {
		const dir = tmp();
		try {
			const r = await runPreflight(cfgFor(dir), { mode: "agent" });
			expect(r.checks[0]!.id).toBe("binary");
			// fast, cheap checks precede the network probe
			const ids = r.checks.map((c) => c.id);
			expect(ids.indexOf("llmConfigured")).toBeLessThan(ids.indexOf("llmReachable"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never creates a session or spawns anything when it fails", async () => {
		const dir = tmp();
		try {
			// No binary, no LLM: the failure must be the ONLY outcome.
			const r = await runPreflight(
				loadConfig({ OPENTTD_DATA_DIR: dir, OPENTTD_BINARY: "/nonexistent" }),
				{ mode: "agent" },
			);
			expect(r.ok).toBe(false);
			// sessions/ is created by SessionStore, never by preflight
			expect(existsSync(path.join(dir, "sessions"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("key safety (scrubSecret)", () => {
	it("eliminates a secret echoed back in provider error text", () => {
		// Providers sometimes include the credential in their error body; it must
		// never reach a terminal or a log.
		const msg = "401 unauthorized: key sk-abcdef123456 rejected";
		expect(scrubSecret(msg, "sk-abcdef123456")).toBe("401 unauthorized: key <redacted> rejected");
		// nothing to scrub => unchanged
		expect(scrubSecret(msg, "")).toBe(msg);
		// too short to be a real secret: left alone rather than mangling the text
		expect(scrubSecret("error abc", "abc")).toBe("error abc");
		// every occurrence is removed, not just the first
		expect(scrubSecret("a sk-zzzzzz b sk-zzzzzz", "sk-zzzzzz")).toBe("a <redacted> b <redacted>");
	});
});
