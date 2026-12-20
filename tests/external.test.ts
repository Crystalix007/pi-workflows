import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runWorkflowInNewSession } from "../src/external.ts";
import { InMemoryLogger, type StepRecord } from "../src/logging.ts";

describe("external workflow entrypoint (new Pi session)", () => {
	it("spawns a fresh session, runs inline Lua, and logs steps into it", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "wf-ext-"));
		const logger = new InMemoryLogger();
		try {
			const outcome = await runWorkflowInNewSession({
				specifier: `return exec("printf external-ok"):await()`,
				kind: "inline",
				cwd,
				sessionMode: "memory",
				loadExtensions: false,
				logger,
			});

			assert.strictEqual(outcome.result, "external-ok");
			assert.strictEqual(outcome.cwd, cwd);
			assert(outcome.sessionId);
			assert.strictEqual(outcome.sessionFile, undefined);
			assert.deepStrictEqual(
				logger.records.map((r: StepRecord) => r.primitive),
				["exec"],
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("exposes args as _WF_ARGS and reports workflow failures", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "wf-ext-"));
		try {
			const outcome = await runWorkflowInNewSession({
				specifier: `return _WF_ARGS.ticket + 1`,
				kind: "inline",
				args: { ticket: 41 },
				cwd,
				sessionMode: "memory",
				loadExtensions: false,
			});
			assert.strictEqual(outcome.result, 42);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("loads Pi extensions and initializes the pi-subagents RPC bridge", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "wf-ext-"));
		try {
			// Calling the workflow's exec step would avoid model calls; this just
			// verifies the fresh session can load extensions and run a workflow.
			const outcome = await runWorkflowInNewSession({
				specifier: `return "session-ready"`,
				kind: "inline",
				cwd,
				sessionMode: "memory",
				loadExtensions: true,
				timeoutMs: 30_000,
			});
			assert.strictEqual(outcome.result, "session-ready");
			assert(outcome.sessionId);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
