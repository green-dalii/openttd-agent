import { describe, expect, it } from "vitest";
import { loadProvidersPage, type TestComponent } from "../helpers/providers-page.js";

describe("providers save: 禁用时必须说明原因（用户报告的事故）", () => {
	it("saveReady() 为假时,saveHint() 必须给出原因——绝不能是沉默的", () => {
		// The regression: the button was disabled, looked enabled, and said nothing.
		// A user cannot distinguish that from a broken save.
		const cases: Array<(c: TestComponent) => void> = [
			(c) => {
				c.custom = false;
				c.providerId = "";
				c.model = "";
			},
			(c) => {
				c.custom = false;
				c.providerId = "google";
				c.model = "";
			},
			(c) => {
				c.custom = true;
				c.form.baseUrl = "";
				c.form.model = "m";
			},
			(c) => {
				c.custom = true;
				c.form.baseUrl = "http://x/v1";
				c.form.model = "";
			},
		];
		for (const setup of cases) {
			const { component } = loadProvidersPage();
			setup(component);
			expect(component.saveReady()).toBe(false);
			expect(
				String(component.saveHint()).length,
				"disabled save with no explanation is indistinguishable from a bug",
			).toBeGreaterThan(0);
			expect(component.saveHint()).not.toBe("");
		}
	});

	it("可用时不显示提示(不干扰正常流程)", () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "deepseek-chat";
		expect(component.saveReady()).toBe(true);
		expect(component.saveHint()).toBe("");
	});

	it("选好 Provider 但没选模型时,提示明确指向模型（这正是用户踩到的状态）", () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "google";
		component.model = "";
		expect(component.saveHint()).toMatch(/model/i);
	});

	it("自定义模式下分别指出 baseUrl 与 model 缺哪个", () => {
		const { component } = loadProvidersPage();
		component.custom = true;
		component.form.baseUrl = "";
		component.form.model = "m";
		expect(component.saveHint()).toMatch(/url/i);
		component.form.baseUrl = "http://x/v1";
		component.form.model = "";
		expect(component.saveHint()).toMatch(/model/i);
	});
});

describe("providers save: 请求链路", () => {
	it("点 Save 会以 POST 把 saveBody() 发到 /api/llm", async () => {
		const { component, fetchLog } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "deepseek-chat";
		await component.save();
		const post = fetchLog.find((c) => c.method === "POST");
		expect(post, "save() must actually send a request").toBeTruthy();
		expect(post!.url).toContain("/api/llm");
		expect(JSON.parse(post!.body!)).toMatchObject({
			source: "catalog",
			providerId: "deepseek",
			model: "deepseek-chat",
		});
	});

	it("成功后给出明确反馈(用户必须知道它成功了)", async () => {
		const { component, toasts } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "deepseek-chat";
		await component.save();
		expect(String(component.msg && component.msg.text ? component.msg.text : component.msg)).toMatch(
			/saved/i,
		);
		expect(toasts.some((t) => /saved/i.test(t.msg))).toBe(true);
	});

	it("成功后不在页面上保留密钥", async () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "deepseek-chat";
		component.catalogKey = "sk-secret";
		await component.save();
		expect(component.catalogKey).toBe("");
		expect(component.form.key).toBe("");
	});

	it("服务端拒绝时给出错误反馈,而不是静默", async () => {
		const { component, toasts } = loadProvidersPage({ status: 400, error: "providerId is required" });
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "m";
		await component.save();
		expect(toasts.some((t) => /failed/i.test(t.msg))).toBe(true);
	});

	it("网络异常时给出错误反馈,而不是静默", async () => {
		const { component, toasts } = loadProvidersPage({ fetchThrows: true });
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "m";
		await component.save();
		expect(toasts.some((t) => /failed/i.test(t.msg))).toBe(true);
	});

	it("保存中会置位 saving,结束后复位(按钮不会永久卡在 'Saving…')", async () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "m";
		await component.save();
		expect(component.saving).toBe(false);
	});
});

describe("providers save: 自定义模式不得继承目录 Provider 的 id", () => {
	it("切到自定义后 providerId 不再是被选中的目录 Provider", async () => {
		// Real defect found while investigating: switching to Custom kept
		// providerId="deepseek" and wrote {"source":"custom","providerId":"deepseek"}
		// to llm.json - a hybrid record that mis-attributes the credential.
		const { component, fetchLog } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.model = "deepseek-chat";
		component.setMode("custom");
		component.form.baseUrl = "http://127.0.0.1:9110/v1";
		component.form.model = "my-model";
		await component.save();
		const post = fetchLog.find((c) => c.method === "POST");
		const body = JSON.parse(post!.body!);
		expect(body.source).toBe("custom");
		expect(body.providerId).not.toBe("deepseek");
	});

	it("切回目录模式时恢复之前选中的 Provider", () => {
		const { component } = loadProvidersPage();
		component.custom = false;
		component.providerId = "deepseek";
		component.setMode("custom");
		component.setMode("catalog");
		expect(component.providerId).toBe("deepseek");
	});

});

describe("刷新模型列表：先把输入框里的 key 存下来（死锁的另一半）", () => {
	it("点了刷新 ⇒ 先 POST 凭据，再请求刷新", async () => {
		const { component, fetchLog } = loadProvidersPage();
		component.custom = false;
		component.providerId = "minimax-cn";
		component.catalogKey = "typed-key";
		await (component.refreshModels as () => Promise<void>)();
		const urls = fetchLog.map((f) => `${f.method} ${f.url}`);
		expect(urls[0], "the key must be stored before the refresh").toBe(
			"POST /api/llm/credentials/minimax-cn",
		);
		expect(urls.some((u) => u.includes("/refresh"))).toBe(true);
		const post = fetchLog.find((f) => f.method === "POST");
		expect(post?.body).toContain("typed-key");
	});

	it("输入框里没有 key ⇒ 不发那个请求（不打扰服务端）", async () => {
		const { component, fetchLog } = loadProvidersPage();
		component.custom = false;
		component.providerId = "minimax-cn";
		component.catalogKey = "   ";
		await (component.refreshModels as () => Promise<void>)();
		expect(fetchLog.some((f) => f.url.includes("/credentials/"))).toBe(false);
		expect(fetchLog.some((f) => f.method === "POST" && f.url.includes("/refresh"))).toBe(true);
	});
});
