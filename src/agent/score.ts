/**
 * The agent's own score facts (S1).
 *
 * 职责: 把"这一局考了多少分"变成**模型可见的事实**。
 * 事实来源: docs/SCAFFOLD-CONTRACT.md §2.1（`score` 块的形状与语义）；
 *   计分口径见 SPEC.md §10.65（`deliveredRun` = 跨季度积分的累计交付）。
 * 为什么存在: 系统提示词告诉模型"一局按每游戏日交付量计分"，却从不告诉它自己
 *   考了多少分——于是模型无法自我评估，信用分配也没有起点（契约 §5.2 的
 *   Reward/Credit assignment 两行长期是 ❌）。
 * 禁止: 在此给出任何评价（"落后了/做得好"）——只给读数与它的条件。
 * 铁律: 缺失不折零（D60）；`delivered` 必须与该局度量行的 `deliveredRun` 同源同值，
 *   否则模型看到的分与最终被记的分不是同一个分。
 */

/** 模型可见的成绩事实（与契约 §2.1 的形状逐字对应）。 */
export interface ScoreFact {
	/** 本局累计交付（预建场景扣除窗口开启前基线；null = 还没有交付读数）。 */
	delivered: number | null;
	/** delivered / elapsedGameDays（两者任一未知则 null）。 */
	deliveredPerGameDay: number | null;
	/** 本局累计运营利润（运货收入 − 车辆运行成本，不含基建/购车/利息；null = 未测，#124）。 */
	operatingProfit?: number | null;
	/** operatingProfit / elapsedGameDays（主目标口径；null = 未测，#124）。 */
	operatingProfitPerGameDay?: number | null;
	/** 本局已经历的游戏日（null = 未知）。 */
	elapsedGameDays: number | null;
	/** 本局 horizon（未设则 null）。 */
	horizonDays: number | null;
	/** 计分窗口开启的那一天（null = 整局都是窗口）。 */
	scoredFromGameDay: number | null;
	/** 计分窗口是否已开启（预建场景在路线能运货之前为 false）。 */
	windowOpened: boolean;
}

/** 投影成绩事实所需的输入（全部是事实，缺一即为 null）。 */
export interface ScoreInputs {
	/** 本局累计交付读数（null = 尚未测到）。 */
	deliveredTotal: number | null;
	/** 预建场景计分窗口开启前的交付基线（#124；有值时从 deliveredTotal 扣除）。 */
	deliveredAtReady?: number | null;
	/** 本局累计运营利润（null/undefined = 尚未测到，#124）。 */
	operatingProfit?: number | null;
	/**
	 * 本局**已经历**的游戏日（null = 未知）。
	 *
	 * 必须是"这一局经过的天数"，不是绝对游戏日（距 1950-01-01）：度量行记的是
	 * 经过的天数，两边分母不同源时，模型看到的速率与被记下来的速率不是同一个数
	 * （Issue #104 P0b）。
	 */
	elapsedGameDays: number | null;
	/** 本局 horizon（null = 未设）。 */
	horizonDays: number | null;
	/** 计分窗口开启的游戏日（null = 整局都是窗口）。 */
	scoredFromGameDay: number | null;
	/** 计分窗口是否已开启。 */
	windowOpened: boolean;
}

/** 四位小数：给模型看的速率不需要更多精度，也不会引入浮点噪声尾巴。 */
function round4(v: number): number {
	return Math.round(v * 10000) / 10000;
}

/**
 * 把输入投影成模型可见的成绩事实。纯函数。
 *
 * 语义（契约 §2.1）：
 * - `delivered` 就是度量口径的累计交付（同一个数）。
 * - `deliveredPerGameDay` 在分母为 0、分子未知或分母未知时是 `null`（**不是 0**）。
 * - `scoredFromGameDay` / `windowOpened` 只陈述计分窗口，不评价。
 */
export function projectScore(i: ScoreInputs): ScoreFact {
	const elapsedGameDays =
		typeof i.elapsedGameDays === "number" && Number.isFinite(i.elapsedGameDays) ? Math.max(0, i.elapsedGameDays) : null;
	const rawDelivered = typeof i.deliveredTotal === "number" && Number.isFinite(i.deliveredTotal) ? i.deliveredTotal : null;
	const baseline = typeof i.deliveredAtReady === "number" && Number.isFinite(i.deliveredAtReady) ? i.deliveredAtReady : 0;
	const delivered = rawDelivered !== null ? Math.max(0, rawDelivered - baseline) : null;
	const perDay = delivered !== null && elapsedGameDays !== null && elapsedGameDays > 0 ? round4(delivered / elapsedGameDays) : null;
	const opProfit =
		typeof i.operatingProfit === "number" && Number.isFinite(i.operatingProfit) ? i.operatingProfit : null;
	const opPerDay =
		opProfit !== null && elapsedGameDays !== null && elapsedGameDays > 0 ? round4(opProfit / elapsedGameDays) : null;
	return {
		delivered,
		deliveredPerGameDay: perDay,
		...(i.operatingProfit !== undefined
			? { operatingProfit: opProfit, operatingProfitPerGameDay: opPerDay }
			: {}),
		elapsedGameDays,
		horizonDays: typeof i.horizonDays === "number" && Number.isFinite(i.horizonDays) ? i.horizonDays : null,
		scoredFromGameDay:
			typeof i.scoredFromGameDay === "number" && Number.isFinite(i.scoredFromGameDay) ? i.scoredFromGameDay : null,
		windowOpened: i.windowOpened === true,
	};
}

/** 模型可见的一行成绩（用于运行日志；facts only）。 */
export function formatScoreFact(s: ScoreFact): string {
	const opPart =
		s.operatingProfit !== undefined
			? ` operatingProfit=${s.operatingProfit ?? "not measured"} opPerGameDay=${s.operatingProfitPerGameDay ?? "unknown"}`
			: "";
	return (
		`delivered=${s.delivered ?? "not measured"}` +
		` perGameDay=${s.deliveredPerGameDay ?? "unknown"}` +
		opPart +
		` elapsedGameDays=${s.elapsedGameDays ?? "not measured"}` +
		` horizon=${s.horizonDays ?? "none"}` +
		` scoredFromDay=${s.scoredFromGameDay ?? "run start"}` +
		` window=${s.windowOpened ? "open" : "not open"}`
	);
}
