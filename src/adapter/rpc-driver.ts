// Real SubagentDriver using pi-subagents' in-process Extension RPC.
//
// Emits a `spawn` RPC, polls `status` until the run completes (detecting
// "State: complete" or "State: failed" in the status text), then reads
// the run's result file to return the actual child output instead of
// the terminal status text. This enables downstream workflow steps to
// use prior subagent results as inputs.

import * as fs from "node:fs";
import * as path from "node:path";
import type {
	FanoutChildResult,
	FanoutOpts,
	FanoutResult,
	SubagentDriver,
	SubagentOpts,
	SubagentResult,
} from "./driver.ts";
import {
	clipLine,
	emitActivity,
	type WorkflowLogger,
} from "../logging.ts";

export interface EventBus {
	on(event: string, handler: (data: unknown) => void): (() => void) | void;
	emit(event: string, data: unknown): void;
}

const REQUEST = "subagents:rpc:v1:request";
const REPLY_PREFIX = "subagents:rpc:v1:reply:";

/** Concurrency used when a fanout does not name its own (pi-subagents' default). */
const DEFAULT_FANOUT_CONCURRENCY = 4;

type TerminalState = "complete" | "failed" | "stopped" | "paused";

function terminalState(value: unknown): TerminalState | undefined {
	return value === "complete" ||
		value === "failed" ||
		value === "stopped" ||
		value === "paused"
		? value
		: undefined;
}

/** Shape of the result JSON file written by pi-subagents for a completed async run. */
interface AsyncResultFile {
	id?: string;
	runId?: string;
	agent?: string;
	success?: boolean;
	state?: string;
	summary?: string;
	output?: string;
	exitCode?: number;
	sessionFile?: string;
	structuredOutput?: unknown;
	results?: AsyncChildResult[];
	steps?: AsyncChildResult[];
}

interface AsyncChildResult {
	agent?: string;
	output?: string;
	finalOutput?: string;
	summary?: string;
	state?: string;
	status?: string;
	success?: boolean;
	exitCode?: number | null;
	sessionFile?: string;
	transcriptPath?: string;
	currentTool?: string;
	currentToolStartedAt?: number;
	recentTools?: Array<{ tool?: string; args?: string; endMs?: number }>;
	recentOutput?: string[];
	structuredOutput?: unknown;
}

interface StatusActivityState {
	currentTool?: string;
	activeEmits: Array<{ tool: string; startedAt?: number }>;
	seenToolEnds: Set<number>;
	recentOutput: string[];
}

/** Raised after launched fan-out children complete unsuccessfully. */
export class FanoutError extends Error {
	readonly result: FanoutResult;

	constructor(message: string, result: FanoutResult) {
		super(message);
		this.result = result;
	}
}

function readAsyncResult(asyncDir: string | undefined): AsyncResultFile | null {
	if (!asyncDir) return null;
	// status.json is the documented, durable lifecycle artifact. Result files
	// are transient hand-off data and remain a compatibility fallback.
	for (const name of ["status.json", "result.json", "result.jsonl"]) {
		try {
			const p = path.join(asyncDir, name);
			if (fs.existsSync(p)) {
				return JSON.parse(fs.readFileSync(p, "utf-8")) as AsyncResultFile;
			}
		} catch {
			// file may not exist yet; keep trying
		}
	}
	return null;
}

/** Read only the child result portion of output-N.log, not its prompt prelude. */
function readStepOutput(asyncDir: string, index: number): string | null {
	try {
		const p = path.join(asyncDir, `output-${index}.log`);
		if (fs.existsSync(p)) {
			const content = fs.readFileSync(p, "utf-8").trimEnd();
			const marker = "\n---\n**Output:**\n";
			const markerIndex = content.lastIndexOf(marker);
			return markerIndex >= 0
				? content.slice(markerIndex + marker.length).trim()
				: content;
		}
	} catch {
		/* not available */
	}
	return null;
}

function activityToolName(name: string): string {
	return name === "__wf_structured_output" ? "structured_output" : name;
}

