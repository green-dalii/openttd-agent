/**
 * Unit tests — the **facts the documents assert** must still be true.
 *
 * 职责: 挡住「文档说了一件与代码相反的事」这类错误。它不是风格问题：
 *   一条写错的断言会让人**按错误前提做决策**（例如「这个后端没被用过」会让
 *   人去重新实现一个已经存在的能力）。
 *
 * 为什么单独一个文件（而不是塞进 `repo-hygiene.test.ts`）：那个文件守的是
 *   「仓库里不该有什么」（临时脚本、目录树、职责表副本）；这里守的是
 *   「文档里的**可从代码验证的断言**与代码一致」。两件事的失败修法不同。
 *
 * 起因（2026-12-11 全面审计）：五条 P0 全部属于这一类 ——
 *   ① SPEC 三处说 `AgentHarness` 层完全未被使用（实际 `AGENT_HARNESS=1` 后端已实现）；
 *   ② SPEC 说晋升闸读「净现金流」（代码读运营利润）；
 *   ③ SPEC 的工具数写了 9 / 11 / 14 三个值（代码是 17），且「唯一权威列表」漏 3 个工具；
 *   ④ CHANGELOG 说结局词表「封闭：十类」（代码是十二类）；
 *   ⑤ README 的「已知边界」说货运线一吨都不交付（真机已交付）。
 *   ⇒ 每一条都曾**让读者按相反的前提理解系统**。
 *
 * 规则: 断言必须**从代码派生**，不得把同一个数字抄两份（抄两份就会一起漂）。
 *   数字从源码读，文字断言只检查「那句错的话不再出现」。
 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();

function doc(name: string): string {
	return readFileSync(join(ROOT, name), "utf8");
}

function src(path: string): string {
	return readFileSync(join(ROOT, path), "utf8");
}

/** The action tools the code actually exposes (plus the derived `capabilities`). */
function codeToolNames(): string[] {
	const tools = `${src("src/agent/tools/index.ts")}\n${src("src/agent/tools/queries.ts")}`;
	// Every action tool declares its own name; the array at the bottom only
	// collects them. The dynamic `name: typeof r.name === ...` line does not
	// match this shape, so it is not picked up by accident.
	const names = [...tools.matchAll(/\bname: "([a-z_]+)"/g)]
		.map((m) => m[1])
		.filter((n): n is string => n !== undefined);
	// `capabilities` is derived from the action array (catalog.ts), not listed in it.
	return [...new Set([...names, "capabilities"])].sort();
}

/** The outcome classes the backend knows (the vocabulary is closed). */
function codeOutcomeCount(): number {
	const out = src("src/evolution/outcome.ts");
	const block = out.slice(out.indexOf("OUTCOME_CLASSES"));
	const body = block.slice(0, block.indexOf("];"));
	return [...body.matchAll(/"[a-z_]+"/g)].length;
}

