/**
 * Unit tests — the type layer has no cycles.
 *
 * 职责: 钉住「**类型层**的依赖图无环」这一条。
 *
 * 为什么需要（2026-12-11 全面审计）：**运行时**依赖图早就是 DAG（零环），
 *   但**类型层**有 3 个环：
 *     ① `agent/session-store` ↔ `agent/runner-helpers`
 *     ② `agent/session-store` → `evolution/store` → `evolution/metrics`
 *        → `agent/session-store`（**跨层**的环：在线决策与离线统计互相依赖）
 *     ③ `evolution/metrics` ↔ `evolution/outcome`
 *   ⇒ 运行时无环（`import type` 被擦除）⇒ **产品能跑**；
 *   ⇒ 但类型层的环说明**分层在类型上没有成立**：`evolution`（离线统计）
 *     依赖 `agent`（在线决策）的类型 ⇒ 改 agent 的类型会波及 evolution，
 *     而 evolution 的类型改动又会波及 agent ⇒ 每次都要两头看。
 *
 * 怎么解：把**跨层共享的契约类型**搬到 `src/types.ts`（AGENTS §2 铁律 5
 *   「共享事件/消息类型定义在 src/types.ts」）⇒ 类型层变成 DAG，
 *   `evolution` 不再依赖 `agent`。
 *
 * 怎么守：这里跑一遍依赖图（区分 `import type` 与值导入）⇒ **任何新环**
 *   都会让门禁红。守卫不是「禁止某个文件 import 某个文件」那种清单式断言
 *   ⇒ 新增文件不必改这里。
 *
 * **解析器必须认全所有写法**（2026-12-12 补边界）：守卫的价值取决于它
 *   能不能看见边。认不出的写法 ⇒ 看不见的边 ⇒ 环可以溜过去，而门禁全绿。
 *   ⇒ 下面的「解析器的边界」一组用**合成样本**钉住每种写法。
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

/** 一条依赖边：类型边（`import type`）与运行时边（值导入）。 */
interface Edge {
	/** 被依赖的文件（绝对路径，已解析成仓库里的 `.ts`）。 */
	to: string;
	/** 只有类型 ⇒ 运行时会被擦掉。 */
	typeOnly: boolean;
}

function tsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const p = join(dir, entry);
		if (statSync(p).isDirectory()) out.push(...tsFiles(p));
		else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
	}
	return out;
}

/**
 * Parse the import statements of a source file.
 *
 * Why it is this shape (the awkward forms are the point):
 *   - `import type { A } from "./x.js"` ⇒ **type-only** edge.
 *   - `import { type A, B } from "./x.js"` ⇒ **mixed**: `B` is a runtime import
 *     ⇒ the edge exists at runtime too ⇒ it is a value edge.
 *   - `import { A as B } from "./x.js"` ⇒ an alias is still one edge.
 *   - `import "./x.js"` (side effect) ⇒ a runtime edge.
 *   - `export { A } from "./x.js"` / `export * from "./x.js"` ⇒ a runtime edge
 *     (a re-export is a dependency too, and a cycle can hide behind one).
 *   - `import("./x.js")` (dynamic) ⇒ a runtime edge.
 *   - a **multi-line** import clause ⇒ the clause may span lines, so the
 *     pattern must not stop at the first newline.
 */
function parseImports(source: string, file: string): Edge[] {
	const edges: Edge[] = [];
	const add = (specifier: string, typeOnly: boolean): void => {
		if (!specifier.startsWith(".")) return; // 外部包不在仓库图里
		const abs = resolve(dirname(file), specifier).replace(/\.js$/, ".ts");
		if (!existsSync(abs)) return;
		edges.push({ to: abs, typeOnly });
	};

	// `import <clause> from "<spec>"`（子句可跨行）
	const importRe = /\bimport\s+([\s\S]*?)\s*from\s*["']([^"']+)["']/g;
	let m: RegExpExecArray | null;
	while ((m = importRe.exec(source))) {
		const clause = (m[1] ?? "").trim();
		const spec = m[2] ?? "";
		// `import type { A }` ⇒ 整条都是类型。
		if (/^type\b/.test(clause)) {
			add(spec, true);
			continue;
		}
		// `import { type A, B }` ⇒ 只要有一个**值**说明符，运行时就留着这条边。
		const braces = /\{([\s\S]*)\}/.exec(clause);
		const specifiers = braces
			? (braces[1] ?? "")
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: [];
		const allTypes =
			specifiers.length > 0 && specifiers.every((s) => /^type\b/.test(s));
		add(spec, allTypes);
	}
	// `import "./x.js"`（副作用导入）
	const sideEffectRe = /\bimport\s*["']([^"']+)["']/g;
	while ((m = sideEffectRe.exec(source))) add(m[1] ?? "", false);
	// `export { A } from "./x.js"` / `export * from "./x.js"`
	const exportRe = /\bexport\s+([\s\S]*?)\s*from\s*["']([^"']+)["']/g;
	while ((m = exportRe.exec(source))) {
		const clause = (m[1] ?? "").trim();
		add(m[2] ?? "", /^type\b/.test(clause));
	}
	// `import("./x.js")`（动态导入）
	const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
	while ((m = dynamicRe.exec(source))) add(m[1] ?? "", false);
	return edges;
}

