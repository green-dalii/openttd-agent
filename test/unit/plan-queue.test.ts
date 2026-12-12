/**
 * Unit tests — the comparison queue (Issue #48).
 *
 * 职责: 守住"一格一局、顺序跑、失败不吞、状态说真话"。
 * 关键性质:
 *   - **顺序**: 下一格必须等上一格**跑完**（一个进程只有一个游戏端口）。
 *   - **失败不吞**: 一格失败被记下来，后面的格子**继续跑**（一轮比较不能因为
 *     一个 seed 挂掉就全废），但状态里写明有几格失败。
 *   - **不并发**: 两个计划不能同时在飞。
 */

import { describe, expect, it } from "vitest";
import { PlanQueue, type PlanQueueState } from "../../src/agent/plan-queue.js";
import type { ComparePlanCell } from "../../src/agent/compare-plan.js";
import { EXIT_RATE_LIMITED } from "../../src/agent/provider-failure.js";

const CELLS: ComparePlanCell[] = [
	{ model: "a", seed: 1 },
	{ model: "a", seed: 2 },
	{ model: "b", seed: 1 },
];

describe("plan queue", () => {
	it("runs the cells one after another, in order", async () => {
		const order: string[] = [];
		let concurrent = 0;
		let maxConcurrent = 0;
		const queue = new PlanQueue({});
		queue.start(CELLS, async (cell) => {
			concurrent += 1;
			maxConcurrent = Math.max(maxConcurrent, concurrent);
			order.push(`${cell.model}:${cell.seed}`);
			await new Promise((r) => setTimeout(r, 5));
			concurrent -= 1;
		});
		await queue.waitForIdle();
		expect(order).toEqual(["a:1", "a:2", "b:1"]);
		expect(maxConcurrent).toBe(1);
		expect(queue.getState().status).toBe("done");
		expect(queue.getState().completed).toBe(3);
		expect(queue.getState().failed).toBe(0);
	});

	it("records a failed cell and keeps going", async () => {
		const queue = new PlanQueue({});
		const ran: string[] = [];
		queue.start(CELLS, async (cell) => {
			ran.push(`${cell.model}:${cell.seed}`);
			if (cell.seed === 2) throw new Error("preflight refused to start");
		});
		await queue.waitForIdle();
		const state = queue.getState();
		expect(ran).toEqual(["a:1", "a:2", "b:1"]);
		expect(state.failed).toBe(1);
		expect(state.status).toBe("failed");
		const failed = state.cells.find((c) => c.seed === 2);
		expect(failed?.status).toBe("failed");
		expect(failed?.error).toContain("preflight refused");
		expect(state.cells.find((c) => c.seed === 1 && c.model === "a")?.status).toBe("done");
	});

	/**
	 * A cell that ran out of quota is **not a failed cell** and **not a done cell**.
	 *
	 * 背景（2026-12-11 全面审计，缺陷 P0-a）：serve 路径上 `launch()` 的**退出码
	 * 被丢弃** ⇒ 退出码 3（`EXIT_RATE_LIMITED`，配额用完）到了队列这里就是
	 * 「没抛异常」⇒ 队列把它记成 **`done`** ⇒ **一格根本没跑成的样本被记成了
	 * 有效样本**（假成功）⇒ 而且它没有 `error` 字样 ⇒ 页面看不出任何异常。
	 *
	 * 规则：**配额用完是缺样本，不是坏样本** —— 它要单独一个具名状态，
	 * 让页面说「配额用完，等恢复后重跑这一格」，而不是说「完成」。
	 */
	it("a cell that ran out of quota is 'rate_limited', not 'done' and not 'failed'", async () => {
		const queue = new PlanQueue({});
		queue.start(CELLS, async (cell) =>
			cell.seed === 2 ? EXIT_RATE_LIMITED : 0,
		);
		await queue.waitForIdle();
		const st = queue.getState();
		const second = st.cells[1]!;
		expect(second.status).toBe("rate_limited");
		// 缺样本 ≠ 坏样本 ⇒ 不进 failed 计数
		expect(st.failed).toBe(0);
		expect(st.rateLimited).toBe(1);
		// 这一格**确实结束了**（不是还在飞）
		expect(st.completed).toBe(3);
		// 队列整体：既没有失败，也不是全好 ⇒ 单独一个状态
		expect(st.status).toBe("rate_limited");
	});

	it("a cell that ends normally is still 'done' (the exit code changes nothing else)", async () => {
		const queue = new PlanQueue({});
		queue.start(CELLS, async () => 0);
		await queue.waitForIdle();
		const st = queue.getState();
		expect(st.cells.every((c) => c.status === "done")).toBe(true);
		expect(st.status).toBe("done");
		expect(st.rateLimited).toBe(0);
	});

	it("refuses a second plan while one is in flight", async () => {
		const queue = new PlanQueue({});
		queue.start(CELLS, async () => {
			await new Promise((r) => setTimeout(r, 20));
		});
		expect(queue.isBusy()).toBe(true);
		expect(() => queue.start(CELLS, async () => {})).toThrow(/already running/);
		await queue.waitForIdle();
		expect(queue.isBusy()).toBe(false);
	});

	it("reports the cell it is running right now", async () => {
		const states: PlanQueueState[] = [];
		const queue = new PlanQueue({ onChange: (s) => states.push(s) });
		const seen: ComparePlanCell[] = [];
		queue.start(CELLS, async (cell) => {
			seen.push(cell);
			await new Promise((r) => setTimeout(r, 5));
		});
		await queue.waitForIdle();
		expect(seen[0]).toEqual({ model: "a", seed: 1 });
		expect(states.some((s) => s.current?.model === "a" && s.current?.seed === 1)).toBe(true);
		expect(states[states.length - 1]?.current).toBeNull();
	});

	it("skips the remaining cells when the plan is cancelled", async () => {
		const queue = new PlanQueue({});
		const ran: string[] = [];
		queue.start(CELLS, async (cell) => {
			ran.push(`${cell.model}:${cell.seed}`);
			queue.cancel();
		});
		await queue.waitForIdle();
		expect(ran).toEqual(["a:1"]);
		expect(queue.getState().cells.filter((c) => c.status === "skipped").length).toBe(2);
	});
});
