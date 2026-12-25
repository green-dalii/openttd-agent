/**
 * The admin client must survive OpenTTD's self-boot window, and the observer
 * must not die when the socket drops.
 *
 * 事实（2026-10-07 真机，见 admin-client.ts 的注释）：OpenTTD 15.3 的 admin 端口在
 * 地图生成期间就会监听，**裸 socket 会被踢**（ECONNRESET / write EPIPE 交替出现）
 * ⇒ 谁想要一个**可用**的 admin 会话，谁就得等 ServerWelcome（`connectAuthed`）。
 * 2026-11-29 真机复现：watch 模式用裸 `connect()` ⇒ EPIPE ⇒ 观察进程直接死掉
 * （`fatal: cannot send 3 while status=closed`）⇒ 整条观测链断在半路。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startEconomyPoll } from "../../src/game/economy-poll.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");

/** Files that build an AdminClient and therefore must handshake before using it. */
const ADMIN_CLIENT_CALLERS = [
	"src/game/runner.ts",
	"src/agent/runner.ts",
	"src/cli/run.ts",
];

describe("the admin connection path", () => {
	it("every caller that builds an AdminClient waits for the handshake", () => {
		for (const rel of ADMIN_CLIENT_CALLERS) {
			const src = readFileSync(join(repoRoot, rel), "utf8");
			expect(src, `${rel} must handshake (connectAuthed)`).toContain("connectAuthed(");
		}
	});

	it("no caller uses the bare connect() (it is reset during OpenTTD's self-boot)", () => {
		for (const rel of ADMIN_CLIENT_CALLERS) {
			const src = readFileSync(join(repoRoot, rel), "utf8");
			const bare = src.match(/\.connect\(\s*\d/g) ?? [];
			expect(bare, `${rel} must not call the bare connect()`).toEqual([]);
		}
	});
});

describe("the economy poll", () => {
	const fakeWorld = (ids: number[]): { snapshot: () => { companies: Map<number, unknown> } } => ({
		snapshot: () => ({ companies: new Map(ids.map((id) => [id, {}])) }),
	});

	it("does nothing while the socket is down (the client reconnects on its own)", async () => {
		let called = 0;
		const client = {
			isAuthed: () => false,
			pollCompanyEconomy: () => {
				called++;
			},
			poll: () => {
				called++;
			},
		};
		const poll = startEconomyPoll(client, fakeWorld([1, 2]), 5);
		await new Promise((r) => setTimeout(r, 40));
		poll.stop();
		expect(called).toBe(0);
	});

	it("polls every company and the date once the session is up", async () => {
		const seen: string[] = [];
		const client = {
			isAuthed: () => true,
			pollCompanyEconomy: (id: number) => {
				seen.push(`economy:${id}`);
			},
			poll: (type: number, id: number) => {
				seen.push(`poll:${type}:${id}`);
			},
		};
		const poll = startEconomyPoll(client, fakeWorld([7, 9]), 5);
		await new Promise((r) => setTimeout(r, 40));
		poll.stop();
		expect(seen).toContain("economy:7");
		expect(seen).toContain("economy:9");
		expect(seen.some((s) => s.startsWith("poll:"))).toBe(true);
	});

	it("a failing poll does not take the observer down", async () => {
		const client = {
			isAuthed: () => true,
			pollCompanyEconomy: () => {
				throw new Error("socket closed");
			},
			poll: () => {
				throw new Error("socket closed");
			},
		};
		const poll = startEconomyPoll(client, fakeWorld([1]), 5);
		await new Promise((r) => setTimeout(r, 40));
		expect(() => poll.stop()).not.toThrow();
	});
});

describe("观察模式的回调不能撞上未初始化的绑定", () => {
	it("SessionStore 必须在 AdminClient **之前**创建（回调在 connect 期间就会触发）", () => {
		const src = readFileSync(join(repoRoot, "src/game/runner.ts"), "utf8");
		const storeAt = src.indexOf("deps.createSession()");
		const clientAt = src.indexOf("new AdminClient(");
		expect(storeAt, "runner.ts must create the Session handle via deps.createSession()").toBeGreaterThanOrEqual(0);
		expect(clientAt, "runner.ts must create the AdminClient").toBeGreaterThanOrEqual(0);
		expect(
			storeAt,
			"the session store must exist before the client: the client's callbacks fire during connect()",
		).toBeLessThan(clientAt);
	});
});
