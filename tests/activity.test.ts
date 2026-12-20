import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RpcSubagentDriver, type EventBus } from "../src/adapter/rpc-driver.ts";
import { InMemoryLogger } from "../src/logging.ts";

class SequenceEventBus implements EventBus {
	private readonly listeners = new Map<string, (data: unknown) => void>();
	private statusCalls = 0;
	asyncDir = "";

	on(event: string, handler: (data: unknown) => void): () => void {
		this.listeners.set(event, handler);
		return () => this.listeners.delete(event);
	}

	emit(event: string, data: unknown): void {
		if (event !== "subagents:rpc:v1:request") return;
		const request = data as {
			requestId: string;
			method: string;
			params: Record<string, unknown>;
		};
		const reply = this.listeners.get(
			`subagents:rpc:v1:reply:${request.requestId}`,
		);
		if (!reply) throw new Error("missing RPC reply listener");
		if (request.method === "spawn") {
			reply({
				success: true,
				data: { details: { id: "run-1", asyncDir: this.asyncDir } },
			});
		} else if (request.method === "status") {
			this.statusCalls++;
			reply({
				success: true,
				data: {
					text: this.statusCalls < 2 ? "State: running" : "State: complete",
				},
			});
		}
	}
}

describe("subagent activity tracing", () => {
	it("streams transcript tool calls and assistant text once", async () => {
		const asyncDir = mkdtempSync(join(tmpdir(), "wf-activity-"));
		try {
			const transcriptPath = join(asyncDir, "transcript.jsonl");
			writeFileSync(
				transcriptPath,
				[
					{
						recordType: "tool_start",
						toolName: "read",
					},
					{
						recordType: "message",
						role: "assistant",
						text: "Inspecting files\nnow",
					},
				]
					.map((record) => JSON.stringify(record))
					.join("\n") + "\n",
			);
			writeFileSync(
				join(asyncDir, "status.json"),
				JSON.stringify({
					runId: "run-1",
					state: "running",
					steps: [{ agent: "worker", transcriptPath }],
				}),
			);
			const bus = new SequenceEventBus();
			bus.asyncDir = asyncDir;
			const logger = new InMemoryLogger();
			const driver = new RpcSubagentDriver(bus, 1, 1_000, logger);
			driver.sleep = async () => {};

			await driver.run({
				agent: "worker",
				task: "Inspect the files",
				context: "fresh",
			});

			const tools = logger.activities.filter((a) => a.kind === "tool");
			assert.deepStrictEqual(
				tools.map((a) => a.text),
				["read"],
			);
			const texts = logger.activities.filter((a) => a.kind === "text");
			assert.deepStrictEqual(
				texts.map((a) => a.text),
				["Inspecting files now"],
			);
			assert.strictEqual(
				logger.activities.some(
					(a) => a.kind === "status" && a.label === "worker",
				),
				true,
			);
		} finally {
			rmSync(asyncDir, { recursive: true, force: true });
		}
	});
});
