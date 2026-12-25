/**
 * WorldState — in-memory authoritative accumulation of OpenTTD events.
 *
 * 职责: 消费规范化的 GameEvent, 累积出「当前世界状态」供 UI/决策层快照:
 *   - 当前日期
 *   - 公司注册表 (info/economy/stats)
 *   - 最近事件环形缓冲 (审计/回放)
 * 事实来源: SPEC v0.1.0 (观测闭环). 事件源 = AdminClient -> observer。
 * 禁止: IO; LLM 决策; 直接驱动游戏 (纯状态累积)。
 */

import type { CompanyEconomy, CompanySnapshot, CompanyStats, GameDate, GameEvent } from "../types.js";
import { createDeliveryMeter } from "./delivery-meter.js";
import { createProfitMeter, type ProfitMeter, type ProfitReading } from "./profit-meter.js";
import { quarterIndex, rawToYmd } from "./calendar.js";

/**
 * 有限数 → number，缺/非数 → **null**（"未上报"），不是 0。
 *
 * 为什么单独一个：`Number(x) || 0` 是本文件里反复出现的写法，而它把"没这个读数"
 * 与"读数是零"合并了 —— 页面上两者都渲染成 `0`，于是**未测量的产业看起来像是没在运输**。
 */
function numOrNull(v: unknown): number | null {
	if (v === null || v === undefined || v === "") return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

/**
 * 季度序号（引擎口径）：交付计量器用它认季度边界。
 *
 * 旧的实现按"游戏日 / 90"推季度，那依赖一个**虚构的 360 天年**（旧日历把日历日期
 * 投影到 360 天年上）。现在季度边界来自引擎的日历（1/4/7/10 月 1 日），与引擎
 * 在 calendar 模式下的季度**一致**。
 */
function quarterOf(date: GameDate | null): number {
	if (!date) return 0;
	return quarterIndex(date.raw);
}

function emptyDelivery(): CumulativeRunDelivery {
	return { total: null, missing: 0, quarterChanges: 0, gaps: 0, complete: false };
}

export interface CompanyState {
	/** Last known info snapshot. */
	info: CompanySnapshot | null;
	/** Latest economy (poll or quarterly). */
	economy: CompanyEconomy | null;
	/** Latest stats. */
	stats: CompanyStats | null;
	/** Wall-clock ms of last economy update (for "stale?" UI). */
	lastEconomyAt: number | null;
	/**
	 * Bounded cash/loan/income series for the dashboard curve.
	 *
	 * Kept server-side because the dashboard is a **view**: a browser refresh
	 * used to wipe the whole curve (history lived only in page memory), so an
	 * operator returning to a long run saw a blank chart.
	 */
	history: CompanyHistoryPoint[];
	/**
	 * Cargo + passengers delivered since this session started, integrated across OpenTTD's
	 * quarterly reset of `economy.deliveredCargo` (SPEC §10.65).
	 *
	 * `economy.deliveredCargo` alone is a **per-quarter** counter, so reading it
	 * once at the end measures a random partial quarter - exactly the confound
	 * that made two A/B rounds disagree in direction.
	 */
	deliveredRun: CumulativeRunDelivery;
	/**
	 * 本局的收益读数（Issue #104 P0b）：净现金流 + 逐年的分段 + 与引擎自报的对账。
	 *
	 * null = 没测到（这一局一条经济读数都没有）。**不是 0**。
	 * 口径：净现金流 = `money − loan`（引擎创建公司时二者相等 ⇒ 这就是自创建以来的
	 * 净现金流，含基建/购车/利息，跨年成立；SPEC §10.55 / §10.76）。
	 */
	profit: ProfitReading | null;
}

/** Cumulative cargo plus how trustworthy the accumulation is. */
export interface CumulativeRunDelivery {
	total: number | null;
	/** Readings skipped (counter absent from the packet). */
	missing: number;
	/** Quarter boundaries crossed with the previous total carried over. */
	quarterChanges: number;
	/** Journal breaks: a whole quarter elapsed unseen -> total is a lower bound. */
	gaps: number;
	/** False when whole quarters were missed, so callers can refuse to compare. */
	complete: boolean;
}

/** One sampled point of a company's economy (for the cash/loan/income curve). */
export interface CompanyHistoryPoint {
	at: number;
	/** Game date at sample time (for axis labels); null before the first date event. */
	year: number | null;
	month: number | null;
	/** Day of month (the day-precise label and the decision markers need it). */
	day: number | null;
	money: number;
	loan: number;
	income: number;
}

/** Cap on retained history points per company (~1h at a 5s poll). */
const MAX_HISTORY = 600;

/**
 * One pushed event from the game (Issue #13, S7d).
 *
 * The vocabulary is **closed**: the GS maps the engine's event types onto these
 * names, so the model sees a stable set of facts rather than engine internals.
 */
export interface WorldEventFact {
	/** Monotonic per-session number (oldest first). */
	seq: number;
	/** What happened (closed vocabulary, see `WORLD_EVENT_KINDS`). */
	kind: string;
	/** The vehicle the event is about (null when the event is not about one). */
	vehicle: number | null;
	/** The station the event is about (null when not about one). */
	station: number | null;
	/** The industry the event is about (null when not about one). */
	industry: number | null;
	/** The town the event is about (null when not about one). */
	town: number | null;
}

/**
 * The closed vocabulary of pushed events (Issue #13, S7d).
 *
 * Why closed: the model reads these as **facts**, and a fact with a stable name
 * can be counted, compared and reasoned about. An open vocabulary would leak
 * engine internals into the observation surface.
 */
/** How many pushed events the observation surface keeps (newest win). */
export const WORLD_EVENT_LIMIT = 50;

export const WORLD_EVENT_KINDS = [
	"vehicle_lost",
	"station_first_vehicle",
	"vehicle_waiting_in_depot",
	"vehicle_unprofitable",
	"industry_open",
	"industry_close",
	"town_founded",
] as const;

export interface WorldSnapshot {
	date: GameDate | null;
	/** company id -> state. */
	companies: Map<number, CompanyState>;
	/** Recent events, oldest first. */
	recent: GameEvent[];
	/** Monotonic event count (never reset). */
	totalEvents: number;
	/**
	 * Candidate towns, pushed up by the Bridge GS with its periodic state report.
	 *
	 * Why this exists (SPEC §10.32): the M3 experiment was saturated because the
	 * agent had NO decision to make - it could not even see the towns it was
	 * choosing between, and the tool description told it not to bother choosing.
	 * A task whose entire content is "press go" cannot show whether experience
	 * helps, so the options had to become visible before anything else could work.
	 */
	towns: TownInfo[];
	/**
	 * 地图上的城镇**总数**（GS 的 `tlist.Count()`）。
	 *
	 * 必须与 `towns.length` 分开：GS 只发**人口最多的前 10 个**（`bridge-gs/main.nut`
	 * 的取样），所以 `towns.length` 是"已知候选"而不是"地图全部"。
	 * null = 未收到（页面显示"—"），**不是 0**。
	 */
	townsTotal: number | null;
	/** 产业样本（按产量降序，GS 采样）。 */
	industries: IndustryInfo[];
	/** 地图上的产业总数（`GSIndustryList().Count()`）；null = 未收到。 */
	industriesTotal: number | null;
	/**
	 * 全部产业的**位置与名字**（GS 的 `industry_index`）。
	 *
	 * 货运线路要选"哪座矿 → 哪座厂" ⇒ **坐标是必需事实**，不是细节。
	 * 缺席 = 该 GS 没报（**不是**"地图上没有产业"）。
	 */
	industrySites?: IndustrySite[];
	/**
	 * 货种目录（GS 的 `cargo_catalog`）：哪些货是货运、谁产、谁收。
	 *
	 * 为什么是**事实**而不是模型的功课：车站收什么货由引擎按集货区算，
	 * 模型看不见就只能猜（真机探针：矿场旁的车站**不接受煤**，电站旁的才接受）。
	 * 缺席 = 该 GS 没报（**不是**"没有货种"）。
	 */
	cargoCatalog?: CargoCatalogEntry[];
	/** 按货种聚合的上月产量/运量（原始计数）。 */
	cargoTotals: CargoAmounts[];
	/**
	 * 货运可运链路（货运 F3）：哪些产方真的装得上货。
	 *
	 * 缺席 = 该 GS 没报（**不是**"没有可运的货"）；空数组 = 引擎算出来
	 * **一个都没有**（真的装不上货）。
	 */
	freightLinks?: FreightLink[];
	/** P1-2 车型目录；空 = 未计量。 */
	engines: { id: number; name: string; speed: number; cargo?: string | null }[];
	/**
	 * The game's **push events** (the GS translated them): a vehicle was lost,
	 * the first vehicle reached a station, an industry opened/closed…
	 *
	 * Why they exist (Issue #13, S7d): the engine pushes these, but our
	 * observation surface only ever carried **periodic samples** ⇒ a model could
	 * not see "my bus arrived" or "my truck was scrapped" unless it happened to
	 * look at the right moment. The list is bounded and newest-last.
	 *
	 * Absent = the world state predates the pushed events (older fixtures).
	 * Empty = **no event was pushed** (not "no event happened" — the GS only
	 * forwards the ones it is asked for).
	 */
	worldEvents?: WorldEventFact[];
	/** 本公司口径运量；null = 未收到（不是"零运量"）。 */
	companyCargo: CompanyCargoFacts | null;
	/**
	 * **观测策略**：模型看到的是世界的哪一部分（由 GS 自报，例如
	 * `towns=all;industries=top12`）。
	 *
	 * 为什么它是**事实**而不是细节：两次运行的策略不同 ⇒ 它们**回答的不是同一个
	 * 问题**（哪怕事实的字段结构一模一样 —— 看到全部 26 座城与只看到人口前 10 是
	 * 两个不同的问题）。null = 没报（"没测到"，不是"全部"）。缺省 = 没报。
	 */
	observationPolicy?: string | null;
	/**
	 * The company's **loan ceiling** (how much more it could borrow); null = not
	 * reported. The **interest rate is not exposed by the engine at all**, so it
	 * is "not measured", never a guess.
	 */
	loanCeiling?: number | null;
	/** The game's loan interval (the granularity of a loan change). */
	loanInterval?: number | null;
}

/** One town as the agent sees it - enough to make a real choice. */
/**
 * 一个货种在**产业侧**的上月原始计数（由 GS 上报，**不做比率**）。
 *
 * 为什么只发原始数：比率（"利用率"）有两种口径 —— 产业口径（所有公司）与
 * 公司口径（`GSCargoMonitor`）。把它算在 GS 里就等于把口径藏进管道；
 * 派生放在前端（可单测）并显式标注口径。见 `SPEC.md` §10.99。
 */
export interface CargoAmounts {
	/** 货种标签（`GSCargo.GetCargoLabel`，如 PASS/COAL）——稳定，不像本地化名。 */
	label: string;
	/** 上月产量；null = 未上报/不适用（**不是 0**，D60）。 */
	produced: number | null;
	/** 上月运量；null = 未上报/不适用（**不是 0**，D60；`-1` 是 OpenTTD 的「无此货」）。 */
	transported: number | null;
}

/**
 * 一条**货运可运链路**（货运 F3）：这个货可以从这个产方装走。
 *
 * 为什么需要它：车站收什么货由**引擎按集货区**算 —— 矿场旁的车站**不收煤**
 * （真机探针），所以"这里有煤"不等于"这里能装煤"。模型看不见这条事实，
 * 就会反复提出根本装不上货的线路。
 *
 * 缺席 = 该 GS 没报（**不是**"这张图上不能运货"）。
 */
export interface FreightLink {
	/** 货种标签（稳定，如 "COAL"）。 */
	cargo: string;
	/** 产方产业 id（能装货的那一侧）。 */
	producer: number;
}

/** 一个产业的上月读数（GS 采样，原始计数）。 */
export interface IndustryInfo {
	id: number;
	/** 该行对应的**货种标签**（`GSCargo.GetCargoLabel`，如 COAL/OIL_）。 */
	cargo: string;
	name: string;
	/** 上月产量；null = 未上报/不适用（**不是 0**，D60）。 */
	produced: number | null;
	/** 上月运量；null = 未上报/不适用（**不是 0**，D60；`-1` 是 OpenTTD 的「无此货」）。 */
	transported: number | null;
	/** 等待加工的库存；null = 该产业不接受/不适用（**不是 0**）。 */
	stock: number | null;
}

/**
 * 一个产业在地图上的**位置与名字**（全部产业，GS 的 `industry_index`）。
 *
 * 为什么单独一份：货运线路要选"哪座矿 → 哪座厂"，**没坐标就选不了**；
 * 而产量样本（`IndustryInfo`）只覆盖前 12 个产业，且**一个坐标都没有**。
 */
export interface IndustrySite {
	id: number;
	/** 产业名；空串 = 引擎没报名字（不是 id 字符串）。 */
	name: string;
	x: number;
	y: number;
}

/**
 * 货种目录：标签 + 是不是货运 + 谁产谁收（GS 的 `cargo_catalog`）。
 *
 * - `freight`：`GSCargo.IsFreight`（引擎自己的口径）。
 * - `producers` / `consumers`：产业 id 列表（`GSIndustryList_CargoProducing` /
 *   `GSIndustryList_CargoAccepting`）——**引擎算出的事实**，不是模型该猜的。
 */
export interface CargoCatalogEntry {
	label: string;
	freight: boolean;
	producers: number[];
	consumers: number[];
}

/** 本公司口径的运量（`GSCargoMonitor` 累计 + 游戏季度统计）。 */
export interface CompanyCargoFacts {
	/**
	 * 本会话累计：按货种。
	 *
	 * 口径 = **货运交付到产业**的单轴累计（`GSCargoMonitor` 的产业轴）。
	 * 为什么单轴：城镇轴与产业轴会把**同一笔交付**记两次
	 * （`docs/FREIGHT-LINE-FEASIBILITY.md` §1.4）。
	 * 为什么累计：monitor 是"读一次清零"的增量口径，累计由 harness 做。
	 */
	byCargo: { label: string; amount: number }[];
	/**
	 * 货运 F4（A3）：逐 **(货种, 产业)** 的会话累计。
	 *
	 * 为什么与 `byCargo` 并存而不是替掉它：`byCargo` 是**公司口径**的总量（模型
	 * 看这个）；逐产业的那一层是**归因的原料**（“这批煤送到了哪个产业”）⇒
	 * harness 要靠它把交付归到线路（唯一服务该产业的线）。
	 * 空数组 = 没有逐产业读数（**不是**“每条都是 0”）。
	 */
	byIndustry: { label: string; industry: number; amount: number }[];
	/** 游戏口径：本季度交付总量（所有货种，精确值），用作交叉核对。 */
	quarterDelivered: number | null;
	/** 被监视的规模：货种数与目的地（货种×产业）数——数字本身就是口径的一部分。 */
	monitored: { cargoes: number; destinations: number } | null;
	/**
	 * 计量缺口：累计值是**下界**。
	 *
	 * - `dropped`：监视中的目的地消失前，它未结算的增量拿不回来了（数量未知）。
	 * - `failed`：读失败（-1，参数越界）；**不丢增量**（引擎那边还留着），但读数缺一个。
	 */
	gaps: { dropped: number; error?: string } | null;
}

export interface TownInfo {
	id: number;
	/**
	 * 城镇**名字**（2026-09-25 真机验证 `GSTown.GetName` 存在）。
	 *
	 * 为什么必须有：线路端点此前只能显示 `#4 → #8` —— id 是给机器看的，给人看不出
	 * 是哪两座城，而"为什么 agent 选了这两座城"正是复盘时第一个要回答的问题。
	 * 空串 = 该局没收到名字（旧 GS），页面回退显示 id。
	 */
	name?: string;
	/** Population; the main signal for how much passenger demand exists. */
	population: number | null;
	x: number;
	y: number;
	/** 该镇主货种（GS 取产量最高的 1–2 个）——原始计数，比率由前端派生。 */
	cargo?: CargoAmounts[];
}

export interface WorldStateOptions {
	/** Max events retained in `recent`. Default 500. */
	recentLimit?: number;
	/**
	 * True when loaded from a savegame (fork / resume): baselines the profit
	 * meter's `money - loan` at the first post-load observation (#123).
	 */
	fromSavegame?: boolean;
}

const DEFAULT_RECENT_LIMIT = 500;

/** 计数缺失语义（D60）：缺失/负值 → null；`0` 只能是量出来的 0。 */
function countOr(v: unknown): number | null {
	// `null` 是 GS 的「不适用」编码（负读数 → null）⇒ **不能**折成 0：
	// `Number(null)` 恰好是 0，于是「这个产业不接受这种货」会变成「库存 0 吨」。
	if (v === null || v === undefined || v === "") return null;
	const n = Number(v);
	return Number.isFinite(n) && n >= 0 ? n : null;
}

export class WorldState {
	private date: GameDate | null = null;
	private companies = new Map<number, CompanyState>();
	/**
	 * One delivery meter per company id. Instance state, not module state: two
	 * WorldState instances (tests, or two sessions in one process) must not
	 * accumulate into each other's counters.
	 */
	private meters = new Map<number, ReturnType<typeof createDeliveryMeter>>();
	/**
	 * One profit meter per company id (Issue #104 P0b). Instance state, like the
	 * delivery meters: two WorldState instances must not share a company ledger.
	 */
	private profitMeters = new Map<number, ProfitMeter>();
	private recent: GameEvent[] = [];
	private towns: TownInfo[] = [];
	private townsTotal: number | null = null;
	/** The GS's own statement of what it exposes (null = not reported). */
	private observationPolicy: string | null = null;
	/** The company's loan ceiling (null = not reported). */
	private loanCeiling: number | null = null;
	/** The game's loan interval (null = not reported). */
	private loanInterval: number | null = null;
	private industries: IndustryInfo[] = [];
	private industriesTotal: number | null = null;
	/** 全部产业的位置与名字（货运线路要坐标）。 */
	private industrySites: IndustrySite[] = [];
	/** 货种目录：哪些货是货运、谁产、谁收。 */
	private cargoCatalog: CargoCatalogEntry[] = [];
	private freightLinks: FreightLink[] = [];
	private cargoTotals: CargoAmounts[] = [];
	/** P1-2：可选车型目录（引擎 id/名字/速度/能拉的货）。空 = 未计量（不是没有车）。 */
	private engines: { id: number; name: string; speed: number; cargo: string | null }[] = [];
	/** The pushed game events (Issue #13, S7d). Bounded, oldest first. */
	private worldEvents: WorldEventFact[] = [];
	private companyCargo: CompanyCargoFacts | null = null;
	private totalEvents = 0;
	/** The monotonic number of pushed events (never reset). */
	private worldEventSeq = 0;
	/**
	 * The identity counter for the event list (2026-12-08).
	 *
	 * The world state owns it because it is the **single writer** of `recent`:
	 * the producers' own numbers are per-connection (or 0, for the synthesized
	 * GS game clock) ⇒ they are not identities ⇒ the page's `x-for` key would
	 * repeat ⇒ Alpine rebuilds the whole list every frame.
	 */
	private eventSeq = 0;
	private recentLimit: number;
	private fromSavegame: boolean;

	constructor(opts: WorldStateOptions = {}) {
		this.recentLimit = opts.recentLimit ?? DEFAULT_RECENT_LIMIT;
		this.fromSavegame = opts.fromSavegame === true;
	}

	/**
	 * Apply one normalized event. No-op for kinds we don't track.
	 *
	 * Returns the event **as stored** — with the identity the world state
	 * assigned it (2026-12-08).
	 *
	 * Why the world state owns the number: it is the **single writer** of the
	 * event list the page renders (`recent`), so it is the only place that can
	 * promise the list's keys are **unique**. The producers each have their own
	 * counter — and the GS game clock synthesizes its event with `seq: 0` —
	 * so a producer's number is *not* a per-session identity. The page's
	 * `x-for :key="ev.seq"` needs uniqueness, and duplicate keys make Alpine
	 * tear the whole list down and rebuild it every frame (measured on a real
	 * run: **8,205 DOM mutations/s**, §D173).
	 */
	ingest(ev: GameEvent): GameEvent {
		const stamped: GameEvent = { ...ev, seq: ++this.eventSeq };
		this.totalEvents++;
		this.recent.push(stamped);
		if (this.recent.length > this.recentLimit) this.recent.shift();

		switch (ev.kind) {
			case "date": {
				const p = ev.payload as { raw: number; year: number; month: number; day: number };
				this.applyDate(p.raw, { year: p.year, month: p.month, day: p.day });
				break;
			}
			case "company_new": {
				const p = ev.payload as { id: number };
				if (!this.companies.has(p.id)) {
					this.companies.set(p.id, {
						info: null,
						economy: null,
						stats: null,
						lastEconomyAt: null,
						history: [],
						deliveredRun: emptyDelivery(),
						profit: null,
					});
				}
				break;
			}
			case "company_info": {
				const p = ev.payload as CompanySnapshot;
				this.companies.set(p.id, {
					info: p,
					economy: this.companies.get(p.id)?.economy ?? null,
					stats: this.companies.get(p.id)?.stats ?? null,
					lastEconomyAt: this.companies.get(p.id)?.lastEconomyAt ?? null,
					history: this.companies.get(p.id)?.history ?? [],
					deliveredRun: this.companies.get(p.id)?.deliveredRun ?? emptyDelivery(),
					profit: this.companies.get(p.id)?.profit ?? null,
				});
				break;
			}
			case "company_economy": {
				const p = ev.payload as CompanyEconomy;
				const c = this.upsertCompany(p.id);
				c.economy = p;
				// Integrate across the quarterly reset (SPEC §10.65). Wait for the first
				// known engine date so an early packet cannot poison quarterIdx = 0 (#122).
				if (this.date) {
					const meter = this.meters.get(p.id) ?? createDeliveryMeter();
					this.meters.set(p.id, meter);
					meter.observe(quarterOf(this.date), p.deliveredCargo);
					const st = meter.stats();
					c.deliveredRun = {
						total: meter.total(),
						missing: st.missing,
						quarterChanges: st.quarterChanges,
						gaps: st.gaps,
						complete: st.complete,
					};
				}
				c.lastEconomyAt = ev.ts;
				// 收益读数（Issue #104 P0b）：把这条经济读数喂进积分器。
				// 没有日期就不喂（分段需要日期；净现金流是 `money − loan` 的绝对值，
				// 不依赖首条读数 ⇒ 跳过早期读数不会把净额读错）。
				if (this.date) {
					const pm = this.profitMeters.get(p.id) ?? createProfitMeter({ fromSavegame: this.fromSavegame });
					this.profitMeters.set(p.id, pm);
					pm.observe({ rawDate: this.date.raw, money: p.money, loan: p.loan, income: p.income });
					c.profit = pm.reading();
				}
				// Money is signed (SPEC §10.6); keep it numeric for the chart.
				c.history = [
					...c.history,
					{
						at: ev.ts,
						year: this.date?.year ?? null,
						month: this.date?.month ?? null,
						day: this.date?.day ?? null,
						money: Number(p.money),
						loan: Number(p.loan),
						income: Number(p.income),
					},
				].slice(-MAX_HISTORY);
				break;
			}
			case "company_stats": {
				const p = ev.payload as CompanyStats;
				this.upsertCompany(p.id).stats = p;
				break;
			}
			case "company_remove": {
				const p = ev.payload as { id: number };
				this.companies.delete(p.id);
				this.meters.delete(p.id);
				this.profitMeters.delete(p.id);
				break;
			}
			default:
				break; // console/chat/gamescript/newgame/shutdown not stateful here
		}
		return stamped;
	}

	private upsertCompany(id: number): CompanyState {
		let c = this.companies.get(id);
		if (!c) {
			c = { info: null, economy: null, stats: null, lastEconomyAt: null, history: [], deliveredRun: emptyDelivery(), profit: null };
			this.companies.set(id, c);
		}
		return c;
	}

	/** Deep-ish snapshot (Map cloned). Payloads referenced by identity — immutable by convention. */
	snapshot(): WorldSnapshot {
		return {
			date: this.date ? { ...this.date } : null,
			companies: new Map(this.companies),
			recent: [...this.recent],
			totalEvents: this.totalEvents,
			towns: [...this.towns],
			townsTotal: this.townsTotal,
			industries: [...this.industries],
			industriesTotal: this.industriesTotal,
			industrySites: [...this.industrySites],
			cargoCatalog: [...this.cargoCatalog],
			freightLinks: [...this.freightLinks],
			cargoTotals: [...this.cargoTotals],
			engines: [...this.engines],
			worldEvents: this.worldEvents.map((e) => ({ ...e })),
			companyCargo: this.companyCargo ? { ...this.companyCargo } : null,
			observationPolicy: this.observationPolicy,
			loanCeiling: this.loanCeiling,
			loanInterval: this.loanInterval,
		};
	}

	/**
	 * The current game date, from the Bridge GS's own clock (`GSDate`, every
	 * 200 script ticks ≈ 6 s) — the finest source we have.
	 *
	 * 为什么需要（2026-09-25 真机取证）：admin port 的 DATE 包按 **Monthly**
	 * 订阅（`admin-client.ts` 的 `DEFAULT_SUBSCRIBE`），也就是**一个游戏月**才来一次。
	 * 于是一局 90 秒的真实运行里只收到 **1** 个 date 事件，而页面 health 条的
	 * `worldRate` 判据是"最近 90 s 内有没有新 date" —— 它于是**结构性地**永远报
	 * "world frozen"，哪怕世界每 6 秒推进一次（那次截图里的假事实）。agent 自己的
	 * `observe` 读的也是这个字段，所以模型看到的世界时间同样停在连接那一刻。
	 * 一条按月刷新的通道不能当"当前时间"用。
	 *
	 * 传的是 OpenTTD 的 raw 日期（天数计数），与 admin 包同一坐标系。
	 */
	setDateFromRaw(raw: number): void {
		this.applyDate(raw);
	}

	/**
	 * The ONE writer for `date` (2026-09-25). Two sources feed it now — the
	 * monthly admin packet and the 6-second GS clock — so the field needs one
	 * place deciding which reading wins.
	 *
	 * 规则：**单调**。较旧的读数一律丢弃（哪怕来自自认为"更新"的通道）：把日期
	 * 往回滚会让按 gameDay 判季度的交付计量器（`delivery-meter.ts`）看到季度序号
	 * 倒退，而倒序读数在真实网络里确实会发生。
	 */
	private applyDate(raw: number, ymd?: { year: number; month: number; day: number }): void {
		if (!Number.isFinite(raw)) return;
		if (this.date && raw < this.date.raw) return;
		this.date = ymd
			? { raw, year: ymd.year, month: ymd.month, day: ymd.day }
			: { raw, ...rawToYmd(raw) };
	}

	/**
	 * Replace the town list (the GS owns it - the agent only reads it).
	 *
	 * Sorted by population descending so the most promising candidates come first;
	 * the ORDER is a fact about the world, not advice about what to pick.
	 */
	setEngines(list: { id: number; name: string; speed: number; cargo?: string | null }[]): void {
		this.engines = list.map((e) => ({
			id: Number(e.id),
			name: String(e.name ?? ""),
			speed: Number(e.speed) || 0,
			// 车型能拉什么货：null = 引擎没报（**不是**"什么都拉"）。
			cargo: typeof e.cargo === "string" && e.cargo !== "" ? e.cargo : null,
		}));
	}

	/**
	 * 替换**全部产业**的位置与名字（GS 的 `industry_index`）。
	 *
	 * 货运线路要选"哪座矿 → 哪座厂" ⇒ 坐标是必需事实。
	 * 顺序按 id 升序（确定）；模型看到的顺序不承载任何"建议"。
	 */
	setIndustrySites(list: IndustrySite[]): void {
		this.industrySites = (Array.isArray(list) ? list : [])
			.filter((s) => s && Number.isFinite(Number(s.id)))
			.map((s) => ({
				id: Number(s.id),
				name: String(s.name ?? "").slice(0, 40),
				x: Number(s.x) || 0,
				y: Number(s.y) || 0,
			}))
			.sort((a, b) => a.id - b.id);
	}

	/**
	 * 替换货种目录（GS 的 `cargo_catalog`）。
	 *
	 * `freight` 是引擎自己的口径；`producers`/`consumers` 是产业 id 列表。
	 * 空数组 = 该货种**没有**产方/收方（不是"没测到"——目录本身是全量的）。
	 */
	setCargoCatalog(list: CargoCatalogEntry[]): void {
		this.cargoCatalog = (Array.isArray(list) ? list : [])
			.filter((c) => c && typeof c.label === "string" && c.label !== "")
			.map((c) => ({
				label: String(c.label),
				freight: c.freight === true,
				producers: (Array.isArray(c.producers) ? c.producers : []).map(Number).filter(Number.isFinite),
				consumers: (Array.isArray(c.consumers) ? c.consumers : []).map(Number).filter(Number.isFinite),
			}));
	}

	/**
	 * 替换**货运可运链路**（GS 的 `freight_links`）。
	 *
	 * 顺序按 (货种, 产方 id) 升序（确定；模型的顺序不承载任何建议）。
	 * 空数组 = 引擎算出来**一个可装的产方都没有**（真的装不上货）；
	 * 缺席（没调这个 setter）= 该 GS 没报。
	 */
	setFreightLinks(list: FreightLink[]): void {
		this.freightLinks = (Array.isArray(list) ? list : [])
			.filter((l) => l && typeof l.cargo === "string" && l.cargo !== "" && Number.isFinite(Number(l.producer)))
			.map((l) => ({ cargo: String(l.cargo), producer: Number(l.producer) }))
			.sort((a, b) => (a.cargo === b.cargo ? a.producer - b.producer : a.cargo < b.cargo ? -1 : 1));
	}

	/**
	 * Record the **observation policy** the GS reports (what it exposes).
	 *
	 * Only the GS knows how much of the world it sampled, so it says so; the agent
	 * side never guesses ("all" vs "top 10" is not derivable from the numbers).
	 */
	setObservationPolicy(policy: string | null | undefined): void {
		if (policy === undefined) return;
		this.observationPolicy = typeof policy === "string" && policy.trim() !== "" ? policy.trim() : null;
	}

	/**
	 * Record the financing facts the GS reports (the loan ceiling and the game's
	 * loan interval).
	 *
	 * The **interest rate** is deliberately absent: the script API does not
	 * expose it, so it is "not measured" - a number here would be a guess (D60).
	 */
	setFinancing(ceiling: number | null | undefined, interval: number | null | undefined): void {
		if (ceiling !== undefined) {
			this.loanCeiling = ceiling === null || !Number.isFinite(Number(ceiling)) ? null : Number(ceiling);
		}
		if (interval !== undefined) {
			this.loanInterval = interval === null || !Number.isFinite(Number(interval)) ? null : Number(interval);
		}
	}

	setTowns(towns: TownInfo[], total?: number | null): void {
		// 总数只在**明确给出**时更新：取样列表每帧都到，总数偶尔才带 ——
		// 用 undefined 覆盖会把已知总数抹成 null（页面从"共 42 个"退回"—"）。
		if (total !== undefined) this.townsTotal = total === null || !Number.isFinite(Number(total)) ? null : Number(total);
		this.towns = (Array.isArray(towns) ? towns : [])
			.filter((t) => t && Number.isFinite(t.id))
			.map((t) => ({
				id: Number(t.id),
				// 名字（D55 第三次同类：在"最后一公里"重建对象时漏字段 = 永远到不了页面）。
				// 缺失保持缺失，**不**折叠成 id 字符串或 0。
				...(typeof t.name === "string" && t.name.trim() !== "" ? { name: t.name.trim() } : {}),
				population: Number.isFinite(Number(t.population)) ? Number(t.population) : null,
				x: Number(t.x) || 0,
				y: Number(t.y) || 0,
				// 主货种是可选事实：过滤掉不可用的条目，而不是补 0。
				...(Array.isArray(t.cargo)
					? {
							cargo: t.cargo
								.filter((c) => c && typeof c.label === "string" && Number.isFinite(Number(c.produced)))
								// D60：缺失/负值保持 null（`Number(x) || 0` 会捏造 0）。
								.map((c) => ({ label: String(c.label), produced: countOr(c.produced), transported: countOr(c.transported) })),
						}
					: {}),
			}))
			// null = 未上报（D60）；排序时排最后，不用 0 冒充最小人口。
			.sort((a, b) => (b.population ?? -1) - (a.population ?? -1));
	}

	/**
	 * 替换产业样本（GS 拥有数据，harness 只读）。
	 *
	 * 过滤规则：**拿不到有限产量的条目直接丢掉**。把它当 0 会让页面显示
	 * "该产业不产东西"——那是编造事实（同 `setTowns` 的规则）。
	 * 总数只在明确给出时更新（`undefined` 不覆盖已知值）。
	 */
	setIndustries(list: IndustryInfo[], total?: number | null): void {
		// `null` 是**明确的"未知"**：显式传 null 必须落成 null。
		// （`Number(null) === 0` 会把"未知"变成"零个产业"—— 2026-09-25 同类 bug 第二次。）
		if (total !== undefined) this.industriesTotal = total === null || !Number.isFinite(Number(total)) ? null : Number(total);
		this.industries = (Array.isArray(list) ? list : [])
			// 「拿不到有限产量的条目直接丢掉」——`null` 也算拿不到（`Number(null)` 是 0，
			// 不问就等于把"不知道"当成"不产东西"，那正是本方法要避免的谎）。
			.filter((i) => i && Number.isFinite(Number(i.id)) && numOrNull(i.produced) !== null)
			.map((i) => ({
				id: Number(i.id),
				cargo: String(i.cargo ?? ""),
				name: String(i.name ?? "").slice(0, 40),
				// 过滤后 produced 一定是数（`?? 0` 只是收窄类型，不是折零）。
				produced: numOrNull(i.produced) ?? 0,
				// `transported` 保持 null = **未上报**（2026-09-25）：`Number(x) || 0`
				// 会把"没有这个读数"变成"运了 0 吨"——两者在页面上都显示成 0，
				// 于是"这座产业没参与运输"被说成了"运输量为零"。
				transported: numOrNull(i.transported),
				stock: numOrNull(i.stock),
			}))
			// null 排最后，不用 0 冒充最小产量。
			.sort((a, b) => (b.produced ?? -1) - (a.produced ?? -1));
	}

	setCargoTotals(list: CargoAmounts[]): void {
		this.cargoTotals = (Array.isArray(list) ? list : [])
			.filter((c) => c && typeof c.label === "string" && c.label !== "")
			.map((c) => ({
				label: String(c.label),
				produced: numOrNull(c.produced),
				transported: numOrNull(c.transported),
			}))
			.sort((a, b) => (b.produced ?? -1) - (a.produced ?? -1));
	}

	/** 本公司口径运量。`null` = 未收到（与 `{byCargo: []}` = "收到但为零" 不同）。 */
	/**
	 * Record one pushed game event (Issue #13, S7d).
	 *
	 * The vocabulary is closed (`WORLD_EVENT_KINDS`): the GS maps the engine's
	 * event types onto these names, so the observation surface carries stable
	 * facts. An unknown kind is **dropped** (not stored under a made-up name) and
	 * the count of dropped events is not hidden - the list simply does not grow.
	 *
	 * The list is bounded: the newest `WORLD_EVENT_LIMIT` events are kept, so a
	 * long run cannot grow the context without bound.
	 */
	pushWorldEvent(event: Omit<WorldEventFact, "seq">): void {
		if (!event || !WORLD_EVENT_KINDS.includes(event.kind as (typeof WORLD_EVENT_KINDS)[number])) return;
		const seq = this.worldEventSeq++;
		this.worldEvents.push({
			seq,
			kind: event.kind,
			vehicle: event.vehicle ?? null,
			station: event.station ?? null,
			industry: event.industry ?? null,
			town: event.town ?? null,
		});
		if (this.worldEvents.length > WORLD_EVENT_LIMIT) this.worldEvents = this.worldEvents.slice(-WORLD_EVENT_LIMIT);
	}

	setCompanyCargo(facts: CompanyCargoFacts | null): void {
		if (!facts) { this.companyCargo = null; return; }
		const byCargo = (Array.isArray(facts.byCargo) ? facts.byCargo : [])
			.filter((c) => c && typeof c.label === "string")
			.map((c) => ({ label: String(c.label), amount: Number(c.amount) || 0 }))
			.sort((a, b) => b.amount - a.amount);
		// 逐 (货种, 产业)：**只收真的读数**（amount > 0）——GS 报 0 的行是
		// “监视了但没交付”，不是事实；产业 id 必须是整数（0 是真的产业 id）。
		const byIndustry = (Array.isArray(facts.byIndustry) ? facts.byIndustry : [])
			.filter((r) => r && typeof r.label === "string" && Number.isInteger(Number(r.industry)))
			.map((r) => ({
				label: String(r.label),
				industry: Number(r.industry),
				amount: Number(r.amount) || 0,
			}))
			.filter((r) => r.amount > 0)
			.sort((a, b) => b.amount - a.amount);
		this.companyCargo = {
			byCargo,
			byIndustry,
			quarterDelivered: Number.isFinite(Number(facts.quarterDelivered)) ? Number(facts.quarterDelivered) : null,
			monitored: facts.monitored && Number.isFinite(Number(facts.monitored.cargoes))
				? { cargoes: Number(facts.monitored.cargoes), destinations: Number(facts.monitored.destinations) || 0 }
				: null,
			gaps: facts.gaps && Number.isFinite(Number(facts.gaps.dropped))
				? {
						dropped: Number(facts.gaps.dropped),
						// 读失败时的错误全文（空串 = 没有错误）；失败不许静默（D95）。
						...(typeof facts.gaps.error === "string" && facts.gaps.error !== ""
							? { error: facts.gaps.error }
							: {}),
					}
				: null,
		};
	}

	getTotalEvents(): number {
		return this.totalEvents;
	}

	/** Latest event of a given kind, or null. */
	lastEvent(kind: string): GameEvent | null {
		for (let i = this.recent.length - 1; i >= 0; i--) {
			if (this.recent[i]!.kind === kind) return this.recent[i]!;
		}
		return null;
	}
}
