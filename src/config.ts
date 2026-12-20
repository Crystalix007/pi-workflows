/**
 * Runtime configuration for pi-workflows, resolved from environment variables.
 *
 * Timeout values accept a positive number of milliseconds, or one of
 * `0` / `off` / `none` / `unlimited` / `infinity` to disable the limit.
 */

/** Default hard wall-clock cap on one workflow run (10 minutes). */
export const DEFAULT_WORKFLOW_TIMEOUT_MS = 600_000;
/** Default per-subagent / per-fanout wait timeout (5 minutes). */
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 300_000;

const UNBOUNDED_VALUES = new Set(["0", "off", "none", "unlimited", "infinity"]);

/**
 * Parse a timeout string. Returns `Infinity` for unbounded sentinels,
 * the millisecond value for positive numbers, or `undefined` if invalid.
 */
export function parseTimeoutMs(raw: string | undefined): number | undefined {
	if (raw == null) return undefined;
	const value = raw.trim().toLowerCase();
	if (value === "") return undefined;
	if (UNBOUNDED_VALUES.has(value)) return Infinity;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) return undefined;
	return n === 0 ? Infinity : n;
}

function envTimeout(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
): number {
	const parsed = parseTimeoutMs(env[name]);
	return parsed ?? fallback;
}

/**
 * Whole-workflow wall-clock cap in ms (`PI_WORKFLOWS_TIMEOUT_MS`).
 * Set to `0` / `off` / `none` / `unlimited` / `infinity` to run unbounded.
 * Default: 600 000 (10 minutes).
 */
export function workflowTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return envTimeout(
		env,
		"PI_WORKFLOWS_TIMEOUT_MS",
		DEFAULT_WORKFLOW_TIMEOUT_MS,
	);
}

/**
 * Normalize a workflow-supplied timeout override (`subagent{timeoutMs=…}`,
 * `fanout{timeoutMs=…}`, `set_options{timeoutMs=…}`): positive ms, or
 * `0`/`Infinity`/string sentinels → `Infinity` (unbounded); nullish →
 * `undefined` (use the driver/env default). Throws on anything else.
 */
export function normalizeTimeoutOverride(
	value: unknown,
	label = "workflow",
): number | undefined {
	if (value == null) return undefined;
	if (typeof value === "string") {
		const parsed = parseTimeoutMs(value);
		if (parsed !== undefined) return parsed;
	} else if (typeof value === "number") {
		if (!Number.isNaN(value) && value >= 0) {
			return value === 0 ? Infinity : value;
		}
	}
	throw new Error(
		`${label} timeoutMs must be a non-negative number of ms or "unlimited"`,
	);
}

/**
 * Per-`subagent()` / per-`fanout()` wait timeout in ms
 * (`PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS`).
 * Set to `0` / `off` / `none` / `unlimited` / `infinity` to wait unbounded.
 * Default: 300 000 (5 minutes).
 */
export function subagentTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return envTimeout(
		env,
		"PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS",
		DEFAULT_SUBAGENT_TIMEOUT_MS,
	);
}

/**
 * Whether CLI progress output should include live model activity
 * (`PI_WORKFLOWS_TRACE`). Enabled by `1` / `true` / `yes` / `on`.
 */
export function workflowTraceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_WORKFLOWS_TRACE?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}
