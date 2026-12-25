/**
 * Agent query tools (L2 read-only inspection / estimation / diagnostics).
 *
 * Extracted from `src/agent/tools/index.ts` (#126) to keep action tools and
 * read-only query tools in cohesive, bounded modules.
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ActionResult, AgentDeps } from "../types.js";
import { requireRouteStats } from "./catalog.js";
import { formatRouteStats } from "../route-stats.js";
import { diagnoseRoutes, type RouteDiagRoute } from "../route-diagnosis.js";
import {
	estimateRoute,
	estimateFreightEconomics,
	type EngineEconomics,
	type FreightEconomics,
	type RouteEstimate,
} from "../estimate.js";

/** Executor AI's company id on a fresh map (first company = 0). */
export const DEFAULT_COMPANY = 0;

/** Build a pi-agent-core tool result from a structured ActionResult. */
function toResult(r: ActionResult): {
	content: { type: "text"; text: string }[];
	details: ActionResult;
} {
	return { content: [{ type: "text", text: r.summary }], details: r };
}

/** How long an L2 query waits for the game's answer before giving up. */
export const INSPECT_TIMEOUT_MS = 5000;

const InspectVehicleSchema = Type.Object({
	vehicle: Type.Number({ description: "The vehicle id (from observe() / a route's vehicle list)" }),
});

/**
 * `get_industries` / `get_cargo` —— **按需全量**（"数据按需全量"）。
 *
 * 为什么需要：观测面是**周期采样**的 —— 产业只带产量前 12 个（载荷不能无限长），
 * 货种只带**有产量**的那些 ⇒ 模型分不清"这个产业没产量"与"这个产业没测到"
 * （D60：缺失 ≠ 0），也看不见全图。**要全量就问一次**：这两个工具**只读**，
 * 不改变世界。
 */
const GetIndustriesSchema = Type.Object({
	cargo: Type.Optional(
		Type.String({ description: "Optional cargo label (e.g. 'COAL'); omit for every cargo" }),
	),
});

const GetCargoSchema = Type.Object({});

const InspectTownSchema = Type.Object({
	town: Type.Number({ description: "The town id (from observe())" }),
});

/** `diagnose_route` — 问游戏"这条线为什么不跑"（Issue #113）。 */
const DiagnoseRouteSchema = Type.Object({
	job: Type.Optional(
		Type.Number({ description: "The route job id (from observe() / inspect_route); omit for every route" }),
	),
});

/** Assemble the first tool batch (SPEC §4.3). */

const InspectRouteSchema = Type.Object({
	job: Type.Optional(
		Type.Integer({ description: "route job id; omit to list every known route" }),
	),
});

const EstimateRouteSchema = Type.Object({
	from: Type.Optional(Type.Integer({ description: "from town id (bus line)" })),
	to: Type.Optional(Type.Integer({ description: "to town id (bus line)" })),
	from_industry: Type.Optional(
		Type.Integer({ description: "producer industry id (freight line)" }),
	),
	to_industry: Type.Optional(
		Type.Integer({ description: "consumer industry id (freight line)" }),
	),
	cargo: Type.Optional(
		Type.String({
			description: "cargo label to price, e.g. COAL (freight lines only)",
		}),
	),
});

/** `estimate_route` — facts about a candidate line BEFORE spending anything.
 *
 * This is the click-to-inspect channel for siting decisions (SIGNAL-ARCHITECTURE
 * L2). It exists because §10.34 measured what happens without it: the agent saw
 * only population, so "take the two biggest" was the only strategy it could form,
 * and it picked a pair 104 straight-tiles apart that construction could not finish.
 * Distance and cost are world facts; which pair to build is still the agent's call.
 *
 * 货运线（Issue #105）：给了 `cargo` + 两个产业时，工具额外问引擎要**它自己的**
 * 每单位运价（`GSCargo.GetCargoIncome`）与车型经济（载量/价格/运行成本），
 * 把收入与成本连同**方向标签**一起给出。
 * **工具不下结论**：收入是上界、成本是下界，盈亏由模型自己权衡
 * （docs/RL-HARNESS-SCOPE-AUDIT.md J3）。
 */
