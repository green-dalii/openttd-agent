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
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

function tsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const p = join(dir, entry);
		if (statSync(p).isDirectory()) out.push(...tsFiles(p));
		else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
	}
	return out;
}

/** Every relative import of a file, split into "type only" and "value". */
function importsOf(file: string): { typeOnly: string[]; value: string[] } {
	const src = readFileSync(file, "utf8");
	const typeOnly: string[] = [];
	const value: string[] = [];
	const re = /import\s+([\s\S]*?)\s*from\s*["'](\.[^"']+)["']/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(src))) {
		const isType = /^type\b/.test(m[1]!.trim());
		const abs = resolve(dirname(file), m[2]!).replace(/\.js$/, ".ts");
		if (!existsSync(abs)) continue;
		(isType ? typeOnly : value).push(abs);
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

describe("类型层无环（AGENTS 铁律 5：共享类型在 src/types.ts）", () => {
	const files = tsFiles(SRC);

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
