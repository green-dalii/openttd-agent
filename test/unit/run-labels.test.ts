/**
 * Unit tests — 画「局」的图，x 轴用什么名字（**唯一一份实现**）。
 *
 * 职责: 锁住「x 轴的名字是**种子**，同一张地图出现多次时加序号」这条规则。
 *
 * 为什么（2026-12-13 真机审计）：训练图与跨局图的 x 轴原来写的是 session id
 * 的**尾巴**（"d99-94f7"）⇒ 读者在左侧的局列表里找不到它 ⇒ 图上的点**没法
 * 定位**⇒ 图只是好看。读者想的是"哪张地图"（种子 111）⇒ 标签就该是种子。
 *
 * 为什么规则只有一份：训练图与三张跨局图都在命名"一局" ⇒ 各写一遍迟早漂移。
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { PUBLIC_DIR } from "../../src/web/server.js";

const COMMON = readFileSync(join(PUBLIC_DIR, "assets/js/common.js"), "utf8");

interface Ui {
	runLabels(rows: unknown[]): string[];
}

function loadUi(): Ui {
	const sandbox: Record<string, unknown> = { window: {}, console };
	sandbox.window = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(COMMON, sandbox);
	return (sandbox as unknown as { UI: Ui }).UI;
}

const ui = loadUi();

describe("画局的图，x 轴的名字（common.js::runLabels）", () => {
	it("有种子就用种子（读者想的是哪张地图）", () => {
		expect(ui.runLabels([{ seed: 111 }, { seed: 222 }])).toEqual(["111", "222"]);
	});

	it("同一张地图出现多次 ⇒ 加序号（两个点不能同名）", () => {
		expect(ui.runLabels([{ seed: 111 }, { seed: 111 }, { seed: 111 }])).toEqual([
			"111",
			"111·2",
			"111·3",
		]);
	});

	it("没有种子 ⇒ 退回 id 的尾巴（缺记录就还是缺记录，不是 0）", () => {
		expect(ui.runLabels([{ id: "20261214-011827-seed111-836f" }])).toEqual(["111-836f"]);
	});

	it("空输入 ⇒ 空标签", () => {
		expect(ui.runLabels([])).toEqual([]);
	});
});
