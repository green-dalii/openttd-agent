/**
 * Unit tests — the two-arm verdict sentence must be **translatable**.
 *
 * 背景（D169，2026-12-04）：带数字的句子**永远翻不了** —— 词表是整串匹配，
 * 而「有记忆的臂平均更好 £12」这种句子每次的数字都不同 ⇒ 整串匹配不上 ⇒
 * 中文界面里漏出英文。
 *
 * ⇒ 规则：**页面拼的句子必须是带占位符的模板**，由页面回填数字；方向词
 *   （更好/更差/持平）也是**词条**，不是英文字面量。
 *
 * 守卫：两臂判决用到的每个词条都必须存在，且**模板里不能出现英文字面量**
 * （否则又变成「整串 + 数字」的形状）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const TERMS = readFileSync(join(PUBLIC_DIR, "assets/js/terms.js"), "utf8");
const VIEW = readFileSync(join(PUBLIC_DIR, "assets/js/evolution-view.js"), "utf8");

/** The vocabulary table (id → wording). */
function terms(): Record<string, string> {
	const start = TERMS.indexOf("window.I18nTerms");
	let depth = 0;
	let end = -1;
	for (let i = TERMS.indexOf("{", start); i < TERMS.length; i++) {
		if (TERMS[i] === "{") depth += 1;
		else if (TERMS[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				end = i + 1;
				break;
			}
		}
	}
	return JSON.parse(
		TERMS.slice(TERMS.indexOf("{", start), end)
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/,(\s*[}\]])/g, "$1"),
	) as Record<string, string>;
}

describe("两臂判决的句子可翻", () => {
	it("判决句子、方向词、理由连接词都有词条", () => {
		const t = terms();
		const needed = [
			"verdict.arms.sentence.conclusive",
			"verdict.arms.withReasons",
			"verdict.arms.reasonJoin",
			"verdict.arms.noData",
			"verdict.direction.better",
			"verdict.direction.worse",
			"verdict.direction.identical",
			"verdict.direction.none",
		];
		const missing = needed.filter((id) => !t[id]);
		expect(missing, `这些词条没有译文：${missing.join(", ")}`).toEqual([]);
	});

	it("模板用占位符，且译文里没有残留的英文整句", () => {
		const t = terms();
		for (const id of ["verdict.arms.sentence.conclusive", "verdict.arms.withReasons"]) {
			expect(t[id], `${id} 的译文里不该有英文整句`).not.toMatch(/[A-Za-z]{4,}/);
		}
		// The templates themselves carry placeholders for the numbers.
		expect(t["verdict.arms.sentence.conclusive"]).toContain("{0}");
		expect(t["verdict.arms.withReasons"]).toContain("{1}");
	});

	it("页面不再自己拼英文句子（判决文本必须走模板）", () => {
		// The old code **composed** the sentence on the page:
		//   `${card.word}: runs with lessons ended ${dir}${amount} on average.`
		// The English phrase is now only the **fallback** of a template lookup,
		// so the guard is on the *shape*: no template literal may carry the
		// English frame, and the reason separator must come from a term.
		// A template literal whose **content** carries the English frame.
		const composed = VIEW.match(/`[^`\n]*runs with lessons ended[^`\n]*`/g);
		expect(composed, `页面还在用模板字符串拼英文判决句：${composed?.join(" | ")}`).toBeNull();
		expect(VIEW, "页面还在自己定理由分隔符").not.toMatch(/join\("; "\)/);
		// The frame must be looked up by id instead.
		expect(VIEW, "判决句没有走模板词条").toContain('U.term("verdict.arms.sentence.conclusive"');
	});
});
