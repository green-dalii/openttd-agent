/**
 * The prebuilt device's valid-sample rate (N2).
 *
 * 为什么要单独测：prebuilt 是"给模型同一种机会"的装置 —— 它的失败率就是**每个矩阵格子
 * 可能是坏格子的概率**。2026-11-18 之前只测过 1 个 seed（22 成功），所以"矩阵结论"一直悬着。
 *
 * 本模块只做**纯计算**：从一局的日志与度量行里读出装置的结果，再汇总。
 * 跑批在 `scripts/prebuilt-device-sweep.ts`（不需要 provider ⇒ 零 token）。
 */

export interface DeviceOutcome {
	seed: number;
	/** 装置是否装好（窗口打开 ⇒ 这一局是可测量的）。 */
	ready: boolean;
	/** "ready" | "timeout" | "order_refused" | null（没读到就是 null，不许猜）。 */
	reason: string | null;
	/** 装置耗时（秒）= 日志里的 sample 数（poll 间隔 1s）。 */
	setupSeconds: number | null;
	stations: number | null;
	vehicles: number | null;
	/** 整局交付（装置可用性的旁证）。 */
	delivered: number | null;
	/** 这一局的墙钟耗时（ms）。 */
	durationMs: number | null;
	/** 原始日志里的一句人话（失败时最有用）。 */
	note: string | null;
}

/** 从装置日志里读出耗时（sample 数 × 1s 的 poll 间隔）与那句人话。 */
export function parseDeviceLog(log: string): { setupSeconds: number | null; note: string | null } {
	const ready = /prebuilt: ready after (\d+) sample\(s\)/.exec(log);
	if (ready) {
		return {
			setupSeconds: Number(ready[1]),
			note: `ready after ${ready[1]} sample(s)`,
		};
	}
	const timeout = /prebuilt: TIMEOUT after (\d+) sample\(s\)/.exec(log);
	if (timeout) {
		return {
			setupSeconds: Number(timeout[1]),
			note: `timeout after ${timeout[1]} sample(s)`,
		};
	}
	const refused = /prebuilt: the GS refused every blueprint order/.exec(log);
	if (refused) {
		return { setupSeconds: null, note: "the GS refused every blueprint order" };
	}
	const notReady = /prebuilt scenario NOT ready \(([^)]*)\)/.exec(log);
	if (notReady) {
		return { setupSeconds: null, note: `not ready (${notReady[1]})` };
	}
	return { setupSeconds: null, note: null };
}

export interface DeviceSweepSummary {
	total: number;
	ready: number;
	/** 有效样本率（0..1）；没跑就 null（不折叠成 0）。 */
	validRate: number | null;
	/** 失败原因分布（"ready" 不计入）。 */
	reasons: Record<string, number>;
	setupSeconds: { median: number | null; max: number | null };
	/** 每一局都失败时最常见的原因（null = 全部成功或没数据）。 */
	dominantFailure: string | null;
}

export function summarizeDeviceOutcomes(outcomes: DeviceOutcome[]): DeviceSweepSummary {
	const reasons: Record<string, number> = {};
	for (const o of outcomes) {
		const key = o.ready ? "ready" : (o.reason ?? "unknown");
		reasons[key] = (reasons[key] ?? 0) + 1;
	}
	const ready = outcomes.filter((o) => o.ready).length;
	const setups = outcomes
		.map((o) => o.setupSeconds)
		.filter((v): v is number => v !== null)
		.sort((a, b) => a - b);
	const median: number | null = setups.length
		? setups.length % 2 === 1
			? setups[(setups.length - 1) / 2]!
			: (setups[setups.length / 2 - 1]! + setups[setups.length / 2]!) / 2
		: null;
	let dominantFailure: string | null = null;
	let best = 0;
	for (const [reason, count] of Object.entries(reasons)) {
		if (reason === "ready") continue;
		if (count > best) {
			best = count;
			dominantFailure = reason;
		}
	}
	return {
		total: outcomes.length,
		ready,
		validRate: outcomes.length ? ready / outcomes.length : null,
		reasons,
		setupSeconds: { median, max: setups.length ? (setups[setups.length - 1] ?? null) : null },
		dominantFailure: ready === outcomes.length ? null : dominantFailure,
	};
}
