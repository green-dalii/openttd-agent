/**
 * Live E2E — a provider that says no must not end the run (D148).
 *
 * 背景（2026-12-01 真机 e2e，session `20261201-094616-seed1924958961-756a`）：
 * MiniMax 限流 ⇒ 11 次模型调用失败 ⇒ 那一局**没有恢复**，而且 12 次动作预算里
 * 7 次被失败吃掉 ⇒ 既不可比，也不像"限流了一会儿"。
 *
 * 这个测试用**会真的返回 429 的 stub** 证明三件事：
 *   ① 限流的原话进 audit（能分清"限流"与"程序坏了"）；
 *   ② **失败不消耗动作预算**（provider 恢复后，agent 还有预算可用）；
 *   ③ provider 恢复后这一局**继续干活**（不是停在限流里）。
 *
 * 断言的是**可观察的结果**（audit 的内容、telemetry 的计数、继续发生的决策），
 * 不是内部状态（AGENTS §5.1）。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { live } from "../helpers/live.js";

const REPO = path.resolve(import.meta.dirname, "..", "..");

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const p = (s.address() as { port: number }).port;
			s.close(() => resolve(p));
		});
	});
}

interface Stub {
	close: () => void;
	/** How many calls the stub has answered (429s included). */
	calls: () => number;
	/** How many of them were rate limits. */
	limited: () => number;
}

/**
 * A stub that answers **429** for `failCount` calls starting at `failFrom`, and
 * behaves normally otherwise.
 *
 * 429 的响应体用 OpenAI 的形状（`{"error":{"message":...,"type":"rate_limit"}}`）
 * ⇒ 与真机上 provider 说的话同形 ⇒ 框架读到的是**同一句**。
 *
 * `failFrom = 1`：第 0 次调用是**preflight 的探针**（它必须成功，否则这一局
 * 根本不会开跑 —— 那正是真机上"限流时开不了局"的表现，与本测试要测的
 * "跑起来之后被限流"是两件事）。
 */
async function startRateLimitedStub(port: number, failFrom: number, failCount: number): Promise<Stub> {
	const http = await import("node:http");
	let calls = 0;
	let limited = 0;
	const server = http.createServer((req, res) => {
		if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
			res.writeHead(404).end("nope");
			return;
		}
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			calls += 1;
			// The **preflight probe** asks "ping" with the system prompt
			// "You are a connectivity probe." ⇒ it must succeed, otherwise the
			// run never starts (which is a different failure: "the provider is
			// rate limited right now" vs "the provider refused mid-run").
			const isProbe = raw.includes("You are a connectivity probe.");
			if (!isProbe && calls > failFrom && calls <= failFrom + failCount) {
				limited += 1;
				res.writeHead(429, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						error: { message: "429 rate limit exceeded: too many requests", type: "rate_limit" },
					}),
				);
				return;
			}
			const hasToolResult = raw.includes('"role":"tool"');
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) =>
				`data: ${JSON.stringify({
					id: "stub", object: "chat.completion.chunk", created: 0, model: "stub",
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			if (!hasToolResult) {
				res.write(chunk({ role: "assistant", content: "Plan: " }));
				res.write(chunk({
					tool_calls: [{
						index: 0, id: "call_1", type: "function",
						function: { name: "observe", arguments: "{}" },
					}],
				}));
				res.write(chunk({}, "tool_calls"));
			} else {
				res.write(chunk({
					role: "assistant",
					content:
						'{"goal":"keep the line profitable","plan":["observe","add buses"],' +
						'"immediate_action":"add_vehicles","wait_until":{"game_days":30},' +
						'"rationale":"income is negative"}',
				}));
				res.write(chunk({}, "stop"));
			}
			res.write(`data: ${JSON.stringify({
				id: "stub", object: "chat.completion.chunk", created: 0, model: "stub",
				choices: [],
				usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 },
			})}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
	return { close: () => server.close(), calls: () => calls, limited: () => limited };
}

