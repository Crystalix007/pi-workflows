import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	createEventBus,
	getAgentDir,
	SessionManager,
	type EventBus,
} from "@earendil-works/pi-coding-agent";
import { CompositeLogger, PiSessionLogger, type WorkflowLogger } from "./logging.ts";
import { runWorkflow, type WorkflowSourceKind } from "./runner.ts";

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
 */
export async function runWorkflowInNewSession(
	opts: ExternalRunOptions,
): Promise<ExternalRunResult> {
	const cwd = opts.cwd ?? process.cwd();
	const agentDir = opts.agentDir ?? getAgentDir();
	const eventBus = opts.eventBus ?? createEventBus();
	const loadExtensions = opts.loadExtensions ?? true;

	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: {
			eventBus,
			...(loadExtensions ? {} : { noExtensions: true }),
		},
	});

	const sessionManager =
		(opts.sessionMode ?? "persist") === "memory"
			? SessionManager.inMemory(cwd)
			: SessionManager.create(cwd);

	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager,
		sessionStartEvent: { type: "session_start", reason: "startup" },
	});

	try {
		// Emits session_start to loaded extensions (initializes pi-subagents RPC).
		await session.bindExtensions({});

		const sessionLogger = new PiSessionLogger({
			appendEntry: (customType, data) => {
				session.sessionManager.appendCustomEntry(customType, data);
			},
		});
		const logger = opts.logger
			? new CompositeLogger([opts.logger, sessionLogger])
			: sessionLogger;

		const result = await runWorkflow({
			events: eventBus,
			specifier: opts.specifier,
			kind: opts.kind ?? "inline",
			args: opts.args,
			modelRegistry: services.modelRegistry,
			cwd,
			logger,
			timeoutMs: opts.timeoutMs,
		});

		return {
			result,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			cwd,
		};
	} finally {
		try {
			await session.extensionRunner.emit({
				type: "session_shutdown",
				reason: "quit",
			});
		} catch {
			/* best-effort teardown */
		}
		try {
			session.dispose();
		} catch {
			/* best-effort teardown */
		}
	}
}
