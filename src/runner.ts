import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { LuaRuntime } from "./lua/runtime.ts";
import {
	createPrimitives,
	LUA_SCHEMA_PREAMBLE,
	NoopLogger,
} from "./adapter/index.ts";
import { SdkPromptDriver } from "./adapter/sdk-driver.ts";
import { RpcSubagentDriver, type EventBus } from "./adapter/rpc-driver.ts";
import { NodeExecDriver } from "./adapter/pi-exec.ts";
import { resolve, resolveInline } from "./discovery.ts";
import {
	normalizeTimeoutOverride,
	subagentTimeoutMs,
	workflowTimeoutMs,
} from "./config.ts";
import type { WorkflowLogger } from "./logging.ts";

export type WorkflowSourceKind = "name" | "path" | "inline";

export interface RunWorkflowOptions {
	/** Provides the pi-subagents RPC event bus (usually the live ExtensionAPI). */
	events: EventBus;
	specifier: string;
	kind?: WorkflowSourceKind;
	args?: unknown;
	modelRegistry?: ModelRegistry;
	logger?: WorkflowLogger;
	/** Default working directory for exec() when the workflow sets no cwd. */
	cwd?: string;
	/** Whole-workflow wall-clock override (ms or config sentinel). */
	timeoutMs?: number | string;
}

/**
 * Shared workflow runner used by the Pi tool, `/wf`, and the external control
 * server. The caller supplies live host resources so external calls still use
 * the running Pi process's model registry and pi-subagents RPC bus.
 */
export async function runWorkflow(
	opts: RunWorkflowOptions,
): Promise<unknown> {
	const kind = opts.kind ?? "inline";
	let code: string;
	switch (kind) {
		case "inline":
			code = resolveInline(opts.specifier).code;
			break;
		case "path":
			code = readFileSync(opts.specifier, "utf8");
			break;
		default:
			code = resolve(opts.specifier).code;
	}

	const logger = opts.logger ?? new NoopLogger();
	const promptDriver = new SdkPromptDriver(opts.modelRegistry, logger);
	const subagentDriver = new RpcSubagentDriver(
		opts.events,
		2000,
		subagentTimeoutMs(),
		logger,
	);
	const execDriver = new NodeExecDriver(opts.cwd);
	const primitives = createPrimitives(
		{
			prompt: promptDriver,
			subagent: subagentDriver,
			exec: execDriver,
		},
		{ logger },
	);

	const timeoutOverride = normalizeTimeoutOverride(opts.timeoutMs, "run");
	const totalTimeoutMs = timeoutOverride ?? workflowTimeoutMs();
	const workflowRef = kind === "inline" ? "inline" : opts.specifier;

	let runtime: LuaRuntime | undefined;
	let finalError: string | undefined;
	logger.runStart(workflowRef);
	try {
		runtime = await LuaRuntime.create(primitives, {
			cpuSliceMs: 1000,
			totalTimeoutMs,
		});
		if (opts.args !== undefined) runtime.inject({ _WF_ARGS: opts.args });
		const fullCode = `${LUA_SCHEMA_PREAMBLE}\n${code}`;
		const results = await runtime.run(fullCode);
		return results.length === 1 ? results[0] : results;
	} catch (e) {
		finalError = e instanceof Error ? e.message : String(e);
		throw e;
	} finally {
		try {
			logger.runEnd(finalError);
		} catch {
			/* logging must not mask the workflow result */
		}
		await runtime?.dispose();
	}
}