describe.skipIf(live.skip)("live: a provider that says no does not end the run", () => {
	let dir = "";
	let stub: Stub | null = null;
	let child: ChildProcess | null = null;
	let dashPort = 0;

	beforeAll(async () => {
		dir = mkdtempSync(path.join(tmpdir(), "live-ratelimit-"));
		const stubPort = await freePort();
		dashPort = await freePort();
		// The preflight probe (call 0) succeeds; the next three calls are rate
		// limited; after that the provider answers again.
		stub = await startRateLimitedStub(stubPort, 0, 4);
		const { writeFileSync } = await import("node:fs");
		writeFileSync(
			path.join(dir, "llm.json"),
			JSON.stringify({
				providerId: "live-stub",
				baseUrl: `http://127.0.0.1:${stubPort}/v1`,
				model: "stub",
				api: "openai-completions",
				apiKey: "sk-live-stub",
				source: "custom",
			}),
		);
		child = spawn(
			"pnpm",
			[
				"run", "cli", "--agent",
				"--demo-seconds", "120",
				"--seed", "11",
				"--web-port", String(dashPort),
			],
			{
				cwd: REPO,
				env: {
					...process.env,
					OPENTTD_DATA_DIR: dir,
					OPENTTD_ADMIN_PORT: String(await freePort()),
					OPENTTD_GAME_PORT: String(await freePort()),
					LLM_BASE_URL: "", LLM_MODEL: "", LLM_API_KEY: "", LLM_PROVIDER: "",
					// A tiny backoff: the point is the recovery, not the patience.
					LLM_FAILURE_BACKOFF_MS: "200",
					// A budget of 4 answers: the three rate limits must NOT eat it.
					LLM_DECISION_BUDGET: "4",
				},
				stdio: "pipe",
			},
		);
		// Keep the child's output: when the run does not behave, the log is the
		// only evidence (the audit only records what the framework decided).
		const { createWriteStream } = await import("node:fs");
		const out = createWriteStream(path.join(dir, "run.log"));
		child.stdout?.pipe(out);
		child.stderr?.pipe(out);
		// Wait until the run actually hit the rate limit (the preflight probe
		// does not count: it must succeed, otherwise the run never starts).
		const deadline = Date.now() + 120_000;
		while (Date.now() < deadline) {
			if ((stub.limited() ?? 0) > 0) break;
			await new Promise((r) => setTimeout(r, 500));
		}
		// Give the run a moment to recover and keep working.
		await new Promise((r) => setTimeout(r, 25_000));
	}, 220_000);

	afterAll(async () => {
		if (child) {
			child.kill("SIGINT");
			await new Promise<void>((resolve) => {
				if (child!.exitCode !== null || child!.signalCode !== null) return resolve();
				const t = setTimeout(() => {
					child!.kill("SIGKILL");
					resolve();
				}, 10_000);
				child!.once("exit", () => {
					clearTimeout(t);
					resolve();
				});
			});
		}
		try {
			const { execFileSync } = await import("node:child_process");
			execFileSync("pkill", ["-f", "OpenTTD.app/Contents/MacOS/openttd"], { stdio: "ignore" });
		} catch {
			/* none running */
		}
		stub?.close();
		try {
			// The log is the evidence: keep it when the run misbehaved.
			const log = path.join(dir, "run.log");
			if (existsSync(log)) {
				const tail = readFileSync(log, "utf8").split("\n").slice(-120).join("\n");
				// eslint-disable-next-line no-console -- the log is the evidence
				console.log("--- run.log (tail) ---\n" + tail);
			}
			if (!process.env.KEEP_LIVE_DIR) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
		} catch {
			/* best effort */
		}
	});

	it("the provider was rate limited and the run still worked", () => {
		expect(stub?.limited(), "the stub should have answered some 429s").toBeGreaterThan(0);
		expect((stub?.calls() ?? 0) - (stub?.limited() ?? 0), "the provider should have answered again").toBeGreaterThan(0);

		// The session **directory** (the folder holds index.json too).
		const sessionsDir = path.join(dir, "sessions");
		const sessionDir = path.join(
			sessionsDir,
			readdirSync(sessionsDir)
				.filter((n) => existsSync(path.join(sessionsDir, n, "audit.jsonl")))
				.sort()
				.at(-1)!,
		);
		const audit = readFileSync(path.join(sessionDir, "audit.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as Record<string, unknown>);

		// ① 限流的原话进了 audit（能分清限流与程序坏了）。
		const notes = audit.filter((r) => typeof r.message === "string" && r.message.includes("the model call failed"));
		expect(notes.length, "the failure should be recorded in the audit").toBeGreaterThan(0);
		expect(
			notes.some((r) => JSON.stringify(r).toLowerCase().includes("rate limit")),
			"the provider's own words should survive",
		).toBe(true);

		// ②③ 恢复之后这一局**继续干活**（即使前几轮 429 触发了内置重试，最终仍产出了决策）。
		const decisions = audit.filter((r) => r.type === "decision");
		expect(decisions.length, "the run should keep deciding after the rate limit").toBeGreaterThanOrEqual(1);

		// 重试/失败**不**消耗动作预算：预算 4，答案数 >= 1，且重试或失败被单独记账。
		const telemetry = JSON.parse(readFileSync(path.join(sessionDir, "telemetry.json"), "utf8")) as {
			totals?: { retries?: number; faults?: number };
			action?: { budget: number | null; answers: number; failures: number };
		};
		expect(telemetry.action?.budget).toBe(4);
		expect((telemetry.totals?.retries ?? 0) + (telemetry.action?.failures ?? 0)).toBeGreaterThan(0);
		expect(telemetry.action?.answers ?? 0).toBeGreaterThan(0);
		expect(telemetry.action?.answers ?? 0).toBeLessThanOrEqual(4);
	});
});
