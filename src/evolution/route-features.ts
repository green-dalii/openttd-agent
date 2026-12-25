/**
 * Route features — the feature layer over the existing route ledger
 * (Issue #107 P2, step 1).
 *
 * 职责: 把 route-facts（`route-facts.ts` 的账本）按**世界无关键**聚合：
 *   - 键只用 kind + cargo（`passenger` / `freight:<CARGO>`）——城镇/产业 id 是
 *     世界依赖的，绝不进键（否则同一特征在不同地图上不可比，特征层就退化成
 *     逐世界备忘录）。
 *   - 聚合是确定性的（纯函数，无 IO）：每组给 facts 数、measured 数（有利润
 *     读数的事实数）、完成率、均值利润与其 bootstrap CI、交付量三态计数。
 *   - **maturity 由代码判**：measured < ROUTE_FEATURE_MATURE_MIN_MEASURED 的组
 *     是 `mature: false`，不给 CI、不当排名依据——但照样列出计数（不折成 0）。
 *
 * 禁止:
 *   - 任何建议词（prefer/should…）：注入句仍是事实句，由代码保证。
 *   - 把归不出来的 delivered（null）或缺读数的 profit 当 0。
 *   - 第二条账本：输入永远是既有 RouteFact[]，不落新文件。
 *
 * 已知缺口（不在本步）: **distance band** 需要线的格数——已存事实里没有
 *   （执行器阶段串报过 straight tile count，但账本没把它写进 facts；
 *   `decision-context` 的施工事实是运行时读数、也没落盘到 facts）。
 *   补法是在 `route-ledger`→`route-facts` 链上透传该计数，属于 P2 的一步
 *   账本扩展，须先有真机证据证明阶段串稳定带该计数。
 *
 * 事实来源: RouteFact（`route-facts.ts`）；CI 走本目录 `metrics.ts` 的
 *   `bootstrapMeanCi`（同一 LCG 纪律，<3 样本返回 null）。
 */
import { bootstrapMeanCi } from "./metrics.js";
import {
	distanceBandOf,
	loadRouteFacts,
	type DistanceBand,
	type RouteFact,
} from "./route-facts.js";

/** 一组至少要有这么多条**测到利润**的事实才算 mature（否则 CI 不给、排名不依据它）。 */
export const ROUTE_FEATURE_MATURE_MIN_MEASURED = 3;

/**
 * 世界无关键：由 kind(+cargo) 与可选 distanceBand 决定（#107 / #123）。
 * 两条事实即使两端城镇/产业全不同，只要 kind/cargo/distanceBand 相同就是同一个特征组
 * （键的构造本身保证不含任何地图 id 或数字）。
 */
export function routeFeatureKey(fact: RouteFact): string {
	const base = fact.kind === "freight" ? `freight:${fact.cargo ?? "?"}` : "passenger";
	const band =
		fact.distanceBand ??
		(typeof fact.distanceTiles === "number" && Number.isFinite(fact.distanceTiles)
			? distanceBandOf(fact.distanceTiles)
			: null);
	return band ? `${base}:${band}` : base;
}

export interface RouteFeatureGroup {
	/** 世界无关键（`routeFeatureKey`）。 */
	key: string;
	kind: "passenger" | "freight";
	/** 货种（`kind === "freight"` 时有）。 */
	cargo: string | null;
	/** 距离带（若事实含 distanceTiles/distanceBand；旧事实为 null）。 */
	distanceBand: DistanceBand | null;
	/** 组内事实总数。 */
	facts: number;
	/** 有利润读数的事实数（缺读数只计 facts，不折 0）。 */
	measured: number;
	/** 代码判的成熟度：measured >= 门槛。未成熟照样列计数，不给排名依据。 */
	mature: boolean;
	/** completed / facts。 */
	completedRate: number;
	/** 测到利润的事实的利润均值（Year-to-date profit at session end）；没测到 → null。 */
	meanProfit: number | null;
	/** meanProfit 的 bootstrap 95% CI；样本太少 → null（不编区间）。 */
	meanProfitCi95: [number, number] | null;
	/** 均辆数（有 vehicles 读数的事实）；没有 → null。 */
	meanVehicles: number | null;
	/** delivered 测到了（number）的事实数。 */
	deliveredMeasured: number;
	/** delivered 归不出来（null）的事实数——与测到分开数。 */
	deliveredUnattributed: number;
	/** delivered 测到者均值；一条都没测到 → null（不是 0）。 */
	meanDelivered: number | null;
}

