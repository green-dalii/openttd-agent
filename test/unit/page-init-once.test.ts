/**
 * 一个页面的 `init()` 只能跑**一次**。
 *
 * 现象（2026-12-08 真机浏览器测量）：Live 页在**一局真机运行**中以
 * **8,205 次 DOM 变更/秒** churn（真实 Chrome + 真实 runtime + 真实事件流）。
 * 审计当年记的坏值是 12.5k/s ⇒ **修复没有生效**。
 *
 * 根因：Alpine **自动调用**数据对象上的 `init()`（vendored 源码里：
 * `hasOwnProperty("init") && typeof t.init == "function" && W[e].init()`），
 * 而页面**又**写了 `x-init="init()"` ⇒ **init 跑两次** ⇒ Live 页开了**两条
 * WebSocket** ⇒ **每个事件帧到达两次** ⇒ 页面的事件列表里出现**重复的
 * `seq`** ⇒ `x-for :key="ev.seq"` 的 key **重复** ⇒ Alpine 只能**整段拆掉重建**
 * ⇒ 每帧几千次节点操作（实测 `OL.events` 一项就 14k/10s 的 added+removed）。
 *
 * 规则：页面**不写** `x-init="init()"`（Alpine 已经调用了）；**守卫**在这里，
 * 因为这是**只有真实浏览器能看见**的缺陷（两条连接 ⇒ 两份数据 ⇒ 重复的 key），
 * 而单测看不见「开了几条连接」。
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const PAGES_DIR = join(PUBLIC_DIR, "pages");

function pageFiles(): string[] {
	return readdirSync(PAGES_DIR)
		.filter((f) => f.endsWith(".html"))
		.map((f) => join(PAGES_DIR, f));
}

describe("页面的 init 只跑一次", () => {
	it("页面里不写 x-init=\"init()\"（Alpine 会自动调用 init）", () => {
		const offenders: string[] = [];
		for (const f of pageFiles()) {
			const src = readFileSync(f, "utf8");
			if (/x-init\s*=\s*["']init\(\)["']/.test(src)) offenders.push(f);
		}
		expect(
			offenders,
			`这些页面写了 x-init="init()"，而 Alpine 会自动调用 init() ⇒ init 跑两次：${offenders.join(", ")}`,
		).toEqual([]);
	});

	it("每个注册的数据提供者都定义了 init（Alpine 会自动调用它）", () => {
		// The mirror image: if a provider has no init(), Alpine calls nothing —
		// and the page must not add one by hand either (see the guard above).
		const providers = ["compare", "evolution", "live", "providers", "sessions"];
		const missing: string[] = [];
		for (const p of providers) {
			const src = readFileSync(join(PUBLIC_DIR, "assets/js", `${p}.js`), "utf8");
			if (!/Alpine\.data\(/.test(src)) missing.push(`${p}: not registered`);
			else if (!/\binit\(\)\s*\{/.test(src)) missing.push(`${p}: no init()`);
		}
		expect(missing, `这些提供者没有可被自动调用的 init：${missing.join(", ")}`).toEqual([]);
	});
});
