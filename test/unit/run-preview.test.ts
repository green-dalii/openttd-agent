/**
 * The next-run preview must equal the run's manifest, field by field.
 *
 * 这是 B2 的验收核心（Issue #34）：页面说"下一次会用什么"，跑完的 manifest
 * 必须**逐字段相同**。否则预览就是一句谎话。
 *
 * 为什么这条测试值钱: 预览与 manifest 是**两条代码路径**（预览算一遍、跑的时候
 * 记一遍）。它们会漂移的唯一原因是"同一件事写了两遍"——而这条测试正是那个
 * 漂移的探测器（D74 的第二道防线）。
 */
import { DEFAULT_DECISION_BUDGET, DEFAULT_FAILURE_BACKOFF_MS } from "../../src/agent/scaffold-knobs.js";
import { describe, expect, it } from "vitest";
import { MANIFEST_FIELDS, projectManifest } from "../../src/util/manifest.js";
import { buildNextRunPreview, PREVIEW_MANIFEST_FIELDS } from "../../src/agent/run-preview.js";
import { resolveRunKnobs, type RunKnobDefaults } from "../../src/agent/run-knobs.js";
import type { RunManifest } from "../../src/types.js";

const DEFAULTS: RunKnobDefaults = {
	seed: 4242,
	model: null,
	gameDays: null,
	scenario: "freeform",
	memoryArm: "treatment",
	thinkingLevel: "off",
	toolBudget: 12,
	contextBudgetTokens: 0,
	decisionBudget: DEFAULT_DECISION_BUDGET,
	failureBackoffMs: DEFAULT_FAILURE_BACKOFF_MS,
	cadenceDays: 0,
	tokenLimit: null,
	costLimit: null,
	backend: "agent",
};

const SELECTION = {
	providerId: "minimax-cn",
	model: "MiniMax-M3.1-Flash",
	api: "anthropic-messages",
	contextWindow: 204800,
	maxTokens: 131072,
	costKnown: false,
};

