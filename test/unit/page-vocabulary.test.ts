/**
 * Unit tests — the pages' own words are translated **by id**, and every id has
 * a Chinese entry.
 *
 * 背景（2026-12-05 真机审计，D 类）：
 *   中文界面里剩下的英文来自两处：
 *   ① **服务端拥有的词**（排除原因、结局类、判决理由）—— 已在服务端带 id；
 *   ② **页面自己的词**（"stopped (paused) — exclude"、"token cap reached"）——
 *      它们是英文字面量 ⇒ 中文界面照抄。
 *
 * ⇒ 这里锁住两条：
 *   - 页面里每个 `term("...")` 的**静态 id** 都必须有中文词条（漏一个就默默
 *     回落成英文，而且没人知道）；
 *   - **回退文案不许是原始 id**（英文界面显示 `not_measured` 这种代码就是漏）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const ASSETS = join(PUBLIC_DIR, "assets/js");

/** The page modules that render words. */
const PAGE_MODULES = [
	"common.js",
	"sessions-view.js",
	"sessions.js",
	"compare-view.js",
	"evolution-view.js",
	"evolution.js",
	"live-view.js",
	"live.js",
	// The provider page's sentences (the model list's freshness, the key
	// button) — they carry numbers, so they are templates by id.
	"providers-view.js",
	// The provider page's **controller** (toasts + notes) and the Configure
	// page's **view** (the start-run feedback) — same rule (2026-12-13).
	"providers.js",
	"configure-view.js",
];

/** Read the two vocabulary tables (the Chinese side of the front end). */
function vocab(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of ["terms.js", "locales.js"]) {
		const src = readFileSync(join(ASSETS, file), "utf8");
		const re = /"([^"\\]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(src))) out[m[1]!] = m[2]!;
	}
	return out;
}

/** The static ids a module looks up (`term("x.y", …)`); dynamic ones are skipped. */
function staticTermIds(src: string): string[] {
	const ids: string[] = [];
	const re = /\bterm\(\s*"([a-z][A-Za-z0-9_]*\.[A-Za-z0-9_.]+)"/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(src))) ids.push(m[1]!);
	return ids;
}

describe("页面自己的词：按 id 翻，且每个 id 都有中文词条", () => {
	it("页面里每个静态 term id 都有中文词条（漏一个就默默回落成英文）", () => {
		const v = vocab();
		const missing: string[] = [];
		for (const file of PAGE_MODULES) {
			const src = readFileSync(join(ASSETS, file), "utf8");
			for (const id of staticTermIds(src)) {
				if (!v[id]) missing.push(`${file}: ${id}`);
			}
		}
		expect(missing, `这些 id 没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("回退文案不许是原始 id（英文界面显示 provider_failed 这种代码就是漏）", () => {
		const offenders: string[] = [];
		for (const file of PAGE_MODULES) {
			const src = readFileSync(join(ASSETS, file), "utf8");
			// term(`outcome.${cls}`, cls) — the fallback is the raw id.
			const re = /term\(\s*`[^`]*\$\{[^}]*\}`\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g;
			let m: RegExpExecArray | null;
			while ((m = re.exec(src))) {
				const fallback = m[1]!;
				// A camelCase/local variable is fine; a snake_case id is not.
				if (/^[a-z]+_[a-z_]+$/.test(fallback)) offenders.push(`${file}: ${fallback}`);
			}
		}
		expect(offenders, `这些回退文案是原始 id：${offenders.join(", ")}`).toEqual([]);
	});

	it("四态的英文措辞是词，不是 id", () => {
		const src = readFileSync(join(ASSETS, "common.js"), "utf8");
		const words = src.match(/const VERDICT_STATE_WORDS = \{[\s\S]*?\};/);
		expect(words, "common.js 缺少四态的英文措辞").toBeTruthy();
		for (const state of ["measured", "not_measured", "failed", "excluded"]) {
			expect(words![0]).toContain(state);
		}
		// "not_measured" must not be its own English wording.
		expect(words![0]).not.toMatch(/not_measured:\s*"not_measured"/);
	});
});

/** Keep the module list honest: a new page module must be checked too. */
describe("词汇表的覆盖面", () => {
	it("每个按 id 翻词的模块都在守卫清单里（漏一个模块 = 漏一批词）", () => {
		const files = readdirSync(ASSETS).filter((f) => f.endsWith(".js"));
		const known = new Set(PAGE_MODULES);
		const missing = files.filter((f) => {
			if (known.has(f)) return false;
			const src = readFileSync(join(ASSETS, f), "utf8");
			// Only the modules that look words up by id matter here.
			return /\bterm\(\s*"[a-z][A-Za-z0-9_]*\./.test(src);
		});
		expect(missing, `这些模块按 id 翻词但不在守卫清单里：${missing.join(", ")}`).toEqual([]);
	});
});

/**
 * The server's **own** words must have a Chinese entry **by id** (2026-12-09).
 *
 * 背景（真机）：中文界面上出现了 "measurement window never opened" —— 服务端的
 * 排除原因有 id，页面却去**整串匹配**英文散文 ⇒ 漏一条就漏一句英文。
 *
 * ⇒ 规则：服务端每一个排除 id 都必须有 `exclusion.<id>` 词条；页面按 id 查表，
 * **不**把服务端的散文复制进 `locales.js` 当第二份规范文案。
 */
describe("服务端排除原因的 id 必须有中文词条", () => {
	it("每一个 run 级排除 id 都有 `exclusion.<id>` 词条", async () => {
		const { METRIC_EXCLUSION_IDS } = await import("../../src/evolution/metrics.js");
		const table = vocab();
		const missing = METRIC_EXCLUSION_IDS.filter((id) => !table[`exclusion.${id}`]);
		expect(missing, `这些排除 id 没有中文词条（页面会漏出英文）：${missing.join(", ")}`).toEqual([]);
	});

	/**
	 * The comparison queue's cell statuses are a **closed set from the server**.
	 *
	 * 背景（2026-12-11 全面审计，缺陷 P0-a）：服务端新增了 `rate_limited`
	 * （配额用完 ⇒ 那一格**没跑成** ⇒ 缺样本）。如果页面把它当字符串直接显示，
	 * 读者会看到 `rate_limited` —— 一个 raw id，**不是可读的事实**。
	 */
	it("比较队列的每个格子状态都有中文词条（页面不显示 raw id）", async () => {
		const { PLAN_CELL_STATUSES } = await import("../../src/agent/plan-queue.js");
		const table = vocab();
		const missing = PLAN_CELL_STATUSES.filter((id) => !table[`planCell.status.${id}`]);
		expect(missing, `这些格子状态没有中文词条（页面会漏出 raw id）：${missing.join(", ")}`).toEqual([]);
	});

	it("比较队列的缺样本文案也有中文词条", () => {
		const table = vocab();
		const missing = ["compare.queue.rateLimited", "compare.queue.noSample"].filter(
			(id) => !table[id],
		);
		expect(missing, `这些队列文案没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("页面不把服务端的排除散文复制成第二份规范文案", () => {
		const src = readFileSync(join(ASSETS, "locales.js"), "utf8");
		// The whole-string table is for the **page's own** English literals. The
		// server's canonical wording lives in one place (the server) and the page
		// looks it up **by id**.
		const copied = ["provider quota exhausted", "horizon not reached", "cadence not honoured", "provider failed", "cost cap reached", "token cap reached"].filter((phrase) =>
			src.includes(`"${phrase}"`),
		);
		expect(copied, `这些服务端措辞被复制进 locales.js：${copied.join(", ")}`).toEqual([]);
	});
});
