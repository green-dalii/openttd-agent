/**
 * Shared test helper — read the complete BridgeV1 GS source (`main.nut` + `exec-core.nut`).
 *
 * Extracted in Phase 3 (#126) when `ExecCore` moved into `exec-core.nut` via
 * `require("exec-core.nut")`, so static guard tests keep inspecting the full pack.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const BRIDGE_DIR = path.join(process.cwd(), "src/game/squirrel/bridge-gs");

export function readBridgeGsMain(): string {
	return readFileSync(path.join(BRIDGE_DIR, "main.nut"), "utf8");
}

export function readBridgeGsExecCore(): string {
	return readFileSync(path.join(BRIDGE_DIR, "exec-core.nut"), "utf8");
}

export function readBridgeGs(): string {
	return `${readBridgeGsMain()}\n${readBridgeGsExecCore()}`;
}
