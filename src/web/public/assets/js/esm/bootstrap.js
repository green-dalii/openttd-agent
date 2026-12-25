/**
 * Native ES Module bootstrap (D-A4 incremental ESM migration, #126).
 *
 * Zero-build browser ESM entry loaded via `<script type="module">` on dashboard
 * pages. Provides pure module helpers and marks native ESM availability without
 * disrupting existing Alpine/uPlot classic script globals.
 */

/**
 * Clamp a numeric value into `[min, max]`, returning `min` for non-finite inputs.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clampRange(value, min, max) {
	if (typeof value !== "number" || !Number.isFinite(value)) return min;
	if (value < min) return min;
	if (value > max) return max;
	return value;
}

/**
 * Coerce unknown input into a finite number or `null` (never fabricates 0).
 * @param {unknown} value
 * @returns {number | null}
 */
export function safeFiniteNumber(value) {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/**
 * Format a timestamp (ms) into compact ISO-8601 `YYYY-MM-DD HH:MM:SS` UTC.
 * @param {number | null | undefined} ms
 * @returns {string}
 */
export function formatUtcTimestamp(ms) {
	const n = safeFiniteNumber(ms);
	if (n === null) return "—";
	return new Date(n).toISOString().slice(0, 19).replace("T", " ");
}

if (typeof window !== "undefined") {
	window.OTTD_ESM = {
		version: 1,
		clampRange,
		safeFiniteNumber,
		formatUtcTimestamp,
	};
}
