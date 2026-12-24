import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	FanoutError,
	RpcSubagentDriver,
	type EventBus,
} from "../src/adapter/rpc-driver.ts";

interface SpawnRequest {
	method: string;
	params: Record<string, unknown>;
}

/**
 * RPC stand-in: answers each `spawn` with the async dir registered for its
 * task text, and each `status` with a state derived from the finished set.
 */
class FakeEventBus implements EventBus {
	private readonly listeners = new Map<string, (data: unknown) => void>();
	requests: SpawnRequest[] = [];
	dirsByTask = new Map<string, string>();
	finished = new Set<string>();
	spawns: Array<Record<string, unknown>> = [];
	private runs = new Map<string, string>();
	private nextRun = 0;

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
		this.requests.push({ method: request.method, params: request.params });
		const reply = this.listeners.get(
			`subagents:rpc:v1:reply:${request.requestId}`,
		);
		if (!reply) throw new Error("missing RPC reply listener");
		if (request.method === "spawn") {
			const params = request.params;
			const task = String(params.task ?? "");
			this.spawns.push(params);
			const runId = `run-${++this.nextRun}`;
			this.runs.set(runId, task);
			reply({
				success: true,
				data: {
					details: {
						id: runId,
						runId,
						...(this.dirsByTask.has(task)
							? { asyncDir: this.dirsByTask.get(task) }
							: {}),
					},
				},
			});
		} else if (request.method === "status") {
			const runId = String(request.params.id ?? request.params.runId ?? "");
			const task = this.runs.get(runId) ?? "";
			const state = this.finished.has(task) ? "complete" : "running";
			reply({ success: true, data: { text: `State: ${state}` } });
		}
	}
}

