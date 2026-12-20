#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
	runWorkflowInNewSession,
	type ExternalSessionMode,
} from "./external.ts";
import type { WorkflowLogger } from "./logging.ts";
import type { WorkflowSourceKind } from "./runner.ts";

interface CliOptions {
	name?: string;
	path?: string;
	inline?: string;
	args?: JsonValue;
	cwd?: string;
	agentDir?: string;
	sessionMode: ExternalSessionMode;
	loadExtensions: boolean;
	timeoutMs?: number;
	json: boolean;
	quiet: boolean;
}

type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

function usage(): string {
	return `pi-workflows — run a Lua workflow in a freshly spawned Pi session

Usage:
  pi-workflows run <name> [options]       Run a saved workflow by name
  pi-workflows run --path <file> [...]    Run a workflow file
  pi-workflows run --inline <code> [...]  Run inline Lua

Options:
  --args <json|@file|->   JSON arguments exposed in Lua as _WF_ARGS
  --cwd <dir>             Working directory for the new Pi session
  --agent-dir <dir>       Pi agent config directory (default: ~/.pi/agent)
  --memory                Use an ephemeral in-memory session (default: persist)
  --no-extensions         Do not load Pi extensions (disables subagent()/fanout())
  --timeout <ms>          Whole-workflow wall-clock cap override
  --json                  Print machine-readable JSON
  --quiet                 Suppress progress events on stderr
  --help, -h              Show this help
`;
}

function parseArgValue(
	argv: string[],
	index: number,
	inlineValue: string | undefined,
	flag: string,
): { value: string; next: number } {
	if (inlineValue !== undefined) return { value: inlineValue, next: index };
	const value = argv[index + 1];
	if (value === undefined) throw new Error(`${flag} requires a value`);
	return { value, next: index + 1 };
}

function parseArgs(argv: string[]): {
	command: string;
	positionals: string[];
	opts: CliOptions;
} {
	const opts: CliOptions = {
		sessionMode: "persist",
		loadExtensions: true,
		json: false,
		quiet: false,
	};
	const positionals: string[] = [];
	let command = "";
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			command = "help";
			continue;
		}
		const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = eq >= 0 ? arg.slice(0, eq) : arg;
		const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
		switch (flag) {
			case "--args": {
				const parsed = parseArgValue(argv, i, inlineValue, flag);
				i = parsed.next;
				opts.args = parseJsonArg(parsed.value);
				break;
			}
			case "--cwd": {
				const parsed = parseArgValue(argv, i, inlineValue, flag);
				i = parsed.next;
				opts.cwd = parsed.value;
				break;
			}
			case "--agent-dir": {
				const parsed = parseArgValue(argv, i, inlineValue, flag);
				i = parsed.next;
				opts.agentDir = parsed.value;
				break;
			}
			case "--timeout": {
				const parsed = parseArgValue(argv, i, inlineValue, flag);
				i = parsed.next;
				const ms = Number(parsed.value);
				if (!Number.isFinite(ms) || ms < 0) {
					throw new Error(`invalid --timeout: ${parsed.value}`);
				}
				opts.timeoutMs = ms;
				break;
			}
			case "--name":
			case "--path":
			case "--inline": {
				const parsed = parseArgValue(argv, i, inlineValue, flag);
				i = parsed.next;
				if (
					opts.name !== undefined ||
					opts.path !== undefined ||
					opts.inline !== undefined
				) {
					throw new Error("only one of --name, --path, --inline is allowed");
				}
				if (flag === "--name") opts.name = parsed.value;
				else if (flag === "--path") opts.path = parsed.value;
				else opts.inline = parsed.value;
				break;
			}
			case "--memory":
				opts.sessionMode = "memory";
				break;
			case "--no-extensions":
				opts.loadExtensions = false;
				break;
			case "--json":
				opts.json = true;
				break;
			case "--quiet":
				opts.quiet = true;
				break;
			default:
				if (arg.startsWith("--")) throw new Error(`unknown option: ${arg}`);
				if (!command) command = arg;
				else positionals.push(arg);
		}
	}
	return { command, positionals, opts };
}