export function estimateRouteTool(deps: AgentDeps): AgentTool<typeof EstimateRouteSchema, ActionResult> {
	return {
		name: "estimate_route",
		label: "Estimate Route",
		description:
			"Estimate a candidate line WITHOUT building: straight-line tile distance, a road-only " +
			"cost lower bound vs the company balance, and — for a freight line (cargo + two " +
			"industries) — the engine's own cargo rate and each truck's capacity, price and running " +
			"cost. Every number carries its direction: revenue is an UPPER bound, cost a LOWER bound. " +
			"Call before build_bus_route / build_freight_route to compare candidates.",		parameters: EstimateRouteSchema,
		execute: async (_id, params) => {
			const snap = deps.state.snapshot();
			const towns = snap.towns ?? [];
			const industries = snap.industrySites ?? [];

			// 两种线：客运（两个城镇）或货运（两个产业 + 货种）。
			// 端点必须给全：只给一半 ⇒ 具名拒绝（不猜另一半）。
			const freight =
				params.from_industry !== undefined ||
				params.to_industry !== undefined ||
				params.cargo !== undefined;
			let from: { id: number; x: number; y: number } | undefined;
			let to: { id: number; x: number; y: number } | undefined;
			if (freight) {
				if (params.from_industry === undefined || params.to_industry === undefined) {
					return toResult({
						ok: false,
						summary:
							"a freight line needs BOTH from_industry and to_industry (and a cargo label). " +
							"Call observe() for the industry ids.",
						data: { freight: true },
					});
				}
				const a = industries.find((i) => i.id === params.from_industry);
				const b = industries.find((i) => i.id === params.to_industry);
				if (!a || !b) {
					return toResult({
						ok: false,
						summary:
							`unknown industry id(s): ${!a ? params.from_industry : ""}` +
							`${!a && !b ? ", " : ""}${!b ? params.to_industry : ""}. ` +
							"Call observe() for valid ids.",
						data: {
							from_industry: params.from_industry,
							to_industry: params.to_industry,
							known: industries.map((i) => i.id),
						},
					});
				}
				from = { id: a.id, x: a.x, y: a.y };
				to = { id: b.id, x: b.x, y: b.y };
			} else {
				if (params.from === undefined || params.to === undefined) {
					return toResult({
						ok: false,
						summary:
							"give both `from` and `to` town ids (bus line), or `from_industry` + " +
							"`to_industry` + `cargo` (freight line).",
						data: { freight: false },
					});
				}
				const a = towns.find((t) => t.id === params.from);
				const b = towns.find((t) => t.id === params.to);
				if (!a || !b) {
					return toResult({
						ok: false,
						summary:
							`unknown town id(s): ${!a ? params.from : ""}${!a && !b ? ", " : ""}${!b ? params.to : ""}. Call observe() for valid ids.`,
						data: { from: params.from, to: params.to, known: towns.map((t) => t.id) },
					});
				}
				from = a;
				to = b;
			}
			const c0 = snap.companies.get(DEFAULT_COMPANY);
			const balance = c0?.economy ? Number(c0.economy.money) : null;
			const est = estimateRoute(from, to, balance);

			// 货运线：问引擎要**它自己的**运价与车型经济（按需，Issue #105）。
			// 拿不到 ⇒ **具名拒绝**（空成功 = 撒谎）。
			let freightData: FreightEconomics | null = null;
			let freightError: string | null = null;
			if (freight && params.cargo) {
				const answer = await deps.sink.gameScriptAwait?.(
					JSON.stringify({
						cmd: "route_economics",
						cargo: params.cargo,
						distance: est.straightTiles,
						days: 1,
					}),
					INSPECT_TIMEOUT_MS,
				);
				if (answer === undefined) {
					freightError =
						"the game's economy channel is not available in this run, so no cargo rate was read";
				} else if (answer === null) {
					freightError = `the game did not answer within ${INSPECT_TIMEOUT_MS} ms, so no cargo rate was read`;
				} else if (answer.ok !== true) {
					freightError = `the game could not price that cargo: ${String(answer.reason ?? "unknown reason")}`;
				} else {
					const data = (answer.data ?? {}) as Record<string, unknown>;
					const income = typeof data.income_per_unit === "number" ? data.income_per_unit : null;
					const rows = Array.isArray(data.engines) ? (data.engines as unknown[]) : [];
					const engines: EngineEconomics[] = rows
						.map((r) => r as Record<string, unknown>)
						.filter((r) => typeof r.id === "number")
						.map((r) => ({
							id: Number(r.id),
							name: typeof r.name === "string" ? r.name : "",
							speed: typeof r.speed === "number" ? r.speed : 0,
							capacity: typeof r.capacity === "number" ? r.capacity : 0,
							price: typeof r.price === "number" ? r.price : 0,
							runningCostPerYear:
								typeof r.running_cost === "number" ? r.running_cost : 0,
							cargo: typeof r.cargo === "string" && r.cargo !== "" ? r.cargo : null,
						}));
					if (income === null) {
						freightError = `the game did not report a rate for cargo "${params.cargo}"`;
					} else {
						// 只留**能拉这个货**的车型（引擎自己的属性）⇒ 逐个算，不替模型选。
						const able = engines.filter((e) => e.cargo === params.cargo);
						freightData = estimateFreightEconomics({
							cargo: params.cargo,
							distanceTiles: est.straightTiles,
							incomePerUnit: income,
							engines: able.length > 0 ? able : engines,
							roadCostLowerBound: est.roadCostLowerBound,
						});
					}
				}
			}

			const data: Record<string, unknown> = { ...est };
			if (freightData) data.freight = freightData;
			return toResult({
				ok: true,
				// Facts in the summary (toResult sends ONLY the summary - MEMORY A7).
				// No preference is stated: the agent weighs these numbers itself.
				summary: freight
					? formatFreightEstimate(est, freightData, freightError, balance)
					: formatTownEstimate(est, balance),
				data,
			});
		},
	};
}

