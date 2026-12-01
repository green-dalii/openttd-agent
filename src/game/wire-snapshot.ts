/**
 * The wire snapshot sent to the dashboard — the single source of truth.
 *
 * 职责: 把 `WorldState` 转成前端消费的 plain-object 形状（Map → object，
 *   BigInt 保留给 JSON 层处理），并**包含现金曲线 `history`**。
 *
 * 为什么集中在这里（2026-09-11，真实 bug）: 这段逻辑曾在 `agent/runner.ts` 与
 *   `game/runner.ts` 里**各有一份**，随后漂移：`game/runner.ts` 带上了 `history`，
 *   `agent/runner.ts` 没有。后果是 `--agent` / `--serve`（主用法）下
 *   **现金曲线永远是空的**，而 watch 模式看起来正常 —— 很容易被误判为"数据还没攒够"。
 *   两份实现是根因，所以现在只留一份；`test/unit/wire-snapshot.test.ts` 锁住它。
 *
 * 事实来源: docs/DASHBOARD-API.md §4（WS `snapshot` 帧形状）。
 * 禁止:
 *   - 在 runner 里再复制一份实现（本文件存在的唯一理由就是消除那个重复）。
 *   - 在这里做 IO/网络（纯转换，便于单测）。
 */

import type { WorldState } from "./world-state.js";

/** How many curve points a single frame may carry (~1h at a 5s poll). */
export const MAX_WIRE_HISTORY = 400;

/** How many recent events a single frame may carry. */
export const MAX_WIRE_RECENT = 100;

/**
 * Convert the world into the JSON-friendly shape the dashboard expects.
 *
 * `history` is deliberately included: the server owns the curve so that a page
 * refresh does not blank the chart. Omitting it is exactly the bug this file
 * was created to fix.
 */
export interface WireSnapshotExtras {
	/** 线路事实（只有 agent 模式有 GS 通道；watch 模式为空）。 */
	routes?: unknown[];
	/** P1-3：FLEET 分解（owned/onRoad/inDepot/unattributed + companyTotal）。 */
	fleet?: unknown;
	/**
	 * 线路数据是否**可得**。
	 *
	 * 为什么必须有这个标志（2026-09-23 真机）：watch 模式没有 GS 通道，线路列表
	 * 天然为空。若只发 `routes: []`，页面会把"没有数据源"渲染成"这个公司一条线路都没有"
	 * ——那是编造事实。**"不可用"与"零"是两种世界状态。**
	 */
	routesAvailable?: boolean;
	/**
	 * 城镇数据是否**可得**（同样只有 agent 模式有 GS 通道）。
	 * 与 `routesAvailable` 同理：**"不可得"不是"地图上没有城镇"**。
	 */
	townsAvailable?: boolean;
	/** 产业/货种事实是否可得（同样只有 agent 模式有 GS 通道）。 */
	industryAvailable?: boolean;
	/** 本公司口径运量（`GSCargoMonitor`）是否可得。 */
	companyCargoAvailable?: boolean;
	/**
	 * The run's **own score** (S1): the delivered counter and its rate per game
	 * day — the numbers the run is measured by.
	 *
	 * 为什么上页面（2026-12-01）：Live 页的 “Result” 面板此前只显示钱与车队，
	 * **不显示这一局被计分的那个数** ⇒ 用户看着仪表盘却看不到成绩。服务端算，
	 * 页面只显示（同一个来源 ⇒ 与度量行不可能对不上）。
	 *
	 * null = **没测到**（不是 0）。
	 */
	score?: { delivered: number | null; deliveredPerGameDay: number | null } | null;
}

export function toWireSnapshot(world: WorldState, extras: WireSnapshotExtras = {}): unknown {
	const snap = world.snapshot();
	const companies: Record<string, unknown> = {};
	for (const [id, cs] of snap.companies) {
		companies[String(id)] = {
			info: cs.info,
			economy: cs.economy,
			stats: cs.stats,
			// Server-owned curve so a refresh does not blank the chart.
			history: cs.history.slice(-MAX_WIRE_HISTORY),
		};
	}
	return {
		date: snap.date,
		companies,
		totalEvents: snap.totalEvents,
		recent: snap.recent.slice(-MAX_WIRE_RECENT),
		routes: extras.routes ?? [],
		// P1-3：FLEET 分解（服务端算好，页面只渲染）。null = 未计量。
		fleet: extras.fleet ?? null,
		routesAvailable: extras.routesAvailable === true,
		// 城镇：GS 一直在发（`bridge-gs/main.nut` 的 `town_list`），但此前**从没进过
		// 这个快照** —— `world.towns` 于是永远到不了页面（2026-09-25）。
		towns: snap.towns ?? [],
		townsTotal: snap.townsTotal ?? null,
		townsAvailable: extras.townsAvailable === true,
		// 产业与货种：GS 原始计数（比率由前端派生，见 SPEC §10.99）。
		industries: snap.industries ?? [],
		industriesTotal: snap.industriesTotal ?? null,
		cargoTotals: snap.cargoTotals ?? [],
		engines: snap.engines ?? [],
		industryAvailable: extras.industryAvailable === true,
		// 本公司口径：null 表示**未收到**（不是零运量）。
		companyCargo: snap.companyCargo ?? null,
		companyCargoAvailable: extras.companyCargoAvailable === true,
		// 这一局的**成绩**（服务端算，页面只显示）。
		score: extras.score ?? null,
	};
}
