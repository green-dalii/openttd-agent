/**
 * Every event the page receives must have a **unique** identity.
 *
 * 现象（2026-12-08 真机浏览器测量）：Live 页在**一局真机运行**中以
 * **8,205 次 DOM 变更/秒** churn（10 秒 15 秒窗口，真实 Chrome + 真实 runtime）。
 * 审计当年记的坏值是 12.5k/s ⇒ **修复没有生效**。
 *
 * 根因：GS 游戏时钟合成出来的事件带 **`seq: 0`**（`src/agent/signal-hub.ts`），
 * 而页面的事件列表用 **`:key="ev.seq"`** ⇒ **重复的 key** ⇒ Alpine 无法配对，
 * 只能**整段拆掉重建** ⇒ 每帧几千次节点操作。
 *
 * 规则：**事件的身份由「写事件列表的那一个写者」拥有**（世界状态），不是由
 * 各个生产者各写各的（admin 客户端的 seq、GS 合成的 0）⇒ 列表里的 key
 * **唯一且单调** ⇒ 页面才能增量更新。
 */

import { describe, expect, it } from "vitest";
import { WorldState } from "../../src/game/world-state.js";
import type { GameEvent } from "../../src/types.js";

function ev(kind: GameEvent["kind"], payload: unknown, seq: number): GameEvent {
	return { seq, kind, ts: 1000 + seq, payload };
}

describe("事件的身份（seq）由写列表的写者拥有", () => {
	it("同一个 seq 的两个事件（GS 合成的 0）进列表后，key 仍然唯一", () => {
		const ws = new WorldState();
		// 两条 GS 游戏时钟事件：**生产者的 seq 都是 0**（真实来源）。
		ws.ingest(ev("date", { raw: 712223, year: 1950, month: 1, day: 1 }, 0));
		ws.ingest(ev("date", { raw: 712224, year: 1950, month: 1, day: 2 }, 0));
		const seqs = ws.snapshot().recent.map((e) => e.seq);
		expect(new Set(seqs).size, "列表里的 seq 必须唯一（页面的 x-for key）").toBe(seqs.length);
	});

	it("列表里的 seq 单调递增（不分叉、不倒退）", () => {
		const ws = new WorldState();
		for (const s of [7, 0, 3, 0, 99]) {
			ws.ingest(ev("date", { raw: 712223 + s, year: 1950, month: 1, day: 1 }, s));
		}
		const seqs = ws.snapshot().recent.map((e) => e.seq);
		for (let i = 1; i < seqs.length; i++) {
			expect(seqs[i], "seq 必须严格递增").toBeGreaterThan(seqs[i - 1]!);
		}
	});

	it("ingest 返回**盖了号**的那一份（发布到页面的必须是它）", () => {
		const ws = new WorldState();
		const stamped = ws.ingest(ev("date", { raw: 712223, year: 1950, month: 1, day: 1 }, 0));
		expect(stamped).toBeDefined();
		expect(stamped!.seq).not.toBe(0);
		expect(ws.snapshot().recent[0]!.seq).toBe(stamped!.seq);
	});

	it("别的字段一个都不许动（盖号只改 seq）", () => {
		const ws = new WorldState();
		const stamped = ws.ingest(ev("chat", { message: "hi" }, 0));
		expect(stamped!.kind).toBe("chat");
		expect(stamped!.ts).toBe(1000);
		expect(stamped!.payload).toEqual({ message: "hi" });
	});
});
