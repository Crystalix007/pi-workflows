/**
 * Adapter — creates injectable Lua primitives from driver implementations.
 *
 * Each primitive is an async JS function (returns a Promise).  The Lua runtime
 * calls them directly; wasmoon's `:await()` yields the coroutine until the
 * Promise resolves.
 */
import type {
	AdapterDrivers,
	PromptOpts,
	SubagentOpts,
	FanoutOpts,
	FanoutTask,
	ExecOpts,
} from "./driver.ts";
import { luaSchemaToJsonSchema } from "./schema.ts";
import { NoopLogger, type WorkflowLogger } from "../logging.ts";
import {
	withPolicy,
	type PolicyConfig,
	type PolicyContext,
	DEFAULT_POLICY,
} from "../policy.ts";
import { callTodo, todoAvailable } from "./todo.ts";
import { normalizeTimeoutOverride } from "../config.ts";

export type {
	AdapterDrivers,
	PromptDriver,
	SubagentDriver,
	ExecDriver,
} from "./driver.ts";
export { LUA_SCHEMA_PREAMBLE } from "./schema.ts";
export { NoopLogger } from "../logging.ts";
export { DEFAULT_POLICY, WorkflowHaltError } from "../policy.ts";

type PromptFn = (
	text: string,
	schemaTable?: Record<string, unknown>,
) => Promise<unknown>;
type SubagentFn = (
	opts: Record<string, unknown>,
) => Promise<{ text: string; details?: unknown }>;
type FanoutFn = (opts: Record<string, unknown>) => Promise<unknown>;
type ExecFn = (cmd: string) => Promise<string>;

/** A mutable options bag set by the workflow via `set_options()`. */
interface WorkflowOptions {
	context?: "continue" | "fork" | "fresh";
	model?: string;
	cwd?: string;
	timeoutMs?: number;
}

export interface AdapterOptions {
	logger?: WorkflowLogger;
	policy?: PolicyConfig;
}