/** New suffix entries when an append-and-truncate array grows. */
function newTailLines(previous: string[], current: string[]): string[] {
	if (current.length === 0) return [];
	const max = Math.min(previous.length, current.length);
	let overlap = 0;
	for (let k = max; k >= 1; k--) {
		let matches = true;
		for (let i = 0; i < k; i++) {
			if (previous[previous.length - k + i] !== current[i]) {
				matches = false;
				break;
			}
		}
		if (matches) {
			overlap = k;
			break;
		}
	}
	return current.slice(overlap);
}

export class RpcSubagentDriver implements SubagentDriver {
	private readonly events: EventBus;
	private readonly pollIntervalMs: number;
	/** Per-spawn wait cap in ms; `Infinity` = unbounded. */
	private readonly totalTimeoutMs: number;
	private readonly logger?: WorkflowLogger;
	private readonly transcriptOffsets = new Map<string, number>();
	private readonly statusActivity = new Map<string, StatusActivityState>();

	constructor(
		events: EventBus,
		pollIntervalMs = 2000,
		totalTimeoutMs = 300_000,
		logger?: WorkflowLogger,
	) {
		this.events = events;
		this.pollIntervalMs = pollIntervalMs;
		this.totalTimeoutMs = totalTimeoutMs;
		this.logger = logger;
	}