function parseJsonArg(raw: string): JsonValue {
	let text = raw;
	if (raw === "-") text = readFileSync(0, "utf8");
	else if (raw.startsWith("@")) text = readFileSync(raw.slice(1), "utf8");
	try {
		return JSON.parse(text) as JsonValue;
	} catch (e: any) {
		throw new Error(`invalid --args JSON: ${e.message}`);
	}
}

function buildSource(
	opts: CliOptions,
	positionals: string[],
): { kind: WorkflowSourceKind; specifier: string } {
	const selectors =
		(opts.name !== undefined ? 1 : 0) +
		(opts.path !== undefined ? 1 : 0) +
		(opts.inline !== undefined ? 1 : 0);
	if (selectors > 1) {
		throw new Error("only one of --name, --path, --inline is allowed");
	}
	if (selectors === 0) {
		if (positionals.length > 1) {
			throw new Error("unexpected extra arguments after workflow name");
		}
		const name = positionals[0];
		if (!name) throw new Error("run requires a workflow name or --path/--inline");
		return { kind: "name", specifier: name };
	}
	if (positionals.length > 0) {
		throw new Error(
			"unexpected positional arguments with --name/--path/--inline",
		);
	}
	if (opts.name !== undefined) {
		return { kind: "name", specifier: opts.name };
	}
	if (opts.path !== undefined) {
		return { kind: "path", specifier: opts.path };
	}
	return { kind: "inline", specifier: opts.inline ?? "" };
}

function createProgressLogger(): WorkflowLogger {
	return {
		runStart(ref) {
			process.stderr.write(`[wf] start ${ref}\n`);
		},
		step(record) {
			const status = record.error ? "failed" : "ok";
			process.stderr.write(
				`[wf] step ${record.primitive} ${status} (${record.durationMs}ms)\n`,
			);
		},
		runEnd(error) {
			process.stderr.write(
				`[wf] end${error ? ` failed: ${error}` : " ok"}\n`,
			);
		},
	};
}

async function main(): Promise<void> {
	let parsed: ReturnType<typeof parseArgs>;
	try {
		parsed = parseArgs(process.argv.slice(2));
	} catch (e: any) {
		process.stderr.write(`${e.message}\n\n${usage()}`);
		process.exitCode = 2;
		return;
	}
	const { command, positionals, opts } = parsed;
	if (!command || command === "help") {
		process.stdout.write(usage());
		return;
	}
	if (command !== "run") {
		process.stderr.write(`unknown command: ${command}\n\n${usage()}`);
		process.exitCode = 2;
		return;
	}

	try {
		const source = buildSource(opts, positionals);
		const outcome = await runWorkflowInNewSession({
			specifier: source.specifier,
			kind: source.kind,
			args: opts.args,
			cwd: opts.cwd,
			agentDir: opts.agentDir,
			sessionMode: opts.sessionMode,
			loadExtensions: opts.loadExtensions,
			timeoutMs: opts.timeoutMs,
			...(opts.quiet ? {} : { logger: createProgressLogger() }),
		});
		if (opts.json) {
			process.stdout.write(
				`${JSON.stringify({
					ok: true,
					result: outcome.result,
					sessionId: outcome.sessionId,
					sessionFile: outcome.sessionFile,
					cwd: outcome.cwd,
				})}\n`,
			);
		} else {
			if (!opts.quiet && outcome.sessionFile) {
				process.stderr.write(`[wf] session ${outcome.sessionFile}\n`);
			}
			if (outcome.result !== undefined) {
				process.stdout.write(
					typeof outcome.result === "string"
						? `${outcome.result}\n`
						: `${JSON.stringify(outcome.result, null, 2)}\n`,
				);
			}
		}
	} catch (e: any) {
		if (opts.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: e.message })}\n`);
		} else {
			process.stderr.write(`error: ${e.message}\n`);
		}
		process.exitCode = 1;
	}
}

await main();
