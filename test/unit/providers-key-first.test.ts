/**
 * Unit tests — Providers 页的**先 key 后 model**流程。
 *
 * 背景（用户报告，2026-11-29）：Providers 页把「模型」放在「凭据」上面 ⇒ 用户
 * 先看到一个空/旧的模型下拉，而**填 key 的动作在下面** ⇒ 看起来像"必须先有模型
 * 才能配 key"。真相是反的：**key 是 provider 级事实，模型列表是用 key 换来的**。
 *
 * 因此本页的顺序必须是：provider → API key（存）→ 模型（选）。
 * 规则：
 *   ① provider 还缺 key 时，**模型选择器不可用**，且必须说清为什么（沉默的禁用
 *      控件 = bug，见 MEMORY B8）；
 *   ② 「Save key」只存凭据，不要求模型；存完立刻去取模型列表；
 *   ③ 密钥存下后**立刻从页面清掉**（页面上不留明文）。
 */

import { describe, expect, it } from "vitest";
import { catalogProvider, loadProvidersPage } from "../helpers/providers-page.js";

describe("providers: 先 key 后 model", () => {
	it("provider 缺 key 时，模型选择器不可用，并说明下一步", () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "minimax-cn";
		component.providers = [catalogProvider("minimax-cn", { envKeys: ["MINIMAX_API_KEY"] })];

		expect(component.modelSelectDisabled()).toBe(true);
		const hint = String(component.modelGateHint());
		expect(hint.length, "a disabled control with no explanation is indistinguishable from a bug")
			.toBeGreaterThan(0);
		expect(hint).toMatch(/key/i);
	});

	it("key 已存（或环境里有）时，模型选择器可用，没有多余的拦路提示", () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "minimax-cn";
		component.providers = [catalogProvider("minimax-cn", { configured: true, source: "store" })];
		expect(component.modelSelectDisabled()).toBe(false);
		expect(String(component.modelGateHint())).toBe("");

		component.providers = [
			catalogProvider("minimax-cn", { configured: true, source: "env", envVar: "MINIMAX_API_KEY" }),
		];
		expect(component.modelSelectDisabled()).toBe(false);
	});

	it("「Save key」在没有 provider 或没有输入时不可用，并说明原因", () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "";
		component.catalogKey = "sk-x";
		expect(component.canSaveKey()).toBe(false);
		expect(String(component.keySaveHint())).toMatch(/provider/i);

		component.providerId = "minimax-cn";
		component.catalogKey = "   ";
		expect(component.canSaveKey()).toBe(false);
		expect(String(component.keySaveHint())).toMatch(/key/i);

		component.catalogKey = "sk-x";
		expect(component.canSaveKey()).toBe(true);
		expect(String(component.keySaveHint())).toBe("");
	});

	it("saveKey()：先存凭据，再取模型列表（顺序反了就是又一轮死锁）", async () => {
		const { component, fetchLog } = loadProvidersPage({
			routes: {
				"POST /api/llm/credentials/minimax-cn": { json: { ok: true } },
				"POST /api/llm/catalog/minimax-cn/refresh": {
					json: { models: [{ id: "MiniMax-M3.1-Flash", source: "live" }], fetchedAt: 1 },
				},
			},
		});
		component.custom = false;
		component.providerId = "minimax-cn";
		component.catalogKey = "sk-secret";
		await component.saveKey();

		const order = fetchLog.map((c) => `${c.method} ${c.url}`);
		const postAt = order.findIndex((o) => o.includes("POST /api/llm/credentials/minimax-cn"));
		const refreshAt = order.findIndex((o) => o.includes("POST /api/llm/catalog/minimax-cn/refresh"));
		expect(postAt, "the key must be stored before the list is fetched").toBeGreaterThanOrEqual(0);
		expect(refreshAt).toBeGreaterThan(postAt);
		expect(order[postAt]).toContain("/api/llm/credentials/minimax-cn");
		const post = fetchLog[postAt]!;
		expect(JSON.parse(post.body!)).toEqual({ apiKey: "sk-secret" });
	});

	it("存完 key：输入框清空（页面不留明文），并把新模型装进下拉", async () => {
		const { component } = loadProvidersPage({
			routes: {
				"POST /api/llm/credentials/minimax-cn": { json: { ok: true } },
				"POST /api/llm/catalog/minimax-cn/refresh": {
					json: { models: [{ id: "MiniMax-M3.1-Flash", source: "live" }], fetchedAt: 1 },
				},
			},
		});
		component.custom = false;
		component.providerId = "minimax-cn";
		component.catalogKey = "sk-secret";
		await component.saveKey();

		expect(String(component.catalogKey)).toBe("");
		expect(String(component.msg.text)).toMatch(/key/i);
		const models = component.models as Array<{ id?: string }>;
		expect(models.map((m) => m.id)).toContain("MiniMax-M3.1-Flash");
	});

	it("存 key 失败时必须说出原因（不静默）", async () => {
		const { component } = loadProvidersPage({
			routes: {
				"POST /api/llm/credentials/minimax-cn": {
					status: 400,
					json: { problems: [{ code: "invalid_credential", message: "bad key", hint: "check it" }] },
				},
			},
		});
		component.custom = false;
		component.providerId = "minimax-cn";
		component.catalogKey = "sk-secret";
		await component.saveKey();
		expect(String(component.msg.kind)).toBe("err");
		expect(String(component.msg.text)).toMatch(/bad key/);
		// A failed save must not clear the field: the user would have to retype it.
		expect(String(component.catalogKey)).toBe("sk-secret");
	});
});

/**
 * 预览行里的**旋钮取值**必须按 id 翻（2026-12-09 真机：中文界面里显示
 * "freeform" / "treatment" / "off"）。
 *
 * 那些是**服务端的 id**（它们要原样发回去）⇒ 页面只翻**显示名**，
 * 用的就是 `knob.<key>.<value>` 那一套词条（terms.js）。
 */
describe("configure: 预览里的旋钮取值按 id 翻", () => {
	it("场景/记忆臂/思考档位显示的是词条里的名字，不是服务端的 id", () => {
		const { component } = loadProvidersPage();
		component.preview = {
			providerId: "minimax-cn",
			model: "MiniMax-M3.1-Flash",
			scenario: "freeform",
			memoryArm: "treatment",
			thinkingLevel: "off",
			toolBudget: 24,
			backend: "agent",
		};
		const rows = component.previewRows() as [string, string][];
		const value = (key: string) => rows.find((r) => r[0] === key)?.[1] ?? "";
		// The stub returns the fallback, so the **id must not be the text**.
		expect(value("Scenario")).not.toBe("freeform");
		expect(value("Memory arm")).not.toBe("treatment");
		expect(value("Thinking")).not.toBe("off");
	});
});
