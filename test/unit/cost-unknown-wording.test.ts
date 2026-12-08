/**
 * Unit tests — an unknown cost must say **why** it is unknown.
 *
 * 背景（DASHBOARD-VISUALIZATION-PLAN P2-6 / F1–F2，2026-12-05）：模型没有价目表
 * ⇒ 花费永远是「未知」。但「未知」这个字眼**没有说是哪件事未知** ⇒ 读者会把
 * 旁边的 token 数当成钱（两者在同一列里，F2）。
 *
 * ⇒ 规则：**花费未知时写明「未知（没有价目表）」**，而且**花费与 token 必须
 *   分开**（一个是钱，一个是 token）。
 *
 * 本文件锁住两件事：
 *   ① `fmtCostKnown(false)` 的措辞里带**原因**（"no price table"）；
 *   ② 局表摘要里**花费与 token 各有自己的标签**（不是两个裸数字并排）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { PUBLIC_DIR } from "../../src/web/server.js";

const COMMON = readFileSync(join(PUBLIC_DIR, "assets/js/common.js"), "utf8");
const SESSIONS = readFileSync(join(PUBLIC_DIR, "assets/js/sessions.js"), "utf8");
const LOCALES = readFileSync(join(PUBLIC_DIR, "assets/js/locales.js"), "utf8");

/** Load common.js and read `fmtCostKnown`. */
function costText(costKnown: boolean | undefined): string {
	const sandbox: Record<string, unknown> = {
		window: {},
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
		Intl,
		Promise,
		Error,
	};
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(COMMON, sandbox);
	const ui = (sandbox.window as { UI: Record<string, unknown> }).UI;
	return (ui.fmtCostKnown as (n: number, known?: boolean) => string)(0, costKnown);
}

describe("花费未知时要说清是「没有价目表」", () => {
	it("costKnown=false 的措辞带原因（不是光秃秃的 unknown）", () => {
		const text = costText(false);
		expect(text, "花费未知时必须说明原因").toMatch(/no price table/i);
	});

	it("costKnown=true 时照常给钱（没有价目表的措辞不污染正常读数）", () => {
		expect(costText(true)).toMatch(/^\$/);
	});

	it("中文词表里有这条措辞（否则中文界面还是英文）", () => {
		expect(LOCALES).toMatch(/no price table/);
	});

	it("局表摘要里花费与 token 分开写（读者不会把 token 当成钱）", () => {
		// The summary is one line: `... tok · cost`. Both must carry their own
		// word, so the reader can tell the two apart without the legend.
		expect(SESSIONS, "摘要里的花费没有自己的标签").toMatch(/cost/);
		expect(SESSIONS, "摘要里的 token 没有自己的标签").toMatch(/tok/);
	});
});

describe("花费未知的措辞在**整句里**也要翻得动（2026-12-06 真机）", () => {
	/**
	 * Load the real page stack (i18n engine + both word tables + common.js)
	 * and ask it for the phrase.
	 *
	 * Why the real stack: the leak was **invisible** to the old unit tests
	 * because they only checked that the phrase exists in the table. The phrase
	 * existed — but the table's exact-match rule needs the **whole** text node,
	 * so a phrase glued into a longer sentence (the run summary) never matched
	 * ⇒ "花费 unknown (no price table)" stayed English in the Chinese UI.
	 *
	 * The fix is therefore **by id**: the phrase is resolved *before* the
	 * sentence is composed ⇒ it is already in the reader's language wherever
	 * it lands.
	 */
	function costTextIn(locale: "zh" | "en"): string {
		const sandbox: Record<string, unknown> = {
			console, JSON, Object, Array, Number, String, Math, Date, RegExp, Map, Set, Intl,
			document: {
				readyState: "complete",
				addEventListener() {},
				querySelectorAll() { return []; },
				body: {},
				documentElement: { setAttribute() {} },
				createTreeWalker() { return { nextNode() { return false; } }; },
			},
			localStorage: { getItem() { return null; }, setItem() {} },
			NodeFilter: { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
		};
		sandbox.window = sandbox;
		sandbox.globalThis = sandbox;
		vm.createContext(sandbox);
		vm.runInContext(readFileSync(join(PUBLIC_DIR, "assets/js/locales.js"), "utf8"), sandbox);
		vm.runInContext(readFileSync(join(PUBLIC_DIR, "assets/js/terms.js"), "utf8"), sandbox);
		vm.runInContext(readFileSync(join(PUBLIC_DIR, "assets/js/i18n.js"), "utf8"), sandbox);
		vm.runInContext(COMMON, sandbox);
		const win = sandbox.window as {
			I18n: { setLocale(l: string): void };
			UI: { fmtCostKnown(n: number, known?: boolean): string };
		};
		win.I18n.setLocale(locale);
		return win.UI.fmtCostKnown(0, false);
	}

	it("中文界面里这句话**本身**就是中文（⇒ 嵌进整句也已经是中文）", () => {
		const zh = costTextIn("zh");
		expect(zh, "中文界面里「花费未知」必须是中文").not.toMatch(/unknown/);
		expect(zh).toMatch(/未知/);
		expect(zh).toMatch(/价目表/);
	});

	it("英文界面原样保留（不能为了中文把英文弄坏）", () => {
		expect(costTextIn("en")).toContain("unknown (no price table)");
	});
});

describe("「为什么未知」有两种（P3-4）", () => {
	function costTextIn(locale: "zh" | "en", reason?: string): string {
		const sandbox: Record<string, unknown> = {
			console, JSON, Object, Array, Number, String, Math, Date, RegExp, Map, Set, Intl,
			document: {
				readyState: "complete",
				addEventListener() {},
				querySelectorAll() { return []; },
				body: {},
				documentElement: { setAttribute() {} },
				createTreeWalker() { return { nextNode() { return false; } }; },
			},
			localStorage: { getItem() { return null; }, setItem() {} },
			NodeFilter: { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
		};
		sandbox.window = sandbox;
		sandbox.globalThis = sandbox;
		vm.createContext(sandbox);
		vm.runInContext(readFileSync(join(PUBLIC_DIR, "assets/js/locales.js"), "utf8"), sandbox);
		vm.runInContext(readFileSync(join(PUBLIC_DIR, "assets/js/terms.js"), "utf8"), sandbox);
		vm.runInContext(readFileSync(join(PUBLIC_DIR, "assets/js/i18n.js"), "utf8"), sandbox);
		vm.runInContext(COMMON, sandbox);
		const win = sandbox.window as {
			I18n: { setLocale(l: string): void };
			UI: { fmtCostKnown(n: number, known?: boolean, reason?: string): string };
		};
		win.I18n.setLocale(locale);
		return win.UI.fmtCostKnown(0, false, reason);
	}

	it("半张价目表 ⇒ 说的是「不完整」，不是「没有价目表」", () => {
		const text = costTextIn("en", "incomplete_price_table");
		expect(text).toMatch(/input and output/);
		expect(text, "不能说「没有价目表」—— 操作者明明写了").not.toMatch(/no price table/);
	});

	it("中文界面里这个原因也是中文", () => {
		const zh = costTextIn("zh", "incomplete_price_table");
		expect(zh, "中文界面里必须说清楚缺的是哪一半").not.toMatch(/unknown/);
		expect(zh).toMatch(/未知/);
		expect(zh).toMatch(/input/);
		expect(zh).toMatch(/output/);
	});

	it("没有价目表 ⇒ 仍是原来那句（不回归）", () => {
		expect(costTextIn("en", "no_price_table")).toContain("unknown (no price table)");
		expect(costTextIn("en", undefined)).toContain("unknown (no price table)");
	});
});
