/**
 * 工具失败的三种结局必须分开（D151）。
 *
 * 为什么（真机 /tmp/calib2 2026-12-01）：
 *   一次工具调用有三种结局，事后分析要能区分：
 *     ① 真的执行了、也成功了；
 *     ② 真的执行了、但**工具自己报错**（参数不对、线路不存在、没车可调）；
 *     ③ **根本没执行**——每决策工具预算用完了，被框架拒绝（0d4eeeb）。
 *   ② 与 ③ 都是 `isError`，在 telemetry 里都记成 `toolFailures`
 *   ⇒ 页面上的"工具失败率"把**框架的拒绝**算成**模型用错工具**
 *   ⇒ 分析时会把"预算太小"误判成"模型不会用工具"。
 *
 * 真机证据：/tmp/calib2 两臂共 27 次失败，逐条核对后
 *   —— 预算拒绝 **0** 次（0d4eeeb 之后拒绝即终止该轮），
 *   —— 真实工具错误 27 次（set_route_vehicles 无车 7、diagnose/inspect/observe 20）。
 *   而这些错误在 audit 里**只有 ok=false，没有原因** ⇒ 事后无法判断是模型的错还是世界的错。
 *
 * 规则：
 *   - 预算拒绝 ⇒ `budgetBlocks`，**不**计入 `toolFailures`；
 *   - 工具真错 ⇒ `toolFailures` + `errorMessage`（原因必须留下）；
 *   - "没测到"仍不等于 0：没有文本就不写 `errorMessage`。
 */

import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { Telemetry } from "../../src/agent/telemetry.js";
import { budgetRefusal } from "../../src/agent/tool-budget.js";

const ev = {
	turnStart: (): AgentEvent => ({ type: "turn_start" }) as AgentEvent,
	toolStart: (id: string, name: string, args: unknown): AgentEvent =>
		({ type: "tool_execution_start", toolCallId: id, toolName: name, args }) as AgentEvent,
	toolEnd: (id: string, name: string, result: unknown, isError: boolean): AgentEvent =>
		({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError }) as AgentEvent,
};

describe("工具失败的分类（D151）", () => {
	it("工具真的报错 ⇒ 计入 toolFailures，并留下原因", () => {
		const t = new Telemetry();
		t.ingestAgentEvent(ev.turnStart());
		t.ingestAgentEvent(ev.toolStart("c1", "set_route_vehicles", {}));
		t.ingestAgentEvent(
			ev.toolEnd(
				"c1",
				"set_route_vehicles",
				{ content: [{ type: "text", text: "not sent" }], details: { ok: false, summary: "not sent: company 0 has 0 vehicles" } },
				true,
			),
		);
		const snap = t.snapshot();
		expect(snap.totals.toolFailures).toBe(1);
		expect(snap.totals.budgetBlocks).toBe(0);
		const step = snap.steps.find((s) => s.tool === "set_route_vehicles");
		expect(step?.ok).toBe(false);
		expect(step?.errorMessage).toContain("company 0 has 0 vehicles");
	});

	it("抛异常的工具（details 为空）⇒ 原因取自错误文本", () => {
		const t = new Telemetry();
		t.ingestAgentEvent(ev.turnStart());
		t.ingestAgentEvent(ev.toolStart("c1", "observe", {}));
		t.ingestAgentEvent(
			ev.toolEnd("c1", "observe", { content: [{ type: "text", text: "GS is not running" }], details: {} }, true),
		);
		const snap = t.snapshot();
		expect(snap.totals.toolFailures).toBe(1);
		expect(snap.steps[0]?.errorMessage).toContain("GS is not running");
	});

	it("预算拒绝 ⇒ 计入 budgetBlocks，**不**算工具失败", () => {
		const t = new Telemetry();
		t.ingestAgentEvent(ev.turnStart());
		t.ingestAgentEvent(ev.toolStart("c1", "build_freight_route", {}));
		t.ingestAgentEvent(
			ev.toolEnd(
				"c1",
				"build_freight_route",
				{ content: [{ type: "text", text: budgetRefusal(24) }], details: {} },
				true,
			),
		);
		const snap = t.snapshot();
		expect(snap.totals.budgetBlocks).toBe(1);
		expect(snap.totals.toolFailures).toBe(0);
		const step = snap.steps[0];
		expect(step?.budgetBlocked).toBe(true);
		// 拒绝的**理由**要留在步骤里（页面与事后分析都要看得见），
		// 但它不是"错误消息"——它不是模型的错。
		expect(step?.summary).toContain("tool budget");
		expect(step?.errorMessage).toBeUndefined();
	});

	it("成功的调用既不算失败也不算拒绝", () => {
		const t = new Telemetry();
		t.ingestAgentEvent(ev.turnStart());
		t.ingestAgentEvent(ev.toolStart("c1", "observe", {}));
		t.ingestAgentEvent(
			ev.toolEnd("c1", "observe", { content: [{ type: "text", text: "ok" }], details: { ok: true } }, false),
		);
		const snap = t.snapshot();
		expect(snap.totals.toolFailures).toBe(0);
		expect(snap.totals.budgetBlocks).toBe(0);
		expect(snap.totals.toolCalls).toBe(1);
	});

	it("逐工具的失败数同样不把预算拒绝算进去", () => {
		const t = new Telemetry();
		t.ingestAgentEvent(ev.turnStart());
		t.ingestAgentEvent(ev.toolStart("c1", "observe", {}));
		t.ingestAgentEvent(
			ev.toolEnd("c1", "observe", { content: [{ type: "text", text: budgetRefusal(24) }], details: {} }, true),
		);
		const byTool = t.snapshot().usage.byTool;
		expect(byTool.find((s) => s.tool === "observe")?.failures).toBe(0);
	});
});