describe("the preview and the manifest agree", () => {
	it("promises exactly the manifest fields it can know in advance", () => {
		// The manifest also carries `servedModel` / `payloadHash` / … — those are
		// only knowable AFTER the run (the provider may answer with a different
		// model). A preview that promised them would be guessing.
		for (const field of PREVIEW_MANIFEST_FIELDS) {
			expect(MANIFEST_FIELDS).toContain(field);
		}
		const postRunOnly = ["servedModel", "payloadHash", "payloadShapeHash", "payloadCount"];
		for (const field of postRunOnly) {
			expect(PREVIEW_MANIFEST_FIELDS).not.toContain(field);
		}
	});

	it("matches the manifest field by field for the knobs the page set", () => {
		const knobs = resolveRunKnobs(
			{
				seed: 99,
				gameDays: 180,
				scenario: "prebuilt",
				memoryArm: "control",
				thinkingLevel: "high",
				toolBudget: 5,
				tokenLimit: 120_000,
				costLimit: 2.5,
			},
			DEFAULTS,
			["agent"],
		);
		const preview = buildNextRunPreview(knobs, SELECTION);

		// What the runner records for this run (the same values, projected).
		const manifest: RunManifest = projectManifest({
			backend: knobs.backend,
			thinkingLevel: knobs.thinkingLevel,
			toolBudget: knobs.toolBudget,
			decisionBudget: knobs.decisionBudget,
			failureBackoffMs: DEFAULT_FAILURE_BACKOFF_MS,
			cadenceDays: 0,
			scaffoldHash: preview.scaffoldHash,
			observationShapeHash: preview.observationShapeHash,
			tokenLimit: knobs.tokenLimit,
			costLimit: knobs.costLimit,
			model: SELECTION.model,
			api: SELECTION.api,
			contextWindow: SELECTION.contextWindow,
			costKnown: SELECTION.costKnown,
		});

		for (const field of PREVIEW_MANIFEST_FIELDS) {
			expect(manifest[field], `manifest.${field} != preview.${field}`).toBe(preview[field]);
		}
	});

	it("predicts the scaffold hash without a running game (it is a source-level fact)", () => {
		const knobs = resolveRunKnobs({}, DEFAULTS, ["agent"]);
		const preview = buildNextRunPreview(knobs, SELECTION);
		// The value the real run recorded (SPEC §10.124 / the live session of
		// 2026-10-30). If a tool's description or schema ever depends on the
		// world, this test fails instead of the preview quietly lying.
		//
		// 2026-10-30: 7956ab6d8c86fa60 → 3da8a64e1fbe818e（observe 的描述改写：
		// 它现在说清楚自己带哪些事实——城镇名字、货种总量、产业、车型）。
		// 2026-10-31: 3da8a64e1fbe818e → 74f2e64d1e930df3（系统提示改成说清
		// 「分数同时计入货物与客运」——旧的措辞让模型以为自己只被货物打分）。
		// 2026-11-02: 74f2e64d1e930df3 → 2f5b438b462d21a3（系统提示补上**融资机制**：
		// 执行器开工前先把贷款提到上限——不写这句，模型看到自己的余额与贷款突然变动
		// 却无从解释）。⇒ 2026-10-31 那轮基准矩阵（6 格，74f2e64d…）从此是**另一副
		// 脚手架**，跨批次比较会被 Compare 明写出来。
		// 2026-11-02: 2f5b438b462d21a3 → a72a663cdd126090（**工具表变了**：新增 L2 查询
		// 工具 `inspect_vehicle` / `inspect_town` —— 工具的描述与 schema 属于脚手架
		// 指纹 ⇒ 加工具就是换脚手架）。⇒ 2026-10-31 那轮 6 格基准（74f2e64d…）与
		// 2026-11-02 之后的所有局**互不可比**（Compare 按组分开）。
		// 2026-11-08: 41d82339b2925645 → 3b19310088baff6e（货运 F3：工具表多了
		// `build_freight_route`，脚手架指纹覆盖工具表）。
		// 2026-11-03: a72a663cdd126090 → 41d82339b2925645（货运 F1：observe 的描述
		// 说清楚它还带**货种目录**与**产业坐标**——描述属于脚手架指纹 ⇒ 改描述就是
		// 换脚手架）。⇒ 货运 F1 之后的所有局与之前的所有局**互不可比**。
		// 2026-11-08: 3b19310088baff6e → d89a898b6d575e4a（"数据按需全量"：工具表多了
		// 两个**只读**的按需全量工具 `get_industries` / `get_cargo`——工具表属于
		// 脚手架指纹 ⇒ 加工具就是换脚手架）。⇒ 这一版之后的所有局与之前的所有局
		// **互不可比**（Compare 按组分开，明写出来）。
		// 2026-11-11: d89a898b6d575e4a → 3032dab88550d2ef（Issue #105：`estimate_route`
		// 多了货运分支——**工具的描述与 schema 属于脚手架指纹** ⇒ 改工具就是换脚手架）。
		// 2026-11-12: 3032dab88550d2ef → d51169a91e2464e1（Issue #113：工具表多了
		// `diagnose_route`——同样是“改工具就是换脚手架”）。
		// 2026-11-13: d51169a91e2464e1 → 971f2be679712715（`get_industries` 的
		// **货种过滤**真兑现了：描述里加了一句、GS 侧真的按标签过滤 ⇒ 工具描述属于
		// 脚手架指纹 ⇒ 这一版之后的所有局与之前的所有局**互不可比**（观测面指纹没变：
		// `observationShapeHash` 仍是 103aabed827a8def）。
		// 2026-12-02: 971f2be679712715 → 2f2c19f667b76d87（D153 **工具目录瘦身**：
		// 工具描述压缩 11%（10,840 → 9,641 字符 ≈ 2,710 → 2,410 token/请求），
		// 共享的“命令按顺序应用”事实从 6 个工具描述**上移到 system prompt 一次**
		// ⇒ 事实没丢、重复没了。工具描述属于脚手架指纹 ⇒ 这一版之后的所有局与之前
		// 的所有局**互不可比**（观测面指纹没变：仍是 103aabed827a8def）。
		// 2026-12-25: 2f2c19f667b76d87 → 646f3a27d4f2f07d（Phase 2a / Issue #124：
		// 解耦 GS 隐性策略并对齐经济目标 —— 新增 `set_loan` / `cancel_job`（19 工具），
		// 建线工具开放 `engine`/`initial_vehicles`/`order_mode`，SYSTEM_PROMPT 移除过时
		// 事实并按运营利润/游戏日对齐目标；观测面指纹未变）。
		expect(preview.scaffoldHash).toBe("646f3a27d4f2f07d");
	});

	it("keeps the cost-known fact honest (a live-only model has no price table)", () => {
		const knobs = resolveRunKnobs({}, DEFAULTS, ["agent"]);
		const preview = buildNextRunPreview(knobs, { ...SELECTION, costKnown: false });
		// false = unknown, not zero. The efficiency axis must read "not measured".
		expect(preview.costKnown).toBe(false);
	});
});