describe("文档里的事实断言必须与代码一致（2026-12-11 全面审计）", () => {
	it("SPEC 不再把 AgentHarness 层断言为「未被使用」（该后端由 AGENT_HARNESS=1 实现）", () => {
		const spec = doc("SPEC.md");
		// 「未被使用」只允许作为**带日期的历史陈述**出现（「当时为真」）。
		// 一句没有时间限定的「未被使用」会让读者以为今天也没用。
		const bare = spec
			.split("\n")
			.filter((l) => l.includes("未被使用") && !/已过时|当时|2026-09-19/.test(l))
			.map((l) => l.trim().slice(0, 80));
		expect(bare, `SPEC 仍在无时间限定地说 AgentHarness 未被使用：\n${bare.join("\n")}`).toEqual([]);
		expect(spec.includes("AGENT_HARNESS=1"), "SPEC 必须写明 harness 后端已实现").toBe(true);
	});

	it("SPEC 的工具数与代码一致（§4.3 是唯一权威列表）", () => {
		const tools = codeToolNames();
		const spec = doc("SPEC.md");
		// The heading says how many tools there are; it must be the real number.
		const heading = spec.match(/### 4\.3 高层动作集（\*\*(\d+) 个工具/);
		expect(heading, "SPEC §4.3 的标题必须写明工具数").not.toBeNull();
		expect(Number(heading![1]), `SPEC §4.3 说 ${heading![1]} 个工具，代码是 ${tools.length} 个`).toBe(
			tools.length,
		);
		// And the table must list every one of them.
		const missing = tools.filter((t) => !spec.includes(`\`${t}\``));
		expect(missing, `SPEC §4.3 的权威列表漏了这些工具：${missing.join(", ")}`).toEqual([]);
	});

	it("SPEC 不再把晋升闸说成读净现金流（代码读运营利润）", () => {
		const spec = doc("SPEC.md");
		expect(spec.includes("本局净现金流 ÷"), "SPEC 仍把晋升闸的价值的单位写成净现金流").toBe(false);
		expect(spec.includes("运营利润"), "SPEC 必须写明晋升闸读运营利润").toBe(true);
	});

	it("CHANGELOG 说的结局类别数与代码一致（封闭词表）", () => {
		const n = codeOutcomeCount();
		const changelog = doc("CHANGELOG.md");
		const words: Record<string, number | undefined> = {
			ten: 10,
			eleven: 11,
			twelve: 12,
			thirteen: 13,
		};
		const said = [...changelog.matchAll(/\((\w+) classes, no more, no less\)/g)]
			.map((m) => m[1])
			.filter((w): w is string => w !== undefined);
		expect(said.length, "CHANGELOG 必须声明封闭词表的类数").toBeGreaterThan(0);
		for (const w of said) {
			expect(words[w], `CHANGELOG 写的是未知的类数「${w}」`).toBeDefined();
			expect(words[w], `CHANGELOG 说 ${w} 类，代码是 ${n} 类`).toBe(n);
		}
	});

	it("README 不再声称货运不交付（真机已交付，见 SPEC §10.126）", () => {
		for (const name of ["README.md", "README.zh-CN.md"]) {
			const readme = doc(name);
			expect(readme.includes("delivers nothing"), `${name} 仍说货运线不交付`).toBe(false);
			expect(readme.includes("一吨都不交付"), `${name} 仍说货运线一吨都不交付`).toBe(false);
		}
	});

	it("AGENTS 的目录树与仓库实际一致（列出的目录必须存在）", () => {
		const agents = doc("AGENTS.md");
		const tree = agents.slice(agents.indexOf("```\nsrc/"), agents.indexOf("```", agents.indexOf("```\nsrc/") + 5));
		const claimed = [...tree.matchAll(/^\s{2,}([a-z][\w-]*)\/?\s*#/gm)]
			.map((m) => m[1])
			.filter((d): d is string => d !== undefined);
		expect(claimed.length, "AGENTS 的目录树必须能解析出目录名").toBeGreaterThan(0);
		const missing = claimed.filter(
			(d) => !existsSync(join(ROOT, "src", d)) && !existsSync(join(ROOT, "test", d)),
		);
		expect(missing, `AGENTS 的目录树列出了不存在的目录：${missing.join(", ")}`).toEqual([]);
	});
});

describe("门禁预算与权威文档一致（守卫不能守着弱版本）", () => {
	it("ROADMAP 的行数上限：守卫用的值 == AGENTS.md 写的值", () => {
		const agents = doc("AGENTS.md");
		const budget = agents.match(/\|\s*`ROADMAP\.md`\s*\|\s*\**(\d+)\**\s*\|/);
		expect(budget, "AGENTS.md §9.1b 必须有 ROADMAP 的行数预算").not.toBeNull();
		const guard = src("test/unit/repo-hygiene.test.ts").match(/ROADMAP_MAX_LINES = (\d+)/);
		expect(guard, "repo-hygiene 必须有 ROADMAP_MAX_LINES").not.toBeNull();
		const guardLimit = Number(guard![1]);
		const docLimit = Number(budget![1]);
		expect(guardLimit, `守卫允许 ${guardLimit} 行，AGENTS 规定 ${docLimit} 行`).toBe(docLimit);
	});
});
