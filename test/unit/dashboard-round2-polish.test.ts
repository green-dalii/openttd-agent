/**
 * Unit tests — Dashboard Round 2 polish (#128).
 *
 * 职责: 锁定 History 分组折叠与 Token 堆叠条、Savegame 单行省略、
 *   Compare 空态四轴说明卡与表单行对齐、以及全局视觉减噪契约。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Dashboard Round 2 (#128): History, Compare & visual polish", () => {
	it("groups Agent steps by turn in History with latest turn expanded by default", () => {
		const view = read("src/web/public/assets/js/sessions-view.js");
		const html = read("src/web/public/pages/sessions.html");
		expect(view).toContain("stepGroups()");
		expect(html).toContain("stepGroups()");
		expect(html).toContain('class="step-group"');
	});

	it("renders a compact per-run token breakdown stacked bar in History Replay", () => {
		const view = read("src/web/public/assets/js/sessions-view.js");
		const html = read("src/web/public/pages/sessions.html");
		expect(view).toContain("tokenBarSegments()");
		expect(html).toContain("token-stack");
	});

	it("truncates long Savegame paths to a single clean line with ellipsis", () => {
		const css = read("src/web/public/assets/css/style.css");
		expect(css).toMatch(/code\.path\s*\{[^}]*text-overflow:\s*ellipsis/);
	});

	it("adds a 4-axis evaluation guide on Compare empty state and wraps plan models cleanly", () => {
		const html = read("src/web/public/pages/compare.html");
		const css = read("src/web/public/assets/css/style.css");
		expect(html).toContain("cmp-empty-axes");
		expect(css).toMatch(/\.cmp-plan-models\s*\{[^}]*flex:\s*1\s+0\s+100%/);
	});
});