export function createPrimitives(
	drivers: AdapterDrivers,
	adapterOpts: AdapterOptions = {},
) {
	const opts: WorkflowOptions = {};
	const logger = adapterOpts.logger ?? new NoopLogger();
	const policy = adapterOpts.policy ?? DEFAULT_POLICY;
	const pctx: PolicyContext = { stepIndex: 0, logger, policy };

	// ---- set_options / reset_options ----
	function set_options(o: Record<string, unknown>) {
		if (o.context !== undefined)
			opts.context = o.context as WorkflowOptions["context"];
		if (o.model !== undefined) opts.model = o.model as string;
		if (o.cwd !== undefined) opts.cwd = o.cwd as string;
		if (o.timeoutMs !== undefined)
			opts.timeoutMs = normalizeTimeoutOverride(o.timeoutMs, "set_options");
	}
	function reset_options() {
		delete opts.context;
		delete opts.model;
		delete opts.cwd;
		delete opts.timeoutMs;
	}

	// ---- prompt(text, schema?) => any ----
	const rawPrompt: PromptFn = async (text, schemaTable) => {
		const { timeoutMs: _defaultTimeout, ...promptDefaults } = opts;
		const promptOpts: PromptOpts = { text, ...promptDefaults } as PromptOpts;
		if (schemaTable && typeof schemaTable === "object") {
			promptOpts.schema = luaSchemaToJsonSchema(
				schemaTable as Record<string, any>,
			);
		}
		const res = await drivers.prompt.run(promptOpts);
		return promptOpts.schema === undefined ? res.text : res.result;
	};
	const promptFn = withPolicy("prompt", rawPrompt, pctx);

	// ---- subagent(opts) => { text, details } ----
	const rawSubagent: SubagentFn = async (luaOpts) => {
		const rawCtx: string | undefined =
			(luaOpts.context as string) ?? opts.context;
		const ctx = (
			rawCtx === "continue" ? undefined : rawCtx
		) as SubagentOpts["context"];
		const o: SubagentOpts = {
			agent: luaOpts.agent as string,
			task: luaOpts.task as string,
			context: ctx,
			model: (luaOpts.model as string) ?? opts.model,
			cwd: (luaOpts.cwd as string) ?? opts.cwd,
		};
		const timeoutMs =
			normalizeTimeoutOverride(luaOpts.timeoutMs, "subagent") ?? opts.timeoutMs;
		if (timeoutMs !== undefined) o.timeoutMs = timeoutMs;
		if (luaOpts.outputSchema && typeof luaOpts.outputSchema === "object") {
			o.outputSchema = luaSchemaToJsonSchema(
				luaOpts.outputSchema as Record<string, any>,
			);
		}
		return drivers.subagent.run(o);
	};
	const subagentFn = withPolicy("subagent", rawSubagent, pctx);

	// ---- fanout{ tasks = {...}, concurrency? } => ordered child results ----
	// This is one deterministic Lua step. pi-subagents, not this runtime, owns
	// the concurrent child execution.
	const rawFanout: FanoutFn = async (luaOpts) => {
		if (luaOpts.agent !== undefined || luaOpts.task !== undefined) {
			throw new Error(
				"fanout accepts tasks only; use subagent{agent=…, task=…} for one child",
			);
		}
		if (!Array.isArray(luaOpts.tasks) || luaOpts.tasks.length === 0) {
			throw new Error("fanout requires a non-empty tasks array");
		}
		if (
			luaOpts.concurrency !== undefined &&
			(!Number.isInteger(luaOpts.concurrency) ||
				(luaOpts.concurrency as number) < 1)
		) {
			throw new Error("fanout concurrency must be a positive integer");
		}

		const rawCtx = (luaOpts.context as string) ?? opts.context;
		if (rawCtx === "continue") {
			throw new Error("fanout context must be fresh or fork");
		}
		if (rawCtx !== undefined && rawCtx !== "fresh" && rawCtx !== "fork") {
			throw new Error("fanout context must be fresh or fork");
		}
		const groupModel = (luaOpts.model as string) ?? opts.model;
		const groupCwd = (luaOpts.cwd as string) ?? opts.cwd;
		const tasks: FanoutTask[] = luaOpts.tasks.map((rawTask, index) => {
			if (!rawTask || typeof rawTask !== "object" || Array.isArray(rawTask)) {
				throw new Error(`fanout task ${index + 1} must be an object`);
			}
			const task = rawTask as Record<string, unknown>;
			if (typeof task.agent !== "string" || !task.agent.trim()) {
				throw new Error(`fanout task ${index + 1} requires a non-empty agent`);
			}
			if (typeof task.task !== "string" || !task.task.trim()) {
				throw new Error(`fanout task ${index + 1} requires a non-empty task`);
			}
			const normalized: FanoutTask = {
				agent: task.agent,
				task: task.task,
				model: (task.model as string) ?? groupModel,
				cwd: (task.cwd as string) ?? groupCwd,
			};
			if (task.outputSchema && typeof task.outputSchema === "object") {
				normalized.outputSchema = luaSchemaToJsonSchema(
					task.outputSchema as Record<string, any>,
				);
			}
			return normalized;
		});
		const fanoutOpts: FanoutOpts = {
			tasks,
			context: rawCtx,
			concurrency: luaOpts.concurrency as number | undefined,
			cwd: groupCwd,
			worktree: luaOpts.worktree as boolean | undefined,
		};
		const timeoutMs =
			normalizeTimeoutOverride(luaOpts.timeoutMs, "fanout") ?? opts.timeoutMs;
		if (timeoutMs !== undefined) fanoutOpts.timeoutMs = timeoutMs;
		return drivers.subagent.fanout(fanoutOpts);
	};
	// Retrying after a successful launch can duplicate concurrent side effects.
	const fanoutFn = withPolicy("fanout", rawFanout, pctx, 0);

	// ---- exec(cmd) => stdout ----
	const rawExec: ExecFn = async (cmd) => {
		const execOpts: ExecOpts = { cmd, ...(opts.cwd ? { cwd: opts.cwd } : {}) };
		const r = await drivers.exec.run(execOpts);
		if (r.code !== 0) throw new Error(`exec failed (${r.code}): ${r.stderr}`);
		return r.stdout;
	};
	const execFn = withPolicy("exec", rawExec, pctx);

	return {
		prompt: promptFn,
		subagent: subagentFn,
		fanout: fanoutFn,
		exec: execFn,
		set_options,
		reset_options,
		...(todoAvailable()
			? {
					todo: (action: string, params?: unknown) =>
						callTodo(action, (params || {}) as Record<string, unknown>),
				}
			: {}),
	};
}
