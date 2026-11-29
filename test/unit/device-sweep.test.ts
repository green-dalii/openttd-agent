/**
 * N2：装置结果��解析与汇总（纯函数）。
 */

import { describe, expect, it } from "vitest";
import {
	parseDeviceLog,
	summarizeDeviceOutcomes,
	type DeviceOutcome,
} from "../../src/evolution/device-sweep.js";

describe("装置日志的解析", () => {
	it("装好了 ⇒ 读出耗时与那句人话", () => {
		const log =
			"[agent] prebuilt: blueprint sent (towns 3→7); waiting for an operable route…\n" +
			"[agent] prebuilt: ready after 15 sample(s) (stations=2, vehicles=3, attempt 1)\n";
		const out = parseDeviceLog(log);
		expect(out.setupSeconds).toBe(15);
		expect(out.note).toContain("ready");
	});

	it("超时 ⇒ 读出耗时与超时", () => {
		const log = "[agent] prebuilt: TIMEOUT after 240 sample(s) (stations=0, vehicles=0) - this run is NOT a valid measurement\n";
		const out = parseDeviceLog(log);
		expect(out.setupSeconds).toBe(240);
		expect(out.note).toContain("timeout");
	});

	it("全部被拒 ⇒ 没有耗时，但有原因", () => {
		const log = "[agent] prebuilt: the GS refused every blueprint order - scenario not set up\n";
		const out = parseDeviceLog(log);
		expect(out.setupSeconds).toBeNull();
		expect(out.note).toContain("refused");
	});

	it("日志里什么都没有 ⇒ 不许编（null）", () => {
		const out = parseDeviceLog("nothing here\n");
		expect(out.setupSeconds).toBeNull();
		expect(out.note).toBeNull();
	});
});

describe("装置有效样本率的汇总", () => {
	const o = (seed: number, ready: boolean, reason: string | null): DeviceOutcome => ({
		seed,
		ready,
		reason,
		setupSeconds: ready ? 10 : null,
		stations: ready ? 2 : 0,
		vehicles: ready ? 3 : 0,
		delivered: ready ? 5 : 0,
		durationMs: 1000,
		note: null,
	});

	it("有效样本率 = ready / total", () => {
		const s = summarizeDeviceOutcomes([o(1, true, "ready"), o(2, false, "timeout"), o(3, true, "ready"), o(4, false, "timeout")]);
		expect(s.total).toBe(4);
		expect(s.ready).toBe(2);
		expect(s.validRate).toBeCloseTo(0.5);
		expect(s.reasons).toEqual({ ready: 2, timeout: 2 });
		expect(s.dominantFailure).toBe("timeout");
	});

	it("全失败时最常见的原因被点名", () => {
		const s = summarizeDeviceOutcomes([
			o(1, false, "timeout"),
			o(2, false, "order_refused"),
			o(3, false, "order_refused"),
		]);
		expect(s.validRate).toBe(0);
		expect(s.dominantFailure).toBe("order_refused");
	});

	it("全成功 ⇒ 没有主导失败", () => {
		const s = summarizeDeviceOutcomes([o(1, true, "ready"), o(2, true, "ready")]);
		expect(s.validRate).toBe(1);
		expect(s.dominantFailure).toBeNull();
	});

	it("没跑就 null（不折叠成 0）", () => {
		const s = summarizeDeviceOutcomes([]);
		expect(s.total).toBe(0);
		expect(s.validRate).toBeNull();
		expect(s.setupSeconds.median).toBeNull();
	});

	it("耗时中位数与最大值", () => {
		const withSetup = (seed: number, s: number): DeviceOutcome => ({ ...o(seed, true, "ready"), setupSeconds: s });
		const s = summarizeDeviceOutcomes([withSetup(1, 10), withSetup(2, 20), withSetup(3, 30)]);
		expect(s.setupSeconds.median).toBe(20);
		expect(s.setupSeconds.max).toBe(30);
	});
});
