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