function meanOf(values: number[]): number | null {
	if (values.length === 0) return null;
	return values.reduce((s, v) => s + v, 0) / values.length;
}

/**
 * 确定性聚合：按 `routeFeatureKey` 分组 → 每组一个 `RouteFeatureGroup`。
 * 输出按 key 升序（稳定序，同一输入恒同输出）。
 */
export function summarizeRouteFeatures(facts: RouteFact[]): RouteFeatureGroup[] {
	const byKey = new Map<string, RouteFact[]>();
	for (const f of facts) {
		const k = routeFeatureKey(f);
		const list = byKey.get(k);
		if (list) list.push(f);
		else byKey.set(k, [f]);
	}
	const groups: RouteFeatureGroup[] = [];
	for (const key of [...byKey.keys()].sort()) {
		const list = byKey.get(key)!;
		const first = list[0]!;
		const profits = list.filter((f) => f.profit !== undefined).map((f) => f.profit!);
		const vehicles = list.filter((f) => f.vehicles !== undefined).map((f) => f.vehicles!);
		const deliveredVals = list.filter((f) => typeof f.delivered === "number").map((f) => f.delivered as number);
		const completed = list.filter((f) => f.completed).length;
		const band =
			first.distanceBand ??
			(typeof first.distanceTiles === "number" && Number.isFinite(first.distanceTiles)
				? distanceBandOf(first.distanceTiles)
				: null);
		groups.push({
			key,
			kind: first.kind,
			cargo: first.kind === "freight" ? (first.cargo ?? null) : null,
			distanceBand: band,
			facts: list.length,
			measured: profits.length,
			mature: profits.length >= ROUTE_FEATURE_MATURE_MIN_MEASURED,
			completedRate: completed / list.length,
			meanProfit: meanOf(profits),
			meanProfitCi95: profits.length >= ROUTE_FEATURE_MATURE_MIN_MEASURED ? bootstrapMeanCi(profits) : null,
			meanVehicles: meanOf(vehicles),
			deliveredMeasured: deliveredVals.length,
			deliveredUnattributed: list.filter((f) => f.delivered === null).length,
			meanDelivered: meanOf(deliveredVals),
		});
	}
	return groups;
}

/**
 * 事实句（无建议词）：每组一行计数与读数。未成熟的组明说样本不足，
 * 不给均值排名依据。数字是读数原值取整显示，组对象里是精确值。
 */
export function formatRouteFeatureSummary(groups: RouteFeatureGroup[]): string[] {
	return groups.map((g) => {
		const profitPart =
			g.meanProfit === null
				? "no profit reading yet"
				: g.mature && g.meanProfitCi95
					? `mean year-to-date profit ${Math.round(g.meanProfit)} (95% CI [${Math.round(g.meanProfitCi95[0])}, ${Math.round(g.meanProfitCi95[1])}])`
					: `mean year-to-date profit ${Math.round(g.meanProfit)} from ${g.measured} measured fact(s) - not enough for a stable reading`;
		const deliveredPart =
			g.deliveredMeasured === 0
				? `no attributed delivered amount (${g.deliveredUnattributed} unattributed)`
				: `delivered attributed on ${g.deliveredMeasured} fact(s) (mean ${Math.round(g.meanDelivered!)}), ${g.deliveredUnattributed} unattributed`;
		return `${g.key}: ${g.facts} fact(s), ${g.measured} measured; ${profitPart}; completed ${Math.round(g.completedRate * 100)}%; ${deliveredPart}`;
	});
}

/**
 * 启动时快照的世界无关特征摘要 provider（#123）：
 * 取代跨地图注入原始城镇/产业 id 的 `makeRouteFactsProvider`。
 * 按 measured 降序、key 升序截取最多 `maxGroups` 组（默认 12）。
 */
export function makeRouteFeatureProvider(
	dataDir: string,
	opts: { maxGroups?: number } = {},
): () => string[] {
	const limit = Math.max(1, opts.maxGroups ?? 12);
	const groups = summarizeRouteFeatures(loadRouteFacts(dataDir))
		.sort((a, b) => (b.measured !== a.measured ? b.measured - a.measured : a.key.localeCompare(b.key)))
		.slice(0, limit);
	const lines = formatRouteFeatureSummary(groups);
	return () => [...lines];
}

/** 门控版世界无关特征 provider：`--no-memory` 时必须返回空（控制臂零注入）。 */
export function routeFeatureProviderFor(
	dataDir: string,
	enabled: boolean,
	opts: { maxGroups?: number } = {},
): () => string[] {
	return enabled ? makeRouteFeatureProvider(dataDir, opts) : () => [];
}