/** 客运线的估价摘要（事实，不含建议）。 */
function formatTownEstimate(est: RouteEstimate, balance: number | null): string {
	return (
		`towns ${est.fromTown}->${est.toTown}: ${est.straightTiles} straight tiles ` +
		`(real road is longer); road-only cost >= £${est.roadCostLowerBound} ` +
		"(stations/depot/vehicles extra); balance £" +
		(balance === null ? "?" : String(balance)) +
		(est.roadCostShareOfBalance === null
			? ""
			: `; road alone = ${(est.roadCostShareOfBalance * 100).toFixed(0)}% of balance`)
	);
}

/** 货运线的估价摘要：运价 + 每个能拉这个货的车型的收入/成本 + 方向。 */
function formatFreightEstimate(
	est: RouteEstimate,
	freight: FreightEconomics | null,
	error: string | null,
	balance: number | null,
): string {
	if (!freight) {
		return (
			`industries ${est.fromTown}->${est.toTown}: ${est.straightTiles} straight tiles; ` +
			`road-only cost >= £${est.roadCostLowerBound} (stations/depot/vehicles extra); ` +
			`balance £${balance === null ? "?" : String(balance)}. ` +
			`no cargo rate: ${error ?? "not requested"}`
		);
	}
	const rows = freight.engines
		.map(
			(e) =>
				`${e.name}: cap ${e.capacity} unit(s), £${e.price}, run £${e.runningCostPerYear}/yr, ` +
				`~${e.transitDays}d one way; revenue <= £${Math.round(e.revenuePerTripUpperBound)}/trip ` +
				`(<= £${Math.round(e.revenuePerDayUpperBound)}/day), cost >= £${e.operatingCostPerDayLowerBound.toFixed(2)}/day, ` +
				`build >= £${e.capexLowerBound}`,
		)
		.join(" | ");
	return (
		`${freight.cargo} over ${freight.distanceTiles} straight tiles: the engine pays ` +
		`<= £${freight.incomePerUnit} per unit (fastest transit; a slower trip earns less). ` +
		`Road-only cost >= £${est.roadCostLowerBound}. ${rows}. ` +
		`Revenue is an UPPER bound (full load), cost a LOWER bound (age, interest, stations, depot extra).`
	);
}

