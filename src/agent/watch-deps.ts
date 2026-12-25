/**
 * WatchDeps factory — injects agent-layer session/catalog/LLM wiring into
 * `src/game/runner.ts` so `src/game/` never imports from `src/agent/`.
 */
import type { Config } from "../config.js";
import type { WatchDeps } from "../game/runner.js";
import { createLlmApi } from "./llm-api.js";
import { actionCatalog } from "./tools/catalog.js";
import {
	SessionStore,
	buildStageSummary,
	listSessions,
	newSessionId,
	readSession,
	readStageFile,
	reconcileStaleSessions,
} from "./session-store.js";

export function createWatchDeps(cfg: Config): WatchDeps {
	return {
		createSession: () => new SessionStore(cfg.dataDir),
		reconcileStaleSessions: () => reconcileStaleSessions(cfg.dataDir),
		newSessionId: (seed) => newSessionId(seed),
		buildStageSummary: (meta, gameDate, pending) =>
			buildStageSummary(meta as Parameters<typeof buildStageSummary>[0], gameDate, pending),
		listSessions: () => listSessions(cfg.dataDir),
		readSession: (id, limit) => readSession(cfg.dataDir, id, limit ? { limit } : {}),
		readStageFile: (id, file) => readStageFile(cfg.dataDir, id, file),
		capabilities: () => actionCatalog(),
		createLlmApi: () => createLlmApi({ dataDir: cfg.dataDir, cfg, envLlm: cfg.llm }),
	};
}
