/**
 * Human-readable CLI progress output for workflow runs.
 *
 * Default lines summarize each primitive step with its task/command and a
 * short result preview. Setting PI_WORKFLOWS_TRACE=1 additionally streams
 * live agent activity (tool names and one-line assistant text).
 */
import { clipLine, type ActivityEvent, type StepRecord, type WorkflowLogger } from "./logging.ts";

export interface ProgressLoggerOptions {
	/** Include live tool/text activity events. */
	trace?: boolean;
	/** Output sink (defaults to stderr). */
	write?: (text: string) => void;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return `${ms}ms`;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.round((ms % 60_000) / 1000);
	return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function resultPreview(result: unknown, max: number): string {
	if (result === undefined || result === null) return "";
	if (typeof result === "string") return clipLine(result, max);
	const record = asRecord(result);
	if (Array.isArray(record.results)) {
		const statuses = record.results
			.map((entry) => {
				const child = asRecord(entry);
				const agent = typeof child.agent === "string" ? child.agent : "?";
				const status =
					typeof child.status === "string"
						? child.status
						: child.ok === true
							? "ok"
							: "failed";
				return `${agent}:${status}`;
			})
			.filter(Boolean)
			.join(", ");
		if (statuses) return clipLine(statuses, max);
	}
	if (typeof record.text === "string") return clipLine(record.text, max);
	return clipLine(result, max);
}

export function describeStep(record: StepRecord): string {
	const args = Array.isArray(record.args) ? record.args : [record.args];
	const first = args[0];
	const preview = record.error ? "" : resultPreview(record.result, 100);
	switch (record.primitive) {
		case "exec":
			return `$ ${clipLine(first, 160)}`;
		case "prompt":
			return `"${clipLine(first, 100)}"${preview ? ` -> "${preview}"` : ""}`;
		case "subagent": {
			const options = asRecord(first);
			const agent = typeof options.agent === "string" ? options.agent : "?";
			const task = clipLine(options.task, 100);
			return `[${agent}] "${task}"${preview ? ` -> "${preview}"` : ""}`;
		}
		case "fanout": {
			const options = asRecord(first);
			const tasks = Array.isArray(options.tasks) ? options.tasks : [];
			const agents = tasks
				.map((entry) => {
					const task = asRecord(entry);
					return typeof task.agent === "string" ? task.agent : "?";
				})
				.join(", ");
			return `(${tasks.length}: ${clipLine(agents, 80)})${preview ? ` -> ${preview}` : ""}`;
		}
		default:
			return clipLine(first, 120);
	}
}

export function createProgressLogger(
	options: ProgressLoggerOptions = {},
): WorkflowLogger {
	const trace = options.trace ?? false;
	const write = options.write ?? ((text: string) => process.stderr.write(text));
	const line = (text: string) => write(`${text}\n`);
	let stepCount = 0;

	const logActivity = (event: ActivityEvent): void => {
		const source = event.label
			? `${event.primitive}[${event.label}]`
			: event.primitive;
		const text = clipLine(event.text, 180);
		if (event.kind === "tool") {
			line(
				`[wf]   ${source} -> tool ${text}${event.isError ? " (error)" : ""}`,
			);
		} else if (event.kind === "text") {
			line(`[wf]   ${source} -> "${text}"`);
		} else {
			line(`[wf]   ${source} -> ${text}`);
		}
	};

	return {
		runStart(ref: string): void {
			stepCount = 0;
			line(`[wf] start ${ref}`);
		},
		step(record: StepRecord): void {
			stepCount++;
			const status = record.error ? "failed" : "ok";
			const detail = describeStep(record);
			const duration = formatDuration(record.durationMs);
			const error = record.error
				? ` error: ${clipLine(record.error, 160)}`
				: "";
			line(
				`[wf] step ${stepCount} ${record.primitive} ${status} (${duration})` +
					`${detail ? ` ${detail}` : ""}${error}`,
			);
		},
		runEnd(error?: string): void {
			line(`[wf] end${error ? ` failed: ${clipLine(error, 200)}` : " ok"}`);
		},
		...(trace ? { activity: logActivity } : {}),
	};
}