/**
 * `inspect_route` — 线路经济查询（NEXT-2 N2-2）。
 *
 * 为什么需要它：N2-1 让每条线的结果变成事实（车辆数/等待/当年利润），但事实必须
 * **可被主动查询**才有用——否则 agent 只能等 harness 推送，而推送是 harness 在替它
 * 选问题。查询是 agent 自己的动作。
 *
 * 三路径都必须给出明确回答：
 *   - 有 job 且存在 → 该线事实（无任何建议措辞）；
 *   - job 不存在 → 拒绝，并列出已知 job（编造一条不存在的线是构陷）；
 *   - 本模式没有 GS 通道 / 尚无读数 → 拒绝，并说明原因（空成功 = 撒谎）。
 */
export function inspectRouteTool(deps: AgentDeps): AgentTool<typeof InspectRouteSchema, ActionResult> {
	return {
		name: "inspect_route",
		label: "Inspect Route",
		description:
			"Read economics of ordered passenger or freight routes: vehicles, cargo, waiting, attributed deliveries, and YTD profit. Omit job to list all.",
		parameters: InspectRouteSchema,
		execute: async (_id, params) => {
			const gated = requireRouteStats(deps);
			if (!gated.ok) {
				return toResult({ ok: false, summary: gated.summary, data: { available: false } });
			}
			const rawStats = gated.routeStats();
			const attr = deps.freightAttribution?.();
			const byJob = new Map<number, { amount: number | null; reason: string | null }>();
			for (const r of attr?.routes ?? []) {
				byJob.set(r.job, { amount: r.amount, reason: r.reason });
			}
			const stats = rawStats.map((r) => {
				const d = byJob.get(r.job);
				return d ? { ...r, delivered: d.amount, ...(d.reason ? { deliveredReason: d.reason } : {}) } : r;
			});
			if (stats.length === 0) {
				return toResult({
					ok: false,
					summary:
						"no route economics reported yet. The game reports a route once its blueprint " +
						"exists; a route with no stations built yet reads as 0 vehicles.",
					data: { available: true, routes: [] },
				});
			}
			if (params.job === undefined) {
				return toResult({
					ok: true,
					summary: stats.map((r) => formatRouteStats(r)).join("; "),
					data: { available: true, routes: stats },
				});
			}
			const one = stats.find((r) => r.job === params.job);
			if (!one) {
				return toResult({
					ok: false,
					summary:
						`unknown route job ${params.job}. Known jobs: ` +
						`${stats.map((r) => r.job).join(", ")}`,
					data: { available: true, known: stats.map((r) => r.job) },
				});
			}
			return toResult({
				ok: true,
				summary: formatRouteStats(one),
				data: { available: true, route: one },
			});
		},
	};
}

/**
 * L2 查询工具（Issue #13）：**问一个具体的问题，把答案带回来**。
 *
 * 为什么需要：观测面是**周期采样**——它告诉模型"世界此刻长什么样"，却不告诉它
 * "**我那辆车**现在在干什么、载了多少、赚了多少"。没有这些，模型只能猜（或者不停
 * 地 observe 一遍又一遍）。
 *
 * 铁律（与动作工具一样）：
 *   - **要么给出答案，要么明说拿不到**（超时/通道坏了 ⇒ 报"没得到回答"，绝不报"没有"）。
 *   - **不评价**（不说"这辆车很赚"），只给事实。
 *   - 只读：这两个工具**不改变世界**。
 */
