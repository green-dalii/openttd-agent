import { sendControlCommand } from "../../src/agent/runner-helpers.js";
import { describe, expect, it } from "vitest";
import * as RH from "../../src/agent/runner-helpers.js";
import type { SessionTotals } from "../../src/types.js";

// The real exports, with their real signatures.
//
// 为什么不再手写一份类型断言（2026-12-11 全面审计）：这段 `as unknown as`
//   把 `totalsFromTelemetry` 的返回类型写成「只有 usage 的两个字段」⇒
//   **真实返回的字段在测试里不存在** ⇒ 一条新加的字段（`costUnknownReason`）
//   被断言成了「类型错误」⇒ 手写的那份契约会**悄悄落后于实现**。
//   ⇒ 现在直接用导出本身：类型跟着实现走，落后就编译不过。
const { savegameName, totalsFromTelemetry } = RH;

/**
 * 每局结束的存档名（2026-09-16，项目所有者要求"能在 OpenTTD 里载入观看结果"）。
 * 名子来自 session id（形如 20260916-154854-seed7），必须对文件系统安全。
 */
describe("savegameName —— 存档文件名净化", () => {
	it("session id 原样可用", () => {
		expect(savegameName("20260916-154854-seed7")).toBe("20260916-154854-seed7");
	});

	it("危险字符被替换（不得路径穿越 / 空格 / 引号进入 rcon）", () => {
		expect(savegameName("../../etc/passwd")).not.toContain("/");
		expect(savegameName('a b"c')).not.toMatch(/[\s"]/);
		expect(savegameName("x; rcon evil")).not.toContain(";");
	});

	it("空/全非法输入有兜底名（不产生空文件名）", () => {
		expect(savegameName("")).toBe("game");
		expect(savegameName("///")).toBe("game");
	});
});

/**
 * G6：峰值请求大小必须从实时遥测**真的**传到会话总计里。
 *
 * 为什么用测试而不是把字段设成必填：必填只能让"没填"变成编译错误，
 * 而 `SessionTotals` 是从**磁盘上的历史 JSON** 读回来的——把字段设成必填只会让
 * 旧记录不合法（旧 metric 行本来就没有这个字段）。所以读取侧宽容、
 * **生产侧由这里的断言钉住**。
 */
describe("totalsFromTelemetry —— G6 峰值请求大小", () => {
	function snap(peak: { tokens: number; turn: number | null }) {
		return {
			usage: {
				total: {
					input: 1,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					reasoning: 0,
					totalTokens: 3,
					costTotal: 0,
				},
				peakRequest: peak,
				byTurn: [],
				byTool: [],
			},
			totals: { decisions: 1, messages: 1, toolCalls: 0, toolFailures: 0 },
		};
	}

	it("把遥测里的峰值（含所在 turn）带进总计", () => {
		const t = totalsFromTelemetry(null as unknown as SessionTotals, snap({ tokens: 41234, turn: 7 }) as never, 3);
		expect(t.usage.peakRequestTokens).toBe(41234);
		expect(t.usage.peakRequestTurn).toBe(7);
	});

	it("没测到时为 0 / null（不是省略、也不是编造一个数）", () => {
		const t = totalsFromTelemetry(null as unknown as SessionTotals, snap({ tokens: 0, turn: null }) as never, 0);
		expect(t.usage.peakRequestTokens).toBe(0);
		expect(t.usage.peakRequestTurn).toBeNull();
	});
});

/**
 * The price gap has to survive the write that happens **after** it.
 *
 * 背景（2026-12-11 全面审计）：`meta.totals` 有**两个写者** ——
 *   `session-store.saveTelemetry()`（收尾时，写 `costKnown` **和** `costUnknownReason`）
 *   与 `totalsFromTelemetry()`（**每决策一次**，只写 `costKnown`）⇒
 *   `SessionStore.update()` 是**整体替换** `totals` ⇒ 后者把前者刚写的
 *   `costUnknownReason` **抹成 undefined** ⇒ 落盘的 meta 里那个字段永远是空的。
 *
 *   页面因此还能说对（它有 fallback 读 `telemetry.json`）⇒ 但**只读 meta.json
 *   的消费者**（导出、离线分析）拿不到「缺价目表」与「价目表只填了一半」的区别。
 *
 * 规则：**同一份数据的两个写者必须写同一组字段** ⇒ 这里补上。
 */
describe("totalsFromTelemetry —— 价格缺口（costUnknownReason）", () => {
	function snapWithBrain(brain: Record<string, unknown>) {
		return {
			usage: {
				total: {
					input: 1,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					reasoning: 0,
					totalTokens: 3,
					costTotal: 0,
				},
				peakRequest: { tokens: 1, turn: 1 },
				byTurn: [],
				byTool: [],
			},
			totals: { decisions: 1, messages: 1, toolCalls: 0, toolFailures: 0 },
			brain,
		};
	}

	it("价目表只填了一半：理由被带进总计（不会被下一次写抹掉）", () => {
		const t = totalsFromTelemetry(
			null as unknown as SessionTotals,
			snapWithBrain({ costKnown: false, costUnknownReason: "incomplete_price_table" }) as never,
			1,
		);
		expect(t.usage.costKnown).toBe(false);
		expect(t.usage.costUnknownReason).toBe("incomplete_price_table");
	});

	it("没有价目表：理由也在", () => {
		const t = totalsFromTelemetry(
			null as unknown as SessionTotals,
			snapWithBrain({ costKnown: false, costUnknownReason: "no_price_table" }) as never,
			1,
		);
		expect(t.usage.costUnknownReason).toBe("no_price_table");
	});

	it("有价目表：costKnown 为真 ⇒ 不写理由（不是空串）", () => {
		const t = totalsFromTelemetry(
			null as unknown as SessionTotals,
			snapWithBrain({ costKnown: true }) as never,
			1,
		);
		expect(t.usage.costKnown).toBe(true);
		expect(t.usage.costUnknownReason).toBeUndefined();
	});
});

/**
 * `sendControlCommand`：暂停/恢复的投递必须可观测（2026-09-23 真机事故）。
 *
 * 旧实现 `try { client?.rcon("pause") } catch {}`：不 await → 异步失败进不了 catch
 * （**空 catch 什么都抓不到**），且结果无人记录 → 页面可以声称"已暂停"而世界仍在跑。
 *
 * 事实依据（OpenTTD `src/console_cmds.cpp`）：专用服务器**首次 `pause` 不打印任何东西**，
 * 所以 `reply === ""` 是"已投递"，而 `null` 是"超时未确认"——两者不能混为一谈。
 */
describe("sendControlCommand", () => {
	it("空回显 → 已投递（专用服务器首次 pause 的正常情形）", async () => {
		const r = await sendControlCommand({ rconAwait: async () => "" }, "pause");
		expect(r.delivered).toBe(true);
		expect(r.reply).toBe("");
	});

	it("超时（null）→ **未确认**，不能当成成功", async () => {
		const r = await sendControlCommand({ rconAwait: async () => null }, "pause");
		expect(r.delivered).toBe(false);
		expect(r.error).toContain("timeout");
	});

	it("通道抛错 → 未投递，且错误被保留", async () => {
		const r = await sendControlCommand(
			{
				rconAwait: async () => {
					throw new Error("socket closed");
				},
			},
			"unpause",
		);
		expect(r.delivered).toBe(false);
		expect(r.error).toContain("socket closed");
	});

	it("没有 rcon 通道（watch 模式）→ 具名失败，而不是静默成功", async () => {
		expect((await sendControlCommand(null, "pause")).error).toBe("no rcon channel");
		expect((await sendControlCommand({}, "pause")).delivered).toBe(false);
	});
});
