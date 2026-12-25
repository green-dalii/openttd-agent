/**
 * Unit tests — Phase 3 architecture, modularity, hygiene & CI (#126).
 *
 * 职责: 锁定第 3 阶段的架构与工程卫生契约：分层无倒置、死模块移除、
 *   Squirrel ExecCore 拆分 + SafeSend、大文件拆解、真实 build 输出、
 *   preflight 无宿主机端口耦合、脚本 bug 修复、CI 覆盖与原生 ESM 入口。
 */

import { describe, expect, it } from "vitest";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Phase 3.1: Layering boundaries & dead-module cleanup (#126)", () => {
	it("src/config.ts and src/game/**/*.ts never import from agent/", () => {
		const files = ["src/config.ts", ...globSync("src/game/**/*.ts").sort()];
		const offenders: string[] = [];
		for (const f of files) {
			const src = read(f);
			if (/from\s+["'][^"']*agent\//.test(src) || /import\(["'][^"']*agent\//.test(src)) {
				offenders.push(f);
			}
		}
		expect(offenders, `layering inversion into agent/: ${offenders.join(", ")}`).toEqual([]);
	});

	it("removes retired dead modules blueprint.ts, gs-events.ts, and v02-runner.ts", () => {
		expect(existsSync(path.join(ROOT, "src/game/blueprint.ts"))).toBe(false);
		expect(existsSync(path.join(ROOT, "src/game/gs-events.ts"))).toBe(false);
		expect(existsSync(path.join(ROOT, "src/game/v02-runner.ts"))).toBe(false);
	});
});

describe("Phase 3.2: Squirrel modularization & SafeSend guard (#126)", () => {
	it("splits ExecCore into exec-core.nut and requires it from bridge-gs/main.nut", () => {
		expect(existsSync(path.join(ROOT, "src/game/squirrel/bridge-gs/exec-core.nut"))).toBe(true);
		const mainNut = read("src/game/squirrel/bridge-gs/main.nut");
		const execNut = read("src/game/squirrel/bridge-gs/exec-core.nut");
		expect(mainNut).toContain('require("exec-core.nut")');
		expect(mainNut).not.toMatch(/^class ExecCore\b/m);
		expect(execNut).toMatch(/^class ExecCore\b/m);
		expect(execNut).toMatch(/^function GreedyPath\(/m);
	});

	it("BridgeV1 defines SafeSend checking GSAdmin.Send return value", () => {
		const mainNut = read("src/game/squirrel/bridge-gs/main.nut");
		expect(mainNut).toMatch(/function SafeSend\(/);
		const fnStart = mainNut.indexOf("function SafeSend(");
		const snippet = mainNut.slice(fnStart, fnStart + 420);
		expect(snippet).toContain("GSAdmin.Send(");
		expect(snippet).toContain("false");
	});
});

describe("Phase 3.3: Oversized TS module splits (#126)", () => {
	it("splits L2 query tools into src/agent/tools/queries.ts and keeps index.ts compact", () => {
		expect(existsSync(path.join(ROOT, "src/agent/tools/queries.ts"))).toBe(true);
		const indexLines = read("src/agent/tools/index.ts").split("\n").length;
		expect(indexLines).toBeLessThan(800);
	});

	it("splits pure statistical helpers into src/evolution/stats.ts and keeps metrics.ts compact", () => {
		expect(existsSync(path.join(ROOT, "src/evolution/stats.ts"))).toBe(true);
		const metricsLines = read("src/evolution/metrics.ts").split("\n").length;
		expect(metricsLines).toBeLessThan(1250);
	});
});

describe("Phase 3.4: Build, scripts, preflight isolation, CI & native ESM (#126)", () => {
	it("defines tsconfig.build.json emitting dist/ and wires package.json build script", () => {
		expect(existsSync(path.join(ROOT, "tsconfig.build.json"))).toBe(true);
		const buildCfg = JSON.parse(read("tsconfig.build.json")) as {
			compilerOptions?: { noEmit?: boolean; outDir?: string };
		};
		expect(buildCfg.compilerOptions?.noEmit).toBe(false);
		expect(buildCfg.compilerOptions?.outDir).toBe("dist");
		const pkg = JSON.parse(read("package.json")) as { scripts?: { build?: string } };
		expect(pkg.scripts?.build).toContain("tsconfig.build.json");
	});

	it("preflight.test.ts does not depend on host lsof or hardcoded 3977/3979 ports", () => {
		const src = read("test/unit/preflight.test.ts");
		expect(src).not.toContain('execFileSync("lsof"');
		expect(src).not.toContain("GAME_PORTS = [3977, 3979]");
	});

	it("fixes fork-probe [object Object] exclusion formatting and run-experiment dead ternary", () => {
		const forkProbe = read("scripts/fork-probe.ts");
		expect(forkProbe).not.toMatch(/`excluded: \$\{metricExclusion\(/);
		expect(forkProbe).toMatch(/excl\.text/);

		const runExp = read("scripts/run-experiment.ts");
		expect(runExp).not.toContain('? 0 : 0');
	});

	it("CI runs build and dashboard:smoke in addition to gate", () => {
		const ci = read(".github/workflows/ci.yml");
		expect(ci).toContain("pnpm run gate");
		expect(ci).toContain("pnpm run build");
		expect(ci).toContain("pnpm run dashboard:smoke");
	});

	it("ships a native ES Module helper loaded via type=\"module\" on dashboard pages", () => {
		expect(existsSync(path.join(ROOT, "src/web/public/assets/js/esm/bootstrap.js"))).toBe(true);
		for (const page of ["live.html", "compare.html", "sessions.html", "configure.html"]) {
			const html = read(`src/web/public/pages/${page}`);
			expect(html, page).toContain('type="module"');
			expect(html, page).toContain("/assets/js/esm/bootstrap.js");
		}
	});
});