export function inspectVehicleTool(deps: AgentDeps): AgentTool<typeof InspectVehicleSchema, ActionResult> {
	return {
		name: "inspect_vehicle",
		label: "Inspect Vehicle",
		description:
			"Ask the game about ONE vehicle: its name, where it is, its type and engine, its age, its " +
			"current speed, how much it is carrying and its profit this year. " +
			"Use it when observe() shows vehicles or a route but not what a specific vehicle is doing. Read-only.",
		executionMode: "sequential",
		parameters: InspectVehicleSchema,
		execute: async (_id, params) => {
			const answer = await deps.sink.gameScriptAwait?.(
				JSON.stringify({ cmd: "inspect_vehicle", vehicle: params.vehicle }),
				INSPECT_TIMEOUT_MS,
			);
			if (answer === undefined) {
				return toResult({
					ok: false,
					summary: `inspect_vehicle is not available in this run (no answer channel); vehicle ${params.vehicle} was not inspected`,
				});
			}
			if (answer === null) {
				return toResult({
					ok: false,
					summary: `no answer from the game within ${INSPECT_TIMEOUT_MS} ms for vehicle ${params.vehicle}; nothing was inspected`,
				});
			}
			if (answer.ok !== true) {
				return toResult({
					ok: false,
					summary: `the game could not inspect vehicle ${params.vehicle}: ${String(answer.reason ?? "unknown reason")}`,
					data: answer,
				});
			}
			const data = (answer.data ?? {}) as Record<string, unknown>;
			return toResult({
				ok: true,
				summary: `vehicle ${params.vehicle}: ${JSON.stringify(data)}`,
				data,
			});
		},
	};
}

/**
 * `diagnose_route` — ask the game **why a route is not moving** (Issue #113).
 *
 * Why this exists: a freight line can be built, refit and "live" while cargo
 * waits at the loading station and **nothing is ever delivered** (real machine,
 * seed 4242). The periodic readings only say "N vehicles are waiting for M" -
 * they cannot say **where the vehicle is stuck**, so the model had to guess.
 *
 * Read-only, on demand (the periodic payload never grows). The **facts** come
 * from the game; the **named reason** is computed here, server-side, from a
 * closed vocabulary - the model never has to infer it.
 */
export function diagnoseRouteTool(deps: AgentDeps): AgentTool<typeof DiagnoseRouteSchema, ActionResult> {
	return {
		name: "diagnose_route",
		label: "Diagnose Route",
		description:
			"Ask the game why a route is not moving: where its vehicles are, how long they have been " +
			"stuck, what orders they have, whether they actually carry this line's cargo, and how much " +
			"cargo waits at each end. The answer names the reason (e.g. the vehicle has not moved, it " +
			"was never refitted to this cargo, its orders are not station orders, nothing is waiting). " +
			"Read-only.",
		executionMode: "sequential",
		parameters: DiagnoseRouteSchema,
		execute: async (_id, params) => {
			const cmd: Record<string, unknown> = { cmd: "route_diag" };
			if (typeof params.job === "number") cmd.job = params.job;
			const answer = await deps.sink.gameScriptAwait?.(JSON.stringify(cmd), INSPECT_TIMEOUT_MS);
			if (answer === undefined) {
				return toResult({
					ok: false,
					summary:
						"diagnose_route is not available in this run (no answer channel); no route was diagnosed",
					data: { available: false },
				});
			}
			if (answer === null) {
				return toResult({
					ok: false,
					summary: `no answer from the game within ${INSPECT_TIMEOUT_MS} ms; no route was diagnosed`,
					data: { available: false },
				});
			}
			if (answer.ok !== true) {
				return toResult({
					ok: false,
					summary: `the game could not diagnose the route: ${String(answer.reason ?? "unknown reason")}`,
					data: answer,
				});
			}
			const data = (answer.data ?? {}) as Record<string, unknown>;
			// 诊断命令自己的错误（某条线读不出来）**必须带出来**：静默丢掉 ⇒
			// 模型看到"没有诊断结果"而不是"这一条读不出来"。
			const diagErrors = Array.isArray(data.errors) ? (data.errors as string[]) : [];
			const rows = Array.isArray(data.routes) ? (data.routes as unknown[]) : [];
			const facts = rows
				.map((r) => r as RouteDiagRoute)
				.filter((r) => typeof r.job === "number")
				.filter((r) => typeof params.job !== "number" || r.job === params.job);
			if (facts.length === 0) {
				return toResult({
					ok: false,
					summary:
						params.job === undefined
							? "the game reports no route yet, so there is nothing to diagnose"
							: `the game reports no route with job ${params.job}, so there is nothing to diagnose`,
					data: { available: true, routes: [] },
				});
			}
			const diagnoses = diagnoseRoutes(facts);
			return toResult({
				ok: true,
				summary:
					// 摘要里给**稳定的 id**（模型/审计能 grep），规范措辞在
					// `data.diagnoses[].label` 里（页面按它显示英文标题）。
					diagnoses.map((d) => `route ${d.job}: ${d.reason} - ${d.detail}`).join("; ") +
					(diagErrors.length > 0 ? ` (the game could not read: ${diagErrors.join("; ")})` : ""),
				data: { available: true, diagnoses, facts, errors: diagErrors },
			});
		},
	};
}

