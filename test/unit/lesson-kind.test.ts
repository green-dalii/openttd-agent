/**
 * Unit tests — a lesson says what it is about, and the split is the server's.
 *
 * 背景（DASHBOARD-VISUALIZATION-PLAN P2-4 / E4，2026-12-05）：Memory 面板把
 * 两类东西混在一张列表里 ——
 *   - 「关于动作」：agent 做了什么，做完引擎报告了什么
 *   - 「关于结果」：这一局结束时的读数
 * 读者在一堵字墙里找不到「上一局到底做了什么」。
 *
 * ⇒ 规则：
 *   1. **分类归服务端**（`src/evolution/lesson-kind.ts`）：页面不许自己判断；
 *   2. 分界线是**实测读数**：`construction` 量的是 agent 自己的施工，其余量的是
 *      这一局的结果；
 *   3. **不得复活 `do`/`dont`**（R2：经验是观测，不是指令）⇒ 类别名里不许出现
 *      "do" / "don't" 这类祈使语。
 */

import { describe, expect, it } from "vitest";
import {
	LESSON_KIND_IDS,
	describeLessonKind,
	lessonKindId,
} from "../../src/evolution/lesson-kind.js";

describe("lesson 分类：动作 vs 结果", () => {
	it("construction（引擎报告完成了哪些施工）属于「动作」", () => {
		expect(lessonKindId({ metric: "construction" })).toBe("action");
	});

	it("其余读数（交付/钱/车辆/站点/收入/每游戏日）属于「结果」", () => {
		for (const metric of ["delivered", "deliveredPerDay", "income", "money", "vehicles", "stations"]) {
			expect(lessonKindId({ metric }), `${metric} 应当属于 result`).toBe("result");
		}
	});

	it("缺读数时归「结果」而不是猜「动作」（保守：不要凭空说 agent 做了什么）", () => {
		expect(lessonKindId(undefined)).toBe("result");
		expect(lessonKindId({})).toBe("result");
	});

	it("类别是闭集，只有两个 id", () => {
		expect([...LESSON_KIND_IDS]).toEqual(["action", "result"]);
	});

	it("每个 id 都有一句服务端措辞（回退文案永远不是 raw id）", () => {
		for (const id of LESSON_KIND_IDS) {
			const kind = describeLessonKind(id);
			expect(kind.id).toBe(id);
			expect(kind.label, `${id} 缺少标签`).not.toBe(id);
			expect(kind.label.length).toBeGreaterThan(0);
			expect(kind.hint.length).toBeGreaterThan(0);
		}
	});

	it("措辞里没有祈使语（经验是观测，不是指令 —— R2）", () => {
		for (const id of LESSON_KIND_IDS) {
			const kind = describeLessonKind(id);
			const text = `${kind.label} ${kind.hint}`.toLowerCase();
			expect(text, `${id} 的措辞不许变成指令`).not.toMatch(/\bdo not\b|\bdon't\b|\bshould\b|\bmust\b/);
		}
	});
});