/** Every relative import of a file, split into "type only" and "value". */
function importsOf(file: string): { typeOnly: string[]; value: string[] } {
	const typeOnly: string[] = [];
	const value: string[] = [];
	for (const edge of parseImports(readFileSync(file, "utf8"), file)) {
		(edge.typeOnly ? typeOnly : value).push(edge.to);
	}
	return { typeOnly, value };
}

/** Every cycle in a graph, as a list of file paths. */
function cycles(graph: Map<string, string[]>): string[][] {
	const state = new Map<string, number>();
	const stack: string[] = [];
	const found: string[][] = [];
	const visit = (node: string): void => {
		state.set(node, 1);
		stack.push(node);
		for (const next of graph.get(node) ?? []) {
			if (!graph.has(next)) continue;
			if (state.get(next) === 1) found.push([...stack.slice(stack.indexOf(next)), next]);
			else if (!state.get(next)) visit(next);
		}
		stack.pop();
		state.set(node, 2);
	};
	for (const node of graph.keys()) if (!state.get(node)) visit(node);
	return found;
}

describe("依赖解析器的边界（守卫看得见边，才守得住环）", () => {
	// 样本指向一个**真实存在**的文件（`src/agent/types.ts`）⇒ 解析器解析出的
// 路径要真的落在这棵树上，守卫才有意义。
const file = join(SRC, "agent", "probe.ts");

	it("`import type { A } from` 是类型边", () => {
		const edges = parseImports('import type { A } from "./types.js";', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(true);
	});

	it("`import { type A } from`（全类型）也是类型边", () => {
		const edges = parseImports('import { type A } from "./types.js";', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(true);
	});

	it("`import { type A, B } from`（混着值）是运行时边", () => {
		const edges = parseImports('import { type A, B } from "./types.js";', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(false);
	});

	it("跨行的 import 子句也算一条边", () => {
		const edges = parseImports(
			'import {\n  A,\n  B,\n} from "./types.js";\n',
			file,
		);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(false);
	});

	it("别名导入也是一条边（`A as B`）", () => {
		const edges = parseImports('import { A as B } from "./types.js";', file);
		expect(edges).toHaveLength(1);
	});

	it("副作用导入 `import \"./types.js\"` 也是一条边", () => {
		const edges = parseImports('import "./types.js";', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(false);
	});

	it("再导出 `export { A } from` 也是一条边（环可以藏在再导出后面）", () => {
		const edges = parseImports('export { A } from "./types.js";', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(false);
	});

	it("`export type { A } from` 是类型边", () => {
		const edges = parseImports('export type { A } from "./types.js";', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(true);
	});

	it("动态导入 `import(\"./types.js\")` 也是一条边", () => {
		const edges = parseImports('const m = await import("./types.js");', file);
		expect(edges).toHaveLength(1);
		expect(edges[0]!.typeOnly).toBe(false);
	});

	it("外部包不在仓库图里（不是边）", () => {
		expect(parseImports('import { z } from "zod";', file)).toHaveLength(0);
	});
});

describe("环检测器本身会抓环（否则守卫可能只是空转）", () => {
	it("两节点互相依赖 ⇒ 报一个环", () => {
		const graph = new Map<string, string[]>([
			["a", ["b"]],
			["b", ["a"]],
		]);
		expect(cycles(graph).length).toBeGreaterThan(0);
	});

	it("单向依赖不是环", () => {
		const graph = new Map<string, string[]>([
			["a", ["b"]],
			["b", []],
		]);
		expect(cycles(graph)).toHaveLength(0);
	});
});

describe("类型层无环（AGENTS 铁律 5：共享类型在 src/types.ts）", () => {
	const files = tsFiles(SRC);

	it("守卫不是空转：它确实读到了仓库里的边", () => {
		let edges = 0;
		for (const f of files) edges += parseImports(readFileSync(f, "utf8"), f).length;
		expect(edges, "解析器一条边都没读到 ⇒ 守卫在空转").toBeGreaterThan(100);
	});

	it("类型依赖（含 import type）没有环", () => {
		const graph = new Map<string, string[]>();
		for (const f of files) {
			const { typeOnly, value } = importsOf(f);
			graph.set(f, [...new Set([...typeOnly, ...value])]);
		}
		const found = cycles(graph);
		const report = found
			.map((c) => c.map((f) => f.replace(SRC + "/", "")).join(" -> "))
			.join("\n");
		expect(found.length, `类型层出现了环（共享类型该搬进 src/types.ts）：\n${report}`).toBe(0);
	});

	it("运行时依赖（不含 import type）没有环", () => {
		const graph = new Map<string, string[]>();
		for (const f of files) {
			const { value } = importsOf(f);
			graph.set(f, [...new Set(value)]);
		}
		const found = cycles(graph);
		const report = found
			.map((c) => c.map((f) => f.replace(SRC + "/", "")).join(" -> "))
			.join("\n");
		expect(found.length, `运行时出现了环：\n${report}`).toBe(0);
	});

	it("离线统计层不依赖在线决策层（evolution 不 import agent）", () => {
		const offenders: string[] = [];
		for (const f of tsFiles(join(SRC, "evolution"))) {
			const { typeOnly, value } = importsOf(f);
			for (const dep of [...typeOnly, ...value]) {
				if (dep.includes("/src/agent/")) {
					offenders.push(`${f.replace(SRC + "/", "")} -> ${dep.replace(SRC + "/", "")}`);
				}
			}
		}
		expect(
			offenders.length,
			`evolution 依赖了 agent（分层反了）：\n${offenders.join("\n")}`,
		).toBe(0);
	});
});