function withDirs<T>(
	entries: Record<string, Record<string, unknown>>,
	body: (dirs: Map<string, string>) => Promise<T>,
): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "wf-fanout-"));
	const dirs = new Map<string, string>();
	for (const [task, status] of Object.entries(entries)) {
		const dir = join(root, task);
		dirs.set(task, dir);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "status.json"), JSON.stringify(status));
	}
	return body(dirs).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe("RpcSubagentDriver fanout", () => {
	it("launches one single child per task and preserves input order for repeated roles", async () => {
		await withDirs(
			{
				first: {
					runId: "run-1",
					state: "complete",
					output: "full first",
					structuredOutput: { position: 1 },
				},
				second: {
					runId: "run-2",
					state: "complete",
					output: "full second",
					structuredOutput: { position: 2 },
				},
			},
			async (dirs) => {
				const bus = new FakeEventBus();
				bus.dirsByTask = dirs;
				bus.finished = new Set(["first", "second"]);
				const driver = new RpcSubagentDriver(bus, 1, 1_000);
				driver.sleep = async () => {};

				const result = await driver.fanout({
					context: "fresh",
					concurrency: 2,
					tasks: [
						{ agent: "reviewer", task: "first", model: "provider/one" },
						{ agent: "reviewer", task: "second", model: "provider/two" },
					],
				});

				assert.deepStrictEqual(bus.spawns, [
					{
						agent: "reviewer",
						task: "first",
						context: "fresh",
						async: true,
						model: "provider/one",
					},
					{
						agent: "reviewer",
						task: "second",
						context: "fresh",
						async: true,
						model: "provider/two",
					},
				]);
				assert.deepStrictEqual(
					result.results.map((child) => child.text),
					["full first", "full second"],
				);
				assert.deepStrictEqual(
					result.results.map((child) => child.details),
					[{ position: 1 }, { position: 2 }],
				);
				assert.deepStrictEqual(
					result.results.map((child) => child.index),
					[0, 1],
				);
			},
		);
	});

	it("keeps at most `concurrency` children in flight", async () => {
		const bus = new FakeEventBus();
		const driver = new RpcSubagentDriver(bus, 2, 10_000);
		const tasks = ["a", "b", "c"].map((task) => ({
			agent: "reviewer",
			task,
		}));
		const pending = driver.fanout({ concurrency: 2, tasks });
		const waitFor = async (check: () => boolean): Promise<void> => {
			for (let i = 0; i < 500 && !check(); i++) {
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		};
		await waitFor(() => bus.spawns.length >= 2);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.strictEqual(bus.spawns.length, 2, "third child waits for a slot");
		bus.finished.add("a");
		await waitFor(() => bus.spawns.length >= 3);
		assert.strictEqual(bus.spawns.length, 3);
		bus.finished.add("b").add("c");
		const result = await pending;
		assert.deepStrictEqual(
			result.results.map((child) => child.task),
			["a", "b", "c"],
		);
	});

	it("halts paused fan-outs using the durable lifecycle state", async () => {
		const asyncDir = mkdtempSync(join(tmpdir(), "wf-fanout-"));
		try {
			writeFileSync(
				join(asyncDir, "status.json"),
				JSON.stringify({ state: "paused" }),
			);
			const bus = new FakeEventBus();
			bus.dirsByTask.set("review", asyncDir);
			const driver = new RpcSubagentDriver(bus, 1, 1_000);
			driver.sleep = async () => {};

			await assert.rejects(
				driver.fanout({ tasks: [{ agent: "reviewer", task: "review" }] }),
				(error: unknown) => {
					assert(error instanceof FanoutError);
					assert.strictEqual(error.result.results[0].status, "paused");
					return true;
				},
			);
		} finally {
			rmSync(asyncDir, { recursive: true, force: true });
		}
	});

	it("halts after collecting partial failures", async () => {
		const root = mkdtempSync(join(tmpdir(), "wf-fanout-"));
		const okDir = join(root, "ok");
		const badDir = join(root, "bad");
		try {
			mkdirSync(okDir, { recursive: true });
			mkdirSync(badDir, { recursive: true });
			writeFileSync(
				join(okDir, "status.json"),
				JSON.stringify({ state: "complete", output: "ok" }),
			);
			writeFileSync(
				join(badDir, "status.json"),
				JSON.stringify({ state: "failed", summary: "bad", success: false }),
			);
			const bus = new FakeEventBus();
			bus.dirsByTask.set("one", okDir);
			bus.dirsByTask.set("two", badDir);
			const driver = new RpcSubagentDriver(bus, 1, 1_000);
			driver.sleep = async () => {};

			await assert.rejects(
				driver.fanout({
					tasks: [
						{ agent: "reviewer", task: "one" },
						{ agent: "reviewer", task: "two" },
					],
				}),
				(error: unknown) => {
					assert(error instanceof FanoutError);
					assert.strictEqual(error.result.results[0].ok, true);
					assert.strictEqual(error.result.results[1].ok, false);
					return true;
				},
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("treats a refused spawn as that child's failure, not the batch's", async () => {
		const bus = new FakeEventBus();
		bus.finished = new Set(["good"]);
		const driver = new RpcSubagentDriver(bus, 1, 1_000);
		driver.sleep = async () => {};
		const rpc = driver.rpc.bind(driver);
		driver.rpc = async (method: string, params: unknown) => {
			if (
				method === "spawn" &&
				(params as Record<string, unknown>).task === "bad"
			) {
				throw new Error("invalid_params: refused");
			}
			return rpc(method, params);
		};

		await assert.rejects(
			driver.fanout({
				tasks: [
					{ agent: "reviewer", task: "good" },
					{ agent: "reviewer", task: "bad" },
				],
			}),
			(error: unknown) => {
				assert(error instanceof FanoutError);
				assert.strictEqual(error.result.results[0].ok, true);
				assert.strictEqual(error.result.results[1].ok, false);
				assert.match(error.result.results[1].text, /spawn failed: .*refused/);
				return true;
			},
		);
	});
});