/**
 * `get_industries` — the **full** industry list, on demand.
 *
 * 观测面只带产量前 12 个（取样）；这里给全图，且与取样**同一个扫描**
 * （GS 的 `ScanCargo()`）⇒ 全量与取样不会漂。
 */
export function getIndustriesTool(deps: AgentDeps): AgentTool<typeof GetIndustriesSchema, ActionResult> {
	return {
		name: "get_industries",
		label: "Get Industries",
		description:
			"Get the FULL list of industries on the map: id, cargo, name, last month's production and transport, and stock. " +
			"observe() only carries a sample (the top producers by production); this returns every industry, " +
			"which also tells 'no production' from 'not measured'. " +
			"Pass cargo (e.g. 'COAL') to get only the industries that produce that cargo. Read-only.",		executionMode: "sequential",
		parameters: GetIndustriesSchema,
		execute: async (_id, params) => {
			const cmd: Record<string, unknown> = { cmd: "list_industries" };
			const wanted = typeof params.cargo === "string" && params.cargo !== "" ? params.cargo : null;
			if (wanted !== null) cmd.cargo = wanted;
			const answer = await deps.sink.gameScriptAwait?.(JSON.stringify(cmd), INSPECT_TIMEOUT_MS);
			if (answer === undefined) {
				return toResult({
					ok: false,
					summary: "get_industries is not available in this run (no answer channel); no industries were listed",
				});
			}
			if (answer === null) {
				return toResult({
					ok: false,
					summary: `no answer from the game within ${INSPECT_TIMEOUT_MS} ms; no industries were listed`,
				});
			}
			if (answer.ok !== true) {
				return toResult({
					ok: false,
					summary: `the game could not list the industries: ${String(answer.reason ?? "unknown reason")}`,
					data: answer,
				});
			}
			const data = (answer.data ?? {}) as Record<string, unknown>;
			const rows = Array.isArray(data.industries) ? (data.industries as unknown[]) : [];
			// **摘要必须与实际给出去的东西一致**：
			//   · 过滤时说的是"这个货种的产业"，不是"全图"；
			//   · 标签不存在 ≠ "0 个产业" ⇒ 说"没有这个货种"（缺失 ≠ 0，D60）。
			const cargoKnown = data.cargoKnown;
			let summary: string;
			if (wanted === null) {
				summary = `${rows.length} industries on the map (full list): ${JSON.stringify(data)}`;
			} else if (cargoKnown === false) {
				const labels = Array.isArray(data.cargoLabels) ? (data.cargoLabels as string[]) : [];
				summary =
					`the game has no cargo labelled '${wanted}'` +
					(labels.length > 0 ? ` (available: ${labels.join(", ")})` : "") +
					`; no industries were listed`;
			} else if (cargoKnown === true) {
				summary = `${rows.length} industries produce ${wanted}: ${JSON.stringify(data)}`;
			} else {
				// 游戏没确认标签（老 GS）⇒ 不替它下结论，只报**给了模型的**那份。
				summary = `${rows.length} industries listed for ${wanted}: ${JSON.stringify(data)}`;
			}
			return toResult({
				ok: true,
				summary,
				data,
			});
		},
	};
}

