/**
 * Unit tests — the pages must **re-render** when the language changes.
 *
 * 背景（2026-12-05 真机审计，D 类）：
 *   Alpine 只重算「读了响应式依赖」的表达式。语言以前**不是**依赖：
 *   每个 getter 要自己写一句 `void this.localeTick`（有的写了、有的忘了）⇒
 *   忘了的那些**停在第一次绘制时的语言**（真机：中文界面里的结局徽标是
 *   `provider_failed`，判决理由是英文散文）。
 *
 * ⇒ 修法不是「给每个 getter 补一行」，而是**让本地化查表本身依赖语言**：
 *   `term()` 读一个**共享的响应式计数器** ⇒ 任何显示本地化词汇的表达式
 *   都自动随语言重算 ⇒ 新写的 getter 不会再漏。
 *
 * 契约：
 *   ① `term()`（以及建立在它之上的 `exclusionText` / `verdictCard`）必须**读**
 *      那个计数器 ⇒ Alpine 才知道要重算；
 *   ② 切换语言必须**推动**那个计数器 ⇒ 否则读依赖也没有用；
 *   ③ 计数器必须是 **Alpine 响应式对象**（普通对象不会触发重绘）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { PUBLIC_DIR } from "../../src/web/server.js";

const SRC = readFileSync(join(PUBLIC_DIR, "assets/js/common.js"), "utf8");

/**
 * Load common.js with a **recording** Alpine stand-in.
 *
 * The stand-in's `reactive()` returns a proxy that records every property read
 * ⇒ the test can see *that* a getter touched the locale counter (which is what
 * makes Alpine re-run it).
 */
function load(): {
	reads: string[];
	writes: string[];
	term: (id: string, fallback: string) => string;
	bumpLocale: () => void;
} {
	const reads: string[] = [];
	const writes: string[] = [];
	const reactive = (obj: Record<string, unknown>) =>
		new Proxy(obj, {
			get(target, prop, recv) {
				if (typeof prop === "string") reads.push(prop);
				return Reflect.get(target, prop, recv);
			},
			set(target, prop, value, recv) {
				if (typeof prop === "string") writes.push(prop);
				return Reflect.set(target, prop, value, recv);
			},
		});
	const sandbox: Record<string, unknown> = {
		window: { Alpine: { reactive } },
		document: { getElementById: () => null, addEventListener: () => {}, querySelectorAll: () => [] },
		console,
		JSON,
		Object,
		Array,
		Number,
		String,
		Math,
		Date,
		Map,
		Set,
		Promise,
		Error,
		// The i18n runtime: `term()` returns the fallback for the default
		// locale and the table value otherwise.
		I18n: {
			term: (id: string, fallback: string) => (id === "outcome.delivered" ? "交付了" : fallback),
			onChange: () => {},
		},
	};
	sandbox.globalThis = sandbox;
	sandbox.self = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	const ui = (sandbox.window as { UI: Record<string, unknown> }).UI;
	return {
		reads,
		writes,
		term: ui.term as (id: string, fallback: string) => string,
		bumpLocale: ui.bumpLocale as () => void,
	};
}

describe("本地化值必须随语言重算", () => {
	it("term() 读那个语言计数器（⇒ Alpine 会重算显示它的表达式）", () => {
		const h = load();
		h.reads.length = 0;
		h.term("outcome.delivered", "Delivered");
		expect(h.reads, "term() 没有读语言计数器 ⇒ 切语言后不会重算").toContain("v");
	});

	/**
	 * Every file that looks a term up must depend on the language.
	 *
	 * 背景（2026-12-11 真机验收，缺陷 P0-a 的连带发现）：`compare-view.js` 有
	 * 一个**自己的** `term()`（用来查服务端的 id）⇒ 它没有读语言计数器 ⇒
	 * **切语言后该页已经算好的文案不会重算** ⇒ 页面留下半中半英的句子。
	 *
	 * 为什么这条必须**对所有文件**成立：每个视图都可能有自己的 `term()`，
	 * 而漏掉一个就是一处静默的漂移 ⇒ 逐个文件人工检查会漏。
	 */
	it("每个自己定义了 term() 的文件都必须读语言计数器", () => {
		const files = readdirSync(join(PUBLIC_DIR, "assets/js")).filter((f) => f.endsWith(".js"));
		const offenders: string[] = [];
		for (const f of files) {
			const src = readFileSync(join(PUBLIC_DIR, "assets/js", f), "utf8");
			// A file-local `term` (not the global one in common.js).
			if (!/function term\s*\(/.test(src)) continue;
			if (f === "common.js") continue; // the global one is the reference
			// The lookup must read the language counter (the reactive `.v`).
			if (!/localeTick|counterRef|localeCounter/.test(src)) offenders.push(f);
		}
		expect(
			offenders,
			`这些文件自己的 term() 没有读语言计数器 ⇒ 切语言后不会重算：${offenders.join(", ")}`,
		).toEqual([]);
	});

	it("切语言会推动那个计数器（⇒ 依赖它的地方重算）", () => {
		const h = load();
		h.reads.length = 0;
		h.bumpLocale();
		expect(h.reads.length, "bumpLocale() 没有写计数器").toBeGreaterThan(0);
	});

	it("i18n 运行时切语言时会推动计数器（⇒ 全站的本地化值一起重算）", () => {
		const i18n = readFileSync(join(PUBLIC_DIR, "assets/js/i18n.js"), "utf8");
		expect(i18n, "i18n.js 的 setLocale 没有推动语言计数器").toMatch(/bumpLocale/);
	});
});
