/**
 * Unit tests — the i18n runtime and the message catalog.
 *
 * 职责: 锁住三件容易悄悄坏掉的事——
 *   1. **回落**：没有译文就显示源文本（不显示空、不显示键名）。
 *   2. **占位**：`{0}` 在译文里原样回填（数字、模型名不被吞掉）。
 *   3. **漂移**：翻译表里的每条 msgid **必须还在源里**（页面或脚本）——
 *      源文本改了而表没改 ⇒ 页面悄悄回落到英文 ⇒ 守卫必须报错。
 *
 * 另有一条：**证据不被翻译**（`<code>` / `<pre>` 里的原始 JSON 原样保留）。
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { visibleTexts, needsTranslation } from "./helpers/i18n-static.js";
import { OUTCOME_CLASSES } from "../../src/evolution/outcome.js";
import { PROBLEM_CODES } from "../../src/agent/problems.js";
import { PAIRED_METRICS } from "../../src/evolution/bench-stats.js";
import { DELIVERED_MEASURE_ID, SPLIT_MEASURE_ID } from "../../src/evolution/scorecard.js";
import { PAIRED_ARM_READINGS, PAIRED_ARM_EXCLUSION_IDS } from "../../src/evolution/paired-arms.js";
import { MEASUREMENT_STATES, VERDICT_IDS } from "../../src/evolution/verdict.js";
import { METRIC_EXCLUSION_IDS } from "../../src/evolution/metrics.js";
import { NEXT_STEP_IDS } from "../../src/evolution/next-step.js";
import { LESSON_KIND_IDS } from "../../src/evolution/lesson-kind.js";

const PUBLIC = join(process.cwd(), "src/web/public");
const ASSETS = join(PUBLIC, "assets/js");
const PAGES = join(PUBLIC, "pages");

function read(file: string): string {
	return readFileSync(file, "utf8");
}

/** The catalog as a plain object (the file assigns to window). */
function catalog(): Record<string, Record<string, string>> {
	const src = read(join(ASSETS, "locales.js"));
	const start = src.indexOf("window.I18nMessages");
	if (start < 0) throw new Error("locales.js 没有 window.I18nMessages");
	// 从赋值处开始，按括号配平取整个对象（文件头的注释里有 {0}，不能直接切 JSON）。
	let depth = 0;
	let end = -1;
	for (let i = src.indexOf("{", start); i < src.length; i++) {
		if (src[i] === "{") depth += 1;
		else if (src[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				end = i + 1;
				break;
			}
		}
	}
	if (end < 0) throw new Error("locales.js 的对象没有闭合");
	const json = src
		.slice(src.indexOf("{", start), end)
		.replace(/\/\*[\s\S]*?\*\//g, ""); // 去掉分组注释（浏览器不介意，JSON.parse 介意）
	return JSON.parse(json) as Record<string, Record<string, string>>;
}

/** All source text the UI can show: the pages + the front-end scripts. */
function sourceText(): string {
	const parts: string[] = [];
	for (const f of readdirSync(PAGES)) if (f.endsWith(".html")) parts.push(read(join(PAGES, f)));
	for (const f of readdirSync(ASSETS)) if (f.endsWith(".js")) parts.push(read(join(ASSETS, f)));
	return parts.join("\n");
}

describe("i18n 消息表", () => {
	it("每条 msgid 都还在源文本里（源改了、表没改 ⇒ 页面悄悄回落到英文）", () => {
		const src = sourceText();
		// 只留字母与数字再比：源码里一句常常是**几个字面量拼起来**的（中间隔着
		// `+ "..."`），拼起来的整句不会逐字出现在源里；把标点与代码符号也去掉，
		// 才能跨过字面量的边界去比对。
		const stripped = src.replace(/[^A-Za-z0-9]+/g, "");
		const zh = catalog().zh ?? {};
		const stale = Object.keys(zh).filter((k) => {
			if (src.includes(k)) return false;
			// 带占位的键（"{0} summaries recorded"）不会逐字出现在源里 ——
			// 它是**模式**：查它的字面部分还在不在源里。
			const parts = k.split(/\{[0-9]+\}/).filter((p) => p !== "");
			if (parts.length === 0) return true;
			return !parts.every((part) => stripped.includes(part.replace(/[^A-Za-z0-9]+/g, "")));
		});
		expect(stale, `这些译文已经对不上源文本：${stale.join(" | ")}`).toEqual([]);
	});

	/**
	 * Every English sentence the page prints must have a Chinese wording.
	 *
	 * 背景（2026-12-12 全面审计）：已有的守卫只查**一个方向** —— 译文里的
	 * msgid 必须还在源里（防漂移）⇒ **反方向没人管** ⇒ 页面里**新增**一句
	 * 英文时，中文界面会默默漏出英文，而**门禁全绿**。
	 *
	 * 为什么这条必须机械检查：漏译在中文界面上**看得见**（半个句子是英文），
	 * 但它只在**语言切换之后**出现 ⇒ 靠人工记得加词条，是靠不住的。
	 *
	 * 怎么算「页面打印的一句英文」：`x-text="'...'"` 里**整串**的静态文本。
	 * 带插值的（`{0}`）与形如 id 的（走 `term()` 查表）不在此列。
	 */
	it("页面打印的每句静态英文都有中文词条（漏一个就默默回落成英文）", () => {
		const missing: string[] = [];
		const files = [
			...readdirSync(PAGES).map((f) => join(PAGES, f)),
			...readdirSync(ASSETS)
				.filter((f) => f.endsWith(".js"))
				.map((f) => join(ASSETS, f)),
		];
		for (const f of files) {
			const src = read(f);
			for (const m of src.matchAll(/x-text="'([^']{6,})'"/g)) {
				const t = m[1];
				if (t === undefined) continue;
				if (/[{}]/.test(t)) continue; // interpolation ⇒ a template, not a sentence
				if (/^[a-z0-9_.]+$/.test(t)) continue; // an id ⇒ looked up by id
				const zh = catalog().zh as Record<string, string | undefined>;
				if (!zh[t]) missing.push(`${f}: ${t.slice(0, 60)}`);
			}
		}
		expect(
			missing,
			`这些页面句子没有中文词条（中文界面会漏出英文）：${missing.join(" | ")}`,
		).toEqual([]);
	});

	it("每条 toast 与提示语都是词条（直接写英文句子 ⇒ 中文界面漏英文）", () => {
		// 2026-12-13 真机：配置页的模型列表标题在中文界面里显示
		// 「10 models · 其中 7 个比这个构建的快照新」—— 模板翻了，**名词**没翻。
		// 而**所有** toast 与提示语都是直接写的英文句子 ⇒ 用户一保存/一刷新，
		// 中文界面就冒出英文。⇒ 这些句子必须走词条（U.term）。
		const offenders: string[] = [];
		for (const f of readdirSync(ASSETS).filter((x) => x.endsWith(".js"))) {
			const src = read(join(ASSETS, f));
			// `U.toast("...")` 与 `xxxNote = "..."`（提示语）里的**字面量**。
			for (const m of src.matchAll(/U\.toast\(\s*"([^"]{4,})"/g)) {
				const t = m[1];
				if (t && /[A-Za-z]{3}/.test(t)) offenders.push(`${f}: toast("${t.slice(0, 50)}")`);
			}
			for (const m of src.matchAll(/\b[A-Za-z_]*[Nn]ote\w*\s*=\s*"([^"]{4,})"/g)) {
				const t = m[1];
				if (t && /[A-Za-z]{3}/.test(t)) offenders.push(`${f}: note("${t.slice(0, 50)}")`);
			}
		}
		expect(
			offenders,
			`这些 toast / 提示语直接写了英文（中文界面会漏英文）：${offenders.join(" | ")}`,
		).toEqual([]);
	});

	it("按 id 翻的词条，值必须是中文（英文的值 ⇒ 中文界面照样漏英文）", () => {
		// 2026-12-13 真机：`sessions.collision.note.one` 的**值**写成了英文 ⇒
		// 查表命中了，页面还是英文 ⇒ 「查到了词条」不等于「翻过了」。
		// 例外：不含空格的**单词或符号**（"token"、"、"）—— 那是单位/标点，不是句子。
		const offenders: string[] = [];
		const src = read(join(ASSETS, "terms.js"));
		for (const m of src.matchAll(/"([^"\\]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
			const id = m[1];
			const value = m[2];
			if (!id || value === undefined) continue;
			if (!value.includes(" ")) continue; // 一个词或一个符号
			if (/[一-龥]/.test(value)) continue; // 有中文
			offenders.push(`${id} => ${value.slice(0, 50)}`);
		}
		expect(
			offenders,
			`这些词条的值是英文（中文界面会漏英文）：${offenders.join(" | ")}`,
		).toEqual([]);
	});

	it("译文不是空串，也不等于原文（否则等于没翻）", () => {
		const zh = catalog().zh ?? {};
		for (const [k, v] of Object.entries(zh)) {
			expect(v.trim(), `译文为空：${k}`).not.toBe("");
			expect(v, `译文与原文相同：${k}`).not.toBe(k);
		}
	});

	it("带占位的译文占位数量与原文一致（占位被吞掉 ⇒ 数字消失）", () => {
		const zh = catalog().zh ?? {};
		for (const [k, v] of Object.entries(zh)) {
			const count = (s: string) => (s.match(/\{0\}/g) ?? []).length;
			expect(count(v), `占位数量不一致：${k}`).toBe(count(k));
		}
	});

	it("只收录界面自己的文案：服务端的**规范文案**不在表里", () => {
		const zh = catalog().zh ?? {};
		// 服务端只有一份规范文案（B5）：结局类的 hint、问题码的 hint 都在服务端，
		// 前端再抄一份就是第二份 ⇒ 它们按 **id** 翻（见 PR C），不按文案翻。
		// （**类名**可以与页面自己的用词重合 —— 例如页面上也有一个叫
		//   "Token cap" 的旋钮，那是页面的文案，不是服务端的文案。）
		const serverSide = [
			"the run delivered cargo and passengers - a real result",
			"construction finished but nothing was delivered - look at the route and the vehicles",
			"the run ended before any construction finished - the agent never got a line up",
			"the model never got to act: every call was rejected - wrong arguments, or no budget left",
			"the run was stopped from inside (set_pause) - not a learning result",
			"the environment stopped advancing, not the agent - not a learning result",
			"the run hit the time limit before the horizon - a shorter answer, not a worse one",
			"the run hit the token limit before the horizon - raise the limit to let it finish",
			"the run hit the cost limit before the horizon - raise the limit to let it finish",
			"not enough readings to name the outcome - not the same as 'nothing happened'",
			"no_credential",
		];
		for (const text of serverSide) {
			expect(Object.keys(zh), `服务端文案不该在前端表里：${text}`).not.toContain(text);
		}
	});
});

