/**
 * The sessions a data dir owns — including the ones an experiment spread over
 * its pair directories.
 *
 * 现象（2026-12-04 真机）：实验根目录 `/tmp/n1new` 下有 4 个 `pair-*` 目录，
 * 每个目录的 `sessions/` 里各有一两局 ⇒ `/api/sessions` 只读**根目录**的
 * `sessions/index.json` ⇒ **返回 0 局** ⇒ History 页的「局数」列表与回放
 * 面板全空，而同一次实验的度量行（读台账，读了所有 pair 目录）在 Compare 页
 * 明明有 8 局 ⇒ **同一屏上两个真相**。
 *
 * 根因：两个数据源读**不同的目录范围**（台账=根+pair，会话=只有根）。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listSessions, readSession, readSessionTimeline, sessionHooks } from "../../src/agent/session-store.js";
import { pairDirName } from "../../src/evolution/pair-layout.js";

function writeSession(root: string, id: string, startedAt: number): void {
	const dir = join(root, "sessions", id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, startedAt, status: "completed" }));
	writeFileSync(join(dir, "audit.jsonl"), "");
}

function writeIndex(root: string, ids: string[], startedAt: number): void {
	mkdirSync(join(root, "sessions"), { recursive: true });
	writeFileSync(
		join(root, "sessions", "index.json"),
		JSON.stringify({ sessions: ids.map((id) => ({ id, startedAt, status: "completed" })) }),
	);
}

describe("a data dir's sessions", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const r of roots) rmSync(r, { recursive: true, force: true });
		roots.length = 0;
	});

	it("lists the runs an experiment spread over its pair directories", () => {
		const root = mkdtempSync(join(tmpdir(), "scope-"));
		roots.push(root);
		const pair = join(root, pairDirName(1, 11));
		mkdirSync(pair, { recursive: true });
		writeSession(pair, "ctl-11", 1_000);
		writeSession(pair, "trt-11", 2_000);
		writeIndex(pair, ["ctl-11", "trt-11"], 1_000);

		const listed = listSessions(root).map((s) => s.id);
		expect(listed).toContain("ctl-11");
		expect(listed).toContain("trt-11");
	});

	it("keeps a plain data dir behaving exactly as before", () => {
		const root = mkdtempSync(join(tmpdir(), "scope-"));
		roots.push(root);
		writeSession(root, "solo", 1_000);
		writeIndex(root, ["solo"], 1_000);
		expect(listSessions(root).map((s) => s.id)).toEqual(["solo"]);
	});

	it("reads a run that lives in a pair directory", () => {
		const root = mkdtempSync(join(tmpdir(), "scope-"));
		roots.push(root);
		const pair = join(root, pairDirName(2, 33));
		mkdirSync(pair, { recursive: true });
		writeSession(pair, "trt-33", 3_000);
		writeIndex(pair, ["trt-33"], 3_000);

		expect(readSession(root, "trt-33")?.meta.id).toBe("trt-33");
		expect(readSessionTimeline(root, "trt-33")).not.toBeNull();
	});

	it("tells the page which **pair** a run belongs to (and which arm it is)", () => {
		const root = mkdtempSync(join(tmpdir(), "scope-"));
		roots.push(root);
		const pair = join(root, pairDirName(1, 11));
		mkdirSync(pair, { recursive: true });
		writeSession(pair, "ctl-11", 1_000);
		writeIndex(pair, ["ctl-11"], 1_000);
		writeSession(root, "solo", 1_000);
		writeIndex(root, ["solo"], 1_000);

		const listed = sessionHooks(root).list() as { id: string; arm?: string; pair: { id: string; index: number; seed: number } | null }[];
		const byId = new Map(listed.map((s) => [s.id, s]));
		expect(byId.get("ctl-11")?.pair).toEqual({ id: "pair-1-seed11", index: 1, seed: 11 });
		// A run that lives in the data dir itself belongs to no pair.
		expect(byId.get("solo")?.pair ?? null).toBeNull();
	});

	it("never lists the same run twice when two dirs share an id", () => {
		const root = mkdtempSync(join(tmpdir(), "scope-"));
		roots.push(root);
		writeSession(root, "dup", 1_000);
		writeIndex(root, ["dup"], 1_000);
		const pair = join(root, pairDirName(1, 11));
		mkdirSync(pair, { recursive: true });
		writeSession(pair, "dup", 1_000);
		writeIndex(pair, ["dup"], 1_000);

		expect(listSessions(root).filter((s) => s.id === "dup")).toHaveLength(1);
	});
});