	/** Read newly appended complete lines from a child transcript. */
	private readTranscriptLines(transcriptPath: string): string[] {
		let stats: fs.Stats;
		try {
			stats = fs.statSync(transcriptPath);
		} catch {
			return [];
		}
		let offset = this.transcriptOffsets.get(transcriptPath) ?? 0;
		if (stats.size < offset) offset = 0;
		if (stats.size === offset) return [];
		const length = stats.size - offset;
		let buffer: Buffer;
		try {
			const fd = fs.openSync(transcriptPath, "r");
			try {
				buffer = Buffer.alloc(length);
				const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
				buffer = buffer.subarray(0, bytesRead);
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			return [];
		}
		const lastNewline = buffer.lastIndexOf(0x0a);
		if (lastNewline < 0) return [];
		this.transcriptOffsets.set(transcriptPath, offset + lastNewline + 1);
		return buffer
			.subarray(0, lastNewline)
			.toString("utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0);
	}

	private emitTranscriptActivity(
		primitive: "subagent" | "fanout",
		label: string,
		transcriptPath: string,
	): void {
		for (const line of this.readTranscriptLines(transcriptPath)) {
			let record: Record<string, unknown>;
			try {
				const parsed: unknown = JSON.parse(line);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					continue;
				}
				record = parsed as Record<string, unknown>;
			} catch {
				continue;
			}
			if (
				record.recordType === "tool_start" &&
				typeof record.toolName === "string"
			) {
				emitActivity(this.logger, {
					primitive,
					label,
					kind: "tool",
					text: activityToolName(record.toolName),
				});
				continue;
			}
			if (
				record.recordType === "tool_end" &&
				record.isError === true &&
				typeof record.toolName === "string"
			) {
				emitActivity(this.logger, {
					primitive,
					label,
					kind: "tool",
					text: `${activityToolName(record.toolName)} failed`,
					isError: true,
				});
				continue;
			}
			if (
				record.recordType === "message" &&
				record.role === "assistant" &&
				typeof record.text === "string"
			) {
				const text = clipLine(record.text, 200);
				if (text) {
					emitActivity(this.logger, {
						primitive,
						label,
						kind: "text",
						text,
					});
				}
			}
		}
	}

	private emitStatusFallback(
		primitive: "subagent" | "fanout",
		label: string,
		key: string,
		step: AsyncChildResult,
	): void {
		const state =
			this.statusActivity.get(key) ??
			{
				activeEmits: [],
				seenToolEnds: new Set<number>(),
				recentOutput: [],
			};
		this.statusActivity.set(key, state);

		const currentTool =
			typeof step.currentTool === "string" && step.currentTool
				? step.currentTool
				: undefined;
		if (currentTool && currentTool !== state.currentTool) {
			emitActivity(this.logger, {
				primitive,
				label,
				kind: "tool",
				text: activityToolName(currentTool),
			});
			state.activeEmits.push({
				tool: activityToolName(currentTool),
				startedAt: step.currentToolStartedAt,
			});
		}
		state.currentTool = currentTool;

		for (const entry of step.recentTools ?? []) {
			const tool = typeof entry?.tool === "string" ? entry.tool : undefined;
			if (!tool) continue;
			const endMs = typeof entry.endMs === "number" ? entry.endMs : undefined;
			if (endMs !== undefined && state.seenToolEnds.has(endMs)) continue;
			if (endMs !== undefined) state.seenToolEnds.add(endMs);
			const activeIndex = state.activeEmits.findIndex(
				(active) =>
					active.tool === activityToolName(tool) &&
					(active.startedAt === undefined ||
						endMs === undefined ||
						endMs >= active.startedAt),
			);
			if (activeIndex >= 0) {
				state.activeEmits.splice(activeIndex, 1);
				continue;
			}
			emitActivity(this.logger, {
				primitive,
				label,
				kind: "tool",
				text: activityToolName(tool),
			});
		}

		const output = Array.isArray(step.recentOutput) ? step.recentOutput : [];
		for (const line of newTailLines(state.recentOutput, output)) {
			const text = clipLine(line, 160);
			if (text) {
				emitActivity(this.logger, { primitive, label, kind: "text", text });
			}
		}
		state.recentOutput = [...output];
	}

	private emitStatusActivity(
		primitive: "subagent" | "fanout",
		asyncDir: string | undefined,
		status: AsyncResultFile | null,
		options: {
			multi: boolean;
			fallbackAgent?: string;
			fallbackAgents?: string[];
		},
	): void {
		const steps = status?.steps ?? status?.results ?? [];
		for (let index = 0; index < steps.length; index++) {
			const step = steps[index];
			const fallback =
				options.fallbackAgents?.[index] ??
				options.fallbackAgent ??
				`child${index + 1}`;
			const agent =
				typeof step.agent === "string" && step.agent.trim()
					? step.agent.trim()
					: fallback;
			const label = options.multi ? `${agent}#${index + 1}` : agent;
			const transcriptPath =
				typeof step.transcriptPath === "string" && step.transcriptPath
					? step.transcriptPath
					: undefined;
			if (transcriptPath) {
				if (fs.existsSync(transcriptPath)) {
					this.emitTranscriptActivity(primitive, label, transcriptPath);
				}
				continue;
			}
			this.emitStatusFallback(
				primitive,
				label,
				`${asyncDir ?? "run"}:${index}`,
				step,
			);
		}
	}

	private emitStarted(
		primitive: "subagent" | "fanout",
		label: string,
		task: string,
	): void {
		emitActivity(this.logger, {
			primitive,
			label,
			kind: "status",
			text: `started: ${clipLine(task, 120)}`,
		});
	}

	rpc(method: string, params: unknown): Promise<any> {
		return new Promise((resolve, reject) => {
			const requestId = `wf-sa-${method}-${Math.random().toString(36).slice(2, 8)}`;
			const replyEvent = REPLY_PREFIX + requestId;
			let off: (() => void) | undefined;
			const timer = setTimeout(() => {
				off?.();
				reject(new Error(`subagent RPC ${method} timed out (15s)`));
			}, 15000);
			const offRet = this.events.on(replyEvent, (reply: any) => {
				clearTimeout(timer);
				off?.();
				if (reply?.success) resolve(reply.data);
				else
					reject(
						new Error(`${method} failed: ${JSON.stringify(reply?.error)}`),
					);
			});
			off = typeof offRet === "function" ? offRet : undefined;
			this.events.emit(REQUEST, {
				version: 1,
				requestId,
				method,
				params,
				source: { extension: "pi-workflows" },
			});
		});
	}

	sleep(ms: number): Promise<void> {
		return new Promise((r) => setTimeout(r, ms));
	}

	/**
	 * Read the output from a completed run's result file.
	 * For single runs, returns result.output.
	 * For chain/parallel runs, concatenates all child outputs.
	 * Falls back to the status text if no result file is found.
	 */
	private readOutput(
		asyncDir: string | undefined,
		statusText: string,
	): { text: string; details?: unknown } {
		const result = readAsyncResult(asyncDir);
		if (!result) {
			return { text: statusText };
		}

		// Multi-step run (chain/parallel): aggregate child outputs
		if (result.results && result.results.length > 0) {
			const parts: string[] = [];
			const allStructured: Record<string, unknown> = {};
			for (let i = 0; i < result.results.length; i++) {
				const child = result.results[i];
				const childOutput =
					child.output ?? readStepOutput(asyncDir!, i) ?? child.summary ?? "";
				const prefix = child.agent ? `[${child.agent}] ` : "";
				if (childOutput.trim()) {
					parts.push(`${prefix}${childOutput.trim()}`);
				}
				if (child.structuredOutput !== undefined) {
					allStructured[child.agent ?? `step_${i}`] = child.structuredOutput;
				}
				if (
					child.success === false ||
					(child.exitCode != null && child.exitCode !== 0)
				) {
					parts.push(
						`${prefix}[failed: ${child.summary ?? child.output ?? "unknown error"}]`,
					);
				}
			}
			const text = parts.length > 0 ? parts.join("\n\n") : statusText;
			return {
				text,
				details:
					Object.keys(allStructured).length > 0 ? allStructured : undefined,
			};
		}

		// Single run. The durable status artifact keeps the final child output in
		// its first step's recentOutput; transient result files expose it at root.
		const step = result.steps?.[0];
		const output =
			result.output ??
			step?.output ??
			step?.finalOutput ??
			step?.recentOutput?.join("\n") ??
			readStepOutput(asyncDir!, 0) ??
			result.summary ??
			"";
		const text = output.trim() || statusText;
		const details = result.structuredOutput ?? step?.structuredOutput;
		return details === undefined ? { text } : { text, details };
	}

	async run(opts: SubagentOpts): Promise<SubagentResult> {
		const timeoutMs = opts.timeoutMs ?? this.totalTimeoutMs;
		const spawnParams: any = {
			agent: opts.agent,
			task: opts.task,
			context: opts.context ?? "fresh",
			async: true,
		};
		// Pass outputSchema so pi-subagents stores structured output in the result
		if (opts.model) spawnParams.model = opts.model;
		if (opts.cwd) spawnParams.cwd = opts.cwd;
		if (opts.outputSchema) {
			spawnParams.outputSchema = opts.outputSchema;
		}

		const spawnData = await this.rpc("spawn", spawnParams);
		const details = spawnData?.details ?? {};
		const target: any = {};
		if (details.id) target.id = details.id;
		if (details.runId) target.runId = details.runId;
		else if (details.asyncId) target.runId = details.asyncId;
		if (details.dir) target.dir = details.dir;
		else if (details.asyncDir) target.dir = details.asyncDir;
		const asyncDir: string | undefined =
			details.asyncDir ?? details.dir ?? target.dir;
		this.emitStarted("subagent", opts.agent, opts.task);

		const start = Date.now();
		for (;;) {
			await this.sleep(this.pollIntervalMs);
			if (Date.now() - start > timeoutMs) {
				throw new Error(
					`subagent ${opts.agent} timed out after ${timeoutMs}ms`,
				);
			}
			let statusData: any;
			try {
				statusData = await this.rpc("status", target);
			} catch {
				continue; // retry on transient errors
			}
			const statusFile = readAsyncResult(asyncDir);
			this.emitStatusActivity("subagent", asyncDir, statusFile, {
				multi: false,
				fallbackAgent: opts.agent,
			});
			const text: string = statusData?.text ?? "";
			if (/\bState:\s*complete\b/.test(text)) {
				// Give the result file a moment to be written, then read actual output.
				await this.sleep(500);
				const output = this.readOutput(asyncDir, text);
				return {
					text: output.text,
					details: output.details,
				};
			}
			if (/\bState:\s*failed\b/.test(text)) {
				await this.sleep(500);
				const output = this.readOutput(asyncDir, text);
				return {
					text: output.text || text,
					details: output.details ?? statusData?.details,
				};
			}
		}
	}

	async fanout(opts: FanoutOpts): Promise<FanoutResult> {
		const timeoutMs = opts.timeoutMs ?? this.totalTimeoutMs;
		const deadline = Date.now() + timeoutMs;
		const multi = opts.tasks.length > 1;
		for (let index = 0; index < opts.tasks.length; index++) {
			const task = opts.tasks[index];
			const label = multi ? `${task.agent}#${index + 1}` : task.agent;
			this.emitStarted("fanout", label, task.task);
		}

		// pi-subagents 0.90 removed the top-level parallel `tasks` input from the
		// RPC spawn surface ("Legacy top-level chain and parallel inputs were
		// removed; use a workflow script"), so a fanout is launched as one
		// single-child run per task, kept in flight together up to `concurrency`.
		// The host's own concurrency and spawn budgets still apply to each launch.
		const requested = Math.floor(
			(opts.concurrency as number) || DEFAULT_FANOUT_CONCURRENCY,
		);
		const limit = Math.max(1, Math.min(requested, opts.tasks.length));
		const results: Array<FanoutChildResult | undefined> = new Array(
			opts.tasks.length,
		);
		let next = 0;
		const worker = async (): Promise<void> => {
			for (;;) {
				const index = next++;
				if (index >= opts.tasks.length) return;
				results[index] = await this.fanoutChild(opts, index, deadline, timeoutMs);
			}
		};
		const workers: Array<Promise<void>> = [];
		for (let i = 0; i < limit; i++) workers.push(worker());
		// allSettled, so a timed-out worker's rejection cannot leave its siblings'
		// polling promises unhandled while the first rejection unwinds the batch.
		const settled = await Promise.allSettled(workers);
		const rejection = settled.find(
			(entry): entry is PromiseRejectedResult => entry.status === "rejected",
		);
		if (rejection) throw rejection.reason;

		const children = results as FanoutChildResult[];
		const text =
			children
				.map((child) => (child.text ? `[${child.agent}] ${child.text}` : ""))
				.filter(Boolean)
				.join("\n\n") || "fanout produced no output";
		const output: FanoutResult = { text, results: children };
		if (children.some((child) => !child.ok)) {
			throw new FanoutError("one or more fanout children failed", output);
		}
		return output;
	}

	/** Launch one fanout child as its own single-child async run and wait for it. */
	private async fanoutChild(
		opts: FanoutOpts,
		index: number,
		deadline: number,
		timeoutMs: number,
	): Promise<FanoutChildResult> {
		const task = opts.tasks[index];
		const multi = opts.tasks.length > 1;
		const cwd = task.cwd ?? opts.cwd;
		const spawnParams: any = {
			agent: task.agent,
			task: task.task,
			context: opts.context ?? "fresh",
			async: true,
		};
		if (task.model) spawnParams.model = task.model;
		if (cwd) spawnParams.cwd = cwd;
		if (task.outputSchema) spawnParams.outputSchema = task.outputSchema;
		if (opts.worktree) spawnParams.worktree = true;

		let spawnData: any;
		try {
			spawnData = await this.rpc("spawn", spawnParams);
		} catch (error) {
			// A refused launch is that child's failure, not the end of the batch:
			// the other children still settle and their results are returned.
			return {
				index,
				agent: task.agent,
				task: task.task,
				text: `spawn failed: ${error instanceof Error ? error.message : String(error)}`,
				status: "failed",
				ok: false,
			};
		}
		const details = spawnData?.details ?? {};
		const target: any = {};
		if (details.id) target.id = details.id;
		if (details.runId) target.runId = details.runId;
		else if (details.asyncId) target.runId = details.asyncId;
		if (details.dir) target.dir = details.dir;
		else if (details.asyncDir) target.dir = details.asyncDir;
		const asyncDir: string | undefined =
			details.asyncDir ?? details.dir ?? target.dir;

		for (;;) {
			await this.sleep(this.pollIntervalMs);
			if (Date.now() > deadline) {
				throw new Error(`fanout timed out after ${timeoutMs}ms`);
			}
			let statusData: any;
			try {
				statusData = await this.rpc("status", target);
			} catch {
				continue;
			}
			const statusFile = readAsyncResult(asyncDir);
			this.emitStatusActivity("fanout", asyncDir, statusFile, {
				multi,
				fallbackAgent: task.agent,
			});
			const text: string = statusData?.text ?? "";
			const state =
				terminalState(statusFile?.state) ??
				terminalState(text.match(/\bState:\s*(\w+)\b/)?.[1]);
			if (!state) continue;
			await this.sleep(500);
			const output = this.readOutput(asyncDir, text);
			const result: FanoutChildResult = {
				index,
				agent: task.agent,
				task: task.task,
				text: (output.text ?? text).trim(),
				status: state,
				ok: state === "complete",
			};
			if (output.details !== undefined) result.details = output.details;
			return result;
		}
	}
}
