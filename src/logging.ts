/**
 * Minimal workflow-step logger.
 *
 * In the real extension this writes into the parent pi session.  For standalone
 * tests (mock gate) the no-op implementation is used.
 */
export interface StepRecord {
	primitive: string; // "prompt" | "subagent" | "exec" | "workflow"
	args: unknown; // snapshot of arguments (sanitised)
	result?: unknown; // omitted on error
	error?: string;
	durationMs: number;
	context?: string; // "continue" | "fork" | "fresh" | undefined
}

export interface WorkflowLogger {
	/** Called once when the workflow starts. */
	runStart(workflowRef: string): void;
	/** Called after each primitive step completes or fails. */
	step(record: StepRecord): void;
	/** Called once when the workflow finishes (success or halt). */
	runEnd(error?: string): void;
}

/** No-op logger for standalone / mock tests. */
export class NoopLogger implements WorkflowLogger {
	runStart(_ref: string): void {}
	step(_r: StepRecord): void {}
	runEnd(_error?: string): void {}
}

export interface SessionEntrySink {
	appendEntry(customType: string, data?: unknown): void;
}

/** Persist workflow progress into the active Pi session as custom entries. */
export class PiSessionLogger implements WorkflowLogger {
	private readonly sink: SessionEntrySink;
	private readonly customType: string;

	constructor(sink: SessionEntrySink, customType = "pi-workflows") {
		this.sink = sink;
		this.customType = customType;
	}

	private append(event: string, payload: Record<string, unknown> = {}): void {
		try {
			this.sink.appendEntry(this.customType, {
				event,
				timestamp: Date.now(),
				...payload,
			});
		} catch {
			/* session logging must never break a workflow */
		}
	}

	runStart(ref: string): void {
		this.append("run_start", { workflowRef: ref });
	}

	step(record: StepRecord): void {
		this.append("step", { ...record });
	}

	runEnd(error?: string): void {
		this.append("run_end", error === undefined ? {} : { error });
	}
}

/** Fan out logger callbacks to several loggers, isolating failures. */
export class CompositeLogger implements WorkflowLogger {
	private readonly loggers: WorkflowLogger[];

	constructor(loggers: WorkflowLogger[]) {
		this.loggers = loggers;
	}

	private each(fn: (logger: WorkflowLogger) => void): void {
		for (const logger of this.loggers) {
			try {
				fn(logger);
			} catch {
				/* a broken logger must not break a workflow */
			}
		}
	}

	runStart(ref: string): void {
		this.each((logger) => logger.runStart(ref));
	}

	step(record: StepRecord): void {
		this.each((logger) => logger.step(record));
	}

	runEnd(error?: string): void {
		this.each((logger) => logger.runEnd(error));
	}
}

/** In-memory logger that collects records (useful for tests). */
export class InMemoryLogger implements WorkflowLogger {
	records: StepRecord[] = [];
	workflowRef = "";
	finalError?: string;

	runStart(ref: string): void {
		this.workflowRef = ref;
		this.records = [];
	}
	step(r: StepRecord): void {
		this.records.push(r);
	}
	runEnd(error?: string): void {
		this.finalError = error;
	}
}