/**
 * 服务端词汇的覆盖度（Issue #88 第三批）。
 *
 * 结局十类、问题码、度量口径、逐轴指标：**服务端只有一份规范文案**（B5），
 * 前端按 **id** 翻 ⇒ 新增一个 id 而忘了翻 ⇒ 中文界面里那一处**默默回落成
 * 服务端的英文原文**（不报错）。
 *
 * ⇒ 词表的覆盖度由**服务端的清单**校验：服务端能产出哪个 id，这里就得有
 * 哪个 id 的词条。
 */
describe("服务端词汇按 id 翻（terms.js）", () => {
	function terms(): Record<string, string> {
		const src = read(join(ASSETS, "terms.js"));
		const start = src.indexOf("window.I18nTerms");
		if (start < 0) throw new Error("terms.js 没有 window.I18nTerms");
		let depth = 0;
		let end = -1;
		for (let i = src.indexOf("{", start); i < src.length; i++) {
			if (src[i] === "{") depth += 1;
			else if (src[i] === "}") {
				depth -= 1;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		if (end < 0) throw new Error("terms.js 的对象没有闭合");
		const json = src
			.slice(src.indexOf("{", start), end)
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/,(\s*[}\]])/g, "$1");
		return JSON.parse(json) as Record<string, string>;
	}

	it("结局十类都有词条（类名与含义）", () => {
		const t = terms();
		const missing: string[] = [];
		for (const code of OUTCOME_CLASSES) {
			for (const id of [`outcome.${code}`, `outcome.${code}.hint`]) {
				if (!t[id]) missing.push(id);
			}
		}
		expect(missing, `这些结局 id 没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("问题码都有词条", () => {
		const t = terms();
		const missing = PROBLEM_CODES.filter((code) => !t[`problem.${code}`]);
		expect(missing, `这些问题码没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("判决的 id 都有词条（判决卡按 id 翻 ⇒ 漏一个就默默回落成英文）", () => {
		const t = terms();
		const missing: string[] = [];
		for (const id of VERDICT_IDS) {
			if (!t[`verdict.${id}`]) missing.push(`verdict.${id}`);
		}
		for (const state of MEASUREMENT_STATES) {
			if (!t[`verdictState.${state}`]) missing.push(`verdictState.${state}`);
		}
		expect(missing, `这些判决 id 没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("下一步的 id 都有词条（P3-3：页面按 id 翻下一步 ⇒ 漏一个就默默回落成英文）", () => {
		const t = terms();
		const missing: string[] = [];
		for (const id of NEXT_STEP_IDS) {
			if (!t[`nextStep.${id}`]) missing.push(`nextStep.${id}`);
		}
		expect(missing, `这些下一步 id 没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("排除原因的 id 都有词条（页面按 id 翻 ⇒ 漏一个就默默回落成英文）", () => {
		const t = terms();
		const missing = METRIC_EXCLUSION_IDS.filter((id) => !t[`exclusion.${id}`]);
		expect(missing, `这些排除原因没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("lesson 分类的 id 都有词条（P2-4：页面按 id 翻分类与分组标题）", () => {
		const t = terms();
		const missing: string[] = [];
		for (const id of LESSON_KIND_IDS) {
			for (const suffix of ["label", "hint"]) {
				const key = `lesson.kind.${id}.${suffix}`;
				if (!t[key]) missing.push(key);
			}
			if (!t[`lesson.group.${id}`]) missing.push(`lesson.group.${id}`);
		}
		if (!t["lesson.superseded"]) missing.push("lesson.superseded");
		expect(missing, `这些 lesson 词条没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("度量口径都有词条", () => {
		const t = terms();
		const missing = [DELIVERED_MEASURE_ID, SPLIT_MEASURE_ID].filter((id) => !t[`measure.${id}`]);
		expect(missing, `这些度量口径没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("配对读数的措辞都有词条（服务端按 id 给，前端按 id 翻）", () => {
		const t = terms();
		const missing: string[] = [];
		for (const r of Object.values(PAIRED_ARM_READINGS)) {
			for (const id of [`pairedMetric.${r.id}.label`, `pairedMetric.${r.id}.unit`]) {
				if (!(id in t)) missing.push(id);
			}
		}
		expect(missing, `这些配对读数没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("配对排除原因都有词条（服务端按 id 给，前端按 id 翻）", () => {
		const t = terms();
		const missing: string[] = [];
		for (const id of PAIRED_ARM_EXCLUSION_IDS) {
			if (!t[`paired.exclusion.${id}`]) missing.push(id);
		}
		expect(missing, `这些配对排除原因没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("配对实验的**臂**与**对**的措辞都有词条（臂是一等公民）", () => {
		const t = terms();
		const missing = ["arm.control", "arm.treatment", "pair.header"].filter((id) => !t[id]);
		expect(missing, `这些配对相关的 id 没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("逐轴指标的措辞都有词条", () => {
		const t = terms();
		const missing: string[] = [];
		for (const m of PAIRED_METRICS) {
			for (const id of [`metric.${m.id}.label`, `metric.${m.id}.unit`]) {
				if (!(id in t)) missing.push(id);
			}
		}
		expect(missing, `这些逐轴指标没有中文词条：${missing.join(", ")}`).toEqual([]);
	});

	it("图表图例有自己的词条（不被宽泛的模式词条吞掉）", () => {
		const zh = catalog().zh ?? {};
		// The chart legends are **the axis's name**: a wrong or half-English
		// legend is a chart that lies about what it shows (MEMORY D-caption).
		//
		// Why an exact entry and not a pattern: `"Delivered {0}"` (a leftover
		// from a deleted string) swallowed "Delivered / line" and rendered the
		// legend as "交付 / line" - a **mis-translation**, not a missing one.
		const legends = [
			"Delivered / line",
			"Delivered / vehicle",
			"Delivered / decision",
			"Operating profit / line",
			"Operating profit / vehicle",
			"Operating profit / decision",
			"Operating profit / game day",
		];
		const missing = legends.filter((k) => !zh[k]);
		expect(missing, `这些图例没有自己的中文词条：${missing.join(" | ")}`).toEqual([]);
	});

	it("模式词条不会吞掉一个没有自己词条的轴名（误译比不译更糟）", () => {
		const zh = catalog().zh ?? {};
		// A **pattern** matches any string that starts with its literal, so a
		// stale pattern ("Delivered {0}", from a string that no longer exists)
		// silently rewrites "Delivered / line" into "交付 / line" - a chart
		// legend that says something else than the axis.
		//
		// The rule: a string with no exact entry must not be translated by a
		// pattern either. Either it has its own entry or it stays English.
		const axes = [
			"Delivered / line",
			"Delivered / vehicle",
			"Delivered / decision",
			"Operating profit / line",
			"Operating profit / vehicle",
			"Operating profit / decision",
			"Operating profit / game day",
		];
		const swallowed: string[] = [];
		for (const axis of axes) {
			if (zh[axis]) continue; // it has its own entry: fine
			for (const key of Object.keys(zh)) {
				if (!key.includes("{0}")) continue;
				const literal = key.split(/\{[0-9]+\}/).join(" ");
				const re = new RegExp("^" + literal.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
				if (re.test(axis)) {
					swallowed.push(`${axis} ⇒ ${key}`);
					break;
				}
			}
		}
		expect(swallowed, `这些轴名会被模式词条误译：${swallowed.join(" | ")}`).toEqual([]);
	});

	it("词条不为空（服务端的措辞不为空时，译文也不能为空）", () => {
		const t = terms();
		const empty: string[] = [];
		for (const m of PAIRED_METRICS) {
			// 有些指标**本来就没有单位**（失败率）⇒ 那一条的译文也允许为空。
			if (m.unit.trim() !== "" && String(t[`metric.${m.id}.unit`] ?? "").trim() === "") {
				empty.push(`metric.${m.id}.unit`);
			}
			if (String(t[`metric.${m.id}.label`] ?? "").trim() === "") empty.push(`metric.${m.id}.label`);
		}
		for (const [k, v] of Object.entries(t)) {
			if (k.startsWith("metric.")) continue;
			if (v.trim() === "") empty.push(k);
		}
		expect(empty, `这些词条是空的：${empty.join(", ")}`).toEqual([]);
	});

});
describe("四页静态文案的中文覆盖", () => {
	const zh = (): Record<string, string> => catalog().zh ?? {};

	it("页面上每一句可见文案都有中文译文", () => {
		const missing: string[] = [];
		for (const file of readdirSync(PAGES)) {
			if (!file.endsWith(".html")) continue;
			const html = read(join(PAGES, file));
			for (const { text, line } of visibleTexts(html)) {
				if (!needsTranslation(text)) continue; // 纯符号 / 数字
				if (zh()[text]) continue;
				missing.push(`${file}:${line} ${JSON.stringify(text)}`);
			}
		}
		expect(missing, `这些文案在中文界面里会默默变回英文：\n${missing.join("\n")}`).toEqual([]);
	});

	it("页面的源文本是英文（源里混进中文 ⇒ 英文界面会出现半句中文）", () => {
		const chinese: string[] = [];
		for (const file of readdirSync(PAGES)) {
			if (!file.endsWith(".html")) continue;
			const html = read(join(PAGES, file));
			for (const { text, line } of visibleTexts(html)) {
				if (/[一-龥]/.test(text)) chinese.push(`${file}:${line} ${JSON.stringify(text)}`);
			}
		}
		expect(chinese, `源文本里有中文：\n${chinese.join("\n")}`).toEqual([]);
	});
});

describe("i18n 运行时（纯逻辑）", () => {
	/** The runtime's lookup rules, re-implemented against the real catalog. */
	function translate(locale: string, text: string): string {
		if (locale === "en") return text;
		const table = catalog()[locale] ?? {};
		if (Object.prototype.hasOwnProperty.call(table, text)) return table[text] ?? text;
		for (const [key, value] of Object.entries(table)) {
			if (!key.includes("{0}")) continue;
			const parts = key.split("{0}").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			const re = new RegExp(`^${parts.join("(.+?)")}$`);
			const m = re.exec(text);
			if (!m) continue;
			let i = 0;
			return value.replace(/\{0\}/g, () => m[++i] ?? "");
		}
		return text;
	}

	it("没有译文就回落源文本（不显示空、不显示键名）", () => {
		expect(translate("zh", "a string nobody translated")).toBe("a string nobody translated");
	});

	it("英文是恒等（英文界面不需要表）", () => {
		expect(translate("en", "Run")).toBe("Run");
	});

	it("占位被原样回填（数字不会消失）", () => {
		const zh = catalog().zh ?? {};
		const withPlaceholder = Object.keys(zh).find((k) => k.includes("{0}"));
		if (!withPlaceholder) return; // 表里暂时没有带占位的句子
		const sample = withPlaceholder.replace("{0}", "42");
		const out = translate("zh", sample);
		expect(out).not.toBe(sample);
		expect(out).toContain("42");
	});

	it("运行时的接口在（页面脚本靠它切语言）", () => {
		const src = read(join(ASSETS, "i18n.js"));
		for (const api of ["setLocale", "locale", "t", "onChange", "translateTree"]) {
			expect(src, `i18n.js 缺少 ${api}`).toContain(api);
		}
		// 证据不被翻译：code/pre 必须在跳过名单里。
		expect(src).toContain("CODE");
		expect(src).toContain("PRE");
	});
});
