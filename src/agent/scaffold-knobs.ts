/**
 * Re-export of pure scaffold knobs from `src/util/scaffold-knobs.ts`.
 *
 * Keeps existing `src/agent/scaffold-knobs.js` imports working while ensuring
 * `src/config.ts` never depends on `src/agent/`.
 */
export {
	THINKING_LEVELS,
	DEFAULT_TOOL_BUDGET,
	DEFAULT_DECISION_BUDGET,
	DEFAULT_FAILURE_BACKOFF_MS,
	DEFAULT_DECISION_CADENCE_DAYS,
	resolveScaffoldKnobs,
	type ThinkingLevelName,
	type ScaffoldKnobs,
} from "../util/scaffold-knobs.js";