/**
 * `get_cargo` — every cargo type's readings, on demand.
 *
 * 观测面的 `cargoTotals` 只报**有产量**的货种 ⇒ "没有产量"与"没测到"分不开
 * （D60）。这里给**每一个**货种（含 0 产量的），生产/运量/是不是货运。
 */
export function getCargoTool(deps: AgentDeps): AgentTool<typeof GetCargoSchema, ActionResult> {
	return {
		name: "get_cargo",
		label: "Get Cargo",
		description:
			"Get the readings for EVERY cargo type on the map: label, whether it is freight, last month's production and transport. " +
			"observe() only lists the cargo types that had production; use this to tell 'no production' from 'not measured'. Read-only.",
		executionMode: "sequential",
		parameters: GetCargoSchema,
		execute: async (_id) => {
			const answer = await deps.sink.gameScriptAwait?.(
				JSON.stringify({ cmd: "list_cargo" }),
				INSPECT_TIMEOUT_MS,
			);
			if (answer === undefined) {
				return toResult({
					ok: false,
					summary: "get_cargo is not available in this run (no answer channel); no cargo was listed",
				});
			}
			if (answer === null) {
				return toResult({
					ok: false,
					summary: `no answer from the game within ${INSPECT_TIMEOUT_MS} ms; no cargo was listed`,
				});
			}
			if (answer.ok !== true) {
				return toResult({
					ok: false,
					summary: `the game could not list the cargo types: ${String(answer.reason ?? "unknown reason")}`,
					data: answer,
				});
			}
			const data = (answer.data ?? {}) as Record<string, unknown>;
			const rows = Array.isArray(data.readings) ? (data.readings as unknown[]) : [];
			return toResult({
				ok: true,
				summary: `${rows.length} cargo types (full list): ${JSON.stringify(data)}`,
				data,
			});
		},
	};
}

/** `inspect_town` — ask the game about ONE town. */
export function inspectTownTool(deps: AgentDeps): AgentTool<typeof InspectTownSchema, ActionResult> {
	return {
		name: "inspect_town",
		label: "Inspect Town",
		description:
			"Ask the game about ONE town: its name, population, houses, where it is and its growth rate. " +
			"Use it when observe() shows towns but not the details of a specific one. Read-only.",
		executionMode: "sequential",
		parameters: InspectTownSchema,
		execute: async (_id, params) => {
			const answer = await deps.sink.gameScriptAwait?.(
				JSON.stringify({ cmd: "inspect_town", town: params.town }),
				INSPECT_TIMEOUT_MS,
			);
			if (answer === undefined) {
				return toResult({
					ok: false,
					summary: `inspect_town is not available in this run (no answer channel); town ${params.town} was not inspected`,
				});
			}
			if (answer === null) {
				return toResult({
					ok: false,
					summary: `no answer from the game within ${INSPECT_TIMEOUT_MS} ms for town ${params.town}; nothing was inspected`,
				});
			}
			if (answer.ok !== true) {
				return toResult({
					ok: false,
					summary: `the game could not inspect town ${params.town}: ${String(answer.reason ?? "unknown reason")}`,
					data: answer,
				});
			}
			const data = (answer.data ?? {}) as Record<string, unknown>;
			return toResult({
				ok: true,
				summary: `town ${params.town}: ${JSON.stringify(data)}`,
				data,
			});
		},
	};
}
