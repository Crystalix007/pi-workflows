import assert from "node:assert";
import { describe, it } from "node:test";
import {
	createProgressLogger,
	describeStep,
	formatDuration,
} from "../src/progress.ts";
import type { StepRecord } from "../src/logging.ts";

function record(overrides: Partial<StepRecord>): StepRecord {
	return {
		primitive: "exec",
		args: [],
		durationMs: 12,
		...overrides,
	};
}

describe("workflow progress formatting", () => {
	it("formats durations compactly", () => {
		assert.strictEqual(formatDuration(9), "9ms");
		assert.strictEqual(formatDuration(1262), "1.3s");
		assert.strictEqual(formatDuration(169_794), "2m50s");
	});

	it("describes primitives with task and result previews", () => {
		assert.strictEqual(
			describeStep(record({ primitive: "exec", args: ["ls -la"], result: "a\nb" })),
			"$ ls -la",
		);
		assert.strictEqual(
			describeStep(
				record({
					primitive: "prompt",
					args: ["Is it ready?"],
					result: "yes",
				}),
			),
			'"Is it ready?" -> "yes"',
		);
		assert.strictEqual(
			describeStep(
				record({
					primitive: "subagent",
					args: [{ agent: "reviewer", task: "Review the diff" }],
					result: { text: "Looks good" },
				}),
			),
			'[reviewer] "Review the diff" -> "Looks good"',
		);
	});

	it("prints one-line step summaries", () => {
		const lines: string[] = [];
		const logger = createProgressLogger({
			trace: false,
			write: (text) => lines.push(text),
		});
		logger.runStart("triage");
		logger.step(
			record({
				primitive: "subagent",
				args: [{ agent: "worker", task: "Annotate bursts" }],
				result: { text: "Done" },
				durationMs: 169_794,
			}),
		);
		logger.runEnd();
		assert.deepStrictEqual(lines, [
			"[wf] start triage\n",
			'[wf] step 1 subagent ok (2m50s) [worker] "Annotate bursts" -> "Done"\n',
			"[wf] end ok\n",
		]);
		assert.strictEqual(logger.activity, undefined);
	});

	it("streams tool and text activity when trace is enabled", () => {
		const lines: string[] = [];
		const logger = createProgressLogger({
			trace: true,
			write: (text) => lines.push(text),
		});
		logger.activity?.({
			primitive: "subagent",
			label: "worker",
			kind: "status",
			text: "started: annotate",
		});
		logger.activity?.({
			primitive: "subagent",
			label: "worker",
			kind: "tool",
			text: "read",
		});
		logger.activity?.({
			primitive: "prompt",
			kind: "text",
			text: "Inspecting files\nmore detail",
		});
		assert.deepStrictEqual(lines, [
			"[wf]   subagent[worker] -> started: annotate\n",
			"[wf]   subagent[worker] -> tool read\n",
			'[wf]   prompt -> "Inspecting files more detail"\n',
		]);
	});
});
