import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { WorkflowLogger } from "./logging.ts";
import type { WorkflowSourceKind } from "./runner.ts";
import { ensureHostModuleHooks } from "./host-modules.ts";

export type ExternalSessionMode = "memory" | "persist";

export interface ExternalRunOptions {
	/** Workflow name, path, or inline Lua source (according to `kind`). */
	specifier: string;
	kind?: WorkflowSourceKind;
	/** JSON-serializable arguments exposed in Lua as `_WF_ARGS`. */
	args?: unknown;
	/** Working directory for the new Pi session (default: process.cwd()). */
	cwd?: string;
	/** Pi agent config directory (default: getAgentDir()). */
	agentDir?: string;
	/** Whole-workflow wall-clock cap override (ms or sentinel). */
	timeoutMs?: number | string;
	/**
	 * `"persist"` (default) creates a new session file; `"memory"` is ephemeral.
	 */
	sessionMode?: ExternalSessionMode;
	/** Load configured Pi extensions (required for subagent()/fanout()). Default true. */
	loadExtensions?: boolean;
	/** Shared event bus for extensions; defaults to a fresh bus per run. */
	eventBus?: EventBus;
	/** Optional logger (step logs are also appended to the new Pi session). */
	logger?: WorkflowLogger;
}

export interface ExternalRunResult {
	result: unknown;
	sessionId: string;
	sessionFile?: string;
	cwd: string;
}

/**
 * Spin up a brand-new Pi session via the SDK and run a workflow inside it.
 *
 * The new session gets its own extension runtime and shared event bus, so
 * `subagent()` / `fanout()` can talk to `pi-subagents`'s in-process RPC bridge
 * and the workflow steps use this session's model registry and cwd. Workflow
 * progress is appended to the new session as `pi-workflows` custom entries.
 *
 * The Pi SDK is imported lazily after installing host-module fallbacks, so
 * standalone CLI/API use works even when Pi's managed package install left no
 * physical copy of the host-provided peers in node_modules.
 */
export async function runWorkflowInNewSession(
	opts: ExternalRunOptions,
): Promise<ExternalRunResult> {
	ensureHostModuleHooks();
	const { runWorkflowInNewSession: run } = await import("./external-session.ts");
	return run(opts);
}
