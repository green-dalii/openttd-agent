/**
 * Unit tests — a **failed** refresh must not destroy what a previous one learned.
 *
 * 背景（2026-11-29，用户报告的真机事故链）：
 *   ① 用户刷新过一次，`MiniMax-M3.1-Flash` 进了**持久化的覆盖层**（models-cache.json）；
 *   ② 之后某次刷新**失败**（key 过期 / 端点 401 / 网络抖动）；
 *   ③ pi-ai 的 `refreshModels` 契约是「返回本次要**保留**的模型列表」，它把返回值
 *      **原样写回 store** ⇒ 我们返回 `[]`（"这次没问到"）就等于说"这个 provider
 *      没有模型了" ⇒ **持久化的覆盖层被清空**；
 *   ④ 于是之前选好的模型变成 `unknown_model` ⇒ 局启动失败 ⇒ 而局失败时**游戏进程
 *      不会退出** ⇒ 端口被占住 ⇒ 用户的下一次 e2e 看到 "ports: already in use"。
 *
 * 也就是说：**"没问到" ≠ "没有"**（D60）。刷新失败时必须把**上一次知道的列表**
 * 原样交回 pi-ai，让它继续保留。
 *
 * 契约（本文件锁住）：
 *   - 刷新失败 ⇒ store 里的条目**一字不差**（模型列表不变）；
 *   - 刷新失败 ⇒ 内存里的列表也不缩水；
 *   - 刷新成功 ⇒ 新模型仍然进去。
 */

import { describe, expect, it, vi } from "vitest";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { createLiveCatalog } from "../../src/agent/live-catalog.js";
import { JsonModelsStore } from "../../src/agent/models-store.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROVIDER = "minimax-cn";
const LIVE_MODEL = "MiniMax-M3.1-Flash";

function creds(withKey = true): CredentialStore {
	const entries = new Map<string, Credential>();
	if (withKey) entries.set(PROVIDER, { type: "api_key", key: "test-key" } as Credential);
	return {
		async read(providerId) {
			return entries.get(providerId);
		},
		async list() {
			return [];
		},
		async modify(providerId, fn) {
			const next = await fn(entries.get(providerId));
			if (next) entries.set(providerId, next);
			return entries.get(providerId);
		},
		async delete(providerId) {
			entries.delete(providerId);
		},
	};
}

/** The shape pi-ai persists for a live-only model. */
function liveEntry() {
	return {
		models: [
			{
				id: LIVE_MODEL,
				name: LIVE_MODEL,
				api: "anthropic-messages",
				provider: PROVIDER,
				baseUrl: "https://api.minimaxi.com/anthropic",
				input: ["text"],
				reasoning: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 204_800,
				maxTokens: 131_072,
			},
		],
		checkedAt: 1_700_000_000_000,
	};
}

function failingFetch(status = 401) {
	return vi.fn(async () => new Response("nope", { status })) as unknown as typeof fetch;
}

function okFetch(ids: string[]) {
	return vi.fn(async () =>
		new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 }),
	) as unknown as typeof fetch;
}

describe("刷新失败不得清空已知的模型（没问到 ≠ 没有）", () => {
	it("store 里上一次的条目在失败刷新后一字不差", async () => {
		const dir = mkdtempSync(join(tmpdir(), "overlay-keep-"));
		const store = new JsonModelsStore(join(dir, "models-cache.json"));
		await store.write(PROVIDER, liveEntry() as never);

		const cat = createLiveCatalog({
			credentials: creds(),
			modelsStore: store,
			fetchImpl: failingFetch(401),
		});
		const result = await cat.refresh(PROVIDER, { force: true });

		// The refresh must report the failure...
		expect(result.problems.length).toBeGreaterThan(0);
		// ...and the thing it learned last time must still be there.
		const after = await store.read(PROVIDER);
		expect(after, "the persisted overlay was deleted by a failed refresh").toBeDefined();
		expect(after!.models.map((m) => (m as { id?: string }).id)).toContain(LIVE_MODEL);
	});

	it("内存里的列表也不缩水（页面不能因为一次失败就把模型藏起来）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "overlay-keep-mem-"));
		const store = new JsonModelsStore(join(dir, "models-cache.json"));
		await store.write(PROVIDER, liveEntry() as never);

		const cat = createLiveCatalog({
			credentials: creds(),
			modelsStore: store,
			fetchImpl: failingFetch(503),
		});
		await cat.refresh(PROVIDER, { allowNetwork: false });
		const before = cat.models(PROVIDER).map((m) => m.id);
		expect(before).toContain(LIVE_MODEL);

		await cat.refresh(PROVIDER, { force: true });
		expect(cat.models(PROVIDER).map((m) => m.id)).toContain(LIVE_MODEL);
	});

	it("刷新成功仍然写入新模型（修的不是别写，是别在失败时写）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "overlay-still-writes-"));
		const store = new JsonModelsStore(join(dir, "models-cache.json"));
		const cat = createLiveCatalog({
			credentials: creds(),
			modelsStore: store,
			fetchImpl: okFetch([LIVE_MODEL, "Brand-New"]),
		});
		await cat.refresh(PROVIDER, { force: true });
		const after = await store.read(PROVIDER);
		expect(after).toBeDefined();
		expect(after!.models.map((m) => (m as { id?: string }).id)).toContain("Brand-New");
	});
});
