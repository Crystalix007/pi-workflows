import type {
	ExtensionAPI,
	ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { todoAvailable } from "./adapter/todo.ts";
import { runWorkflow, type WorkflowSourceKind } from "./runner.ts";

let _modelRegistry: ModelRegistry | undefined;

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		_modelRegistry = ctx.modelRegistry;
		ctx.ui.notify("pi-workflows loaded", "info");
	});

	// ---- conditional todo enrichment ----
	if (todoAvailable()) {
		pi.on("before_agent_start", (event) => {
			const section =
				"\n\n## Todo integration (pi-todo detected)\n" +
				'The `todo()` primitive is available in workflows. Use `todo("add", ...)` ' +
				"to create hierarchical task lists (with `ref`/`underRef` subtree syntax), " +
				'`todo("next", ...)` to pull the highest-priority pending task, and ' +
				'`todo("update", {list=…, id=…, status="done"})` to mark tasks done. ' +
				"The delegation loop: next → worker → done → repeat. " +
				"See TODO-INTEGRATION.md for real patterns.";
			return { systemPrompt: event.systemPrompt + section };
		});
	}

	// ---- /wf command (human-facing) ----
	pi.registerCommand("wf", {
		description: "Run a pi-workflows Lua workflow (name, path, or inline code)",
		handler: async (args, ctx) => {
			// If args starts with "-e ", treat the rest as inline Lua.
			// Otherwise treat as a workflow name or path.
			const trimmed = (args ?? "").trim();
			let kind: "name" | "inline" = "name";
			let specifier = trimmed;
			if (trimmed.startsWith("-e ")) {
				kind = "inline";
				specifier = trimmed.slice(3).trim();
			}
			try {
				const result = await runWorkflow({
					events: pi.events,
					specifier,
					kind,
					modelRegistry: ctx.modelRegistry,
					cwd: ctx.cwd,
				});
				ctx.ui.notify(`Workflow done.`, "info");
				if (result !== undefined) {
					// Print the result so the user can see it.
					const text =
						typeof result === "string" ? result : JSON.stringify(result);
					pi.sendMessage({
						customType: "pi-workflows",
						content: text.slice(0, 2000),
						display: true,
						details: { result },
					});
				}
			} catch (e: any) {
				ctx.ui.notify(`Workflow failed: ${e.message}`, "error");
				pi.sendMessage({
					customType: "pi-workflows",
					content: `Workflow failed: ${e.message}`,
					display: true,
					details: { error: e.message },
				});
			}
		},
	});

	// ---- run_workflow tool (LLM-facing) ----
	pi.registerTool({
		name: "run_workflow",
		label: "Run Workflow",
		description:
			"Run a pi-workflows Lua workflow by name, path, or inline script. " +
			"Workflows are procedural Lua scripts with primitives: prompt(), subagent(), fanout(), exec(), set_options(), reset_options(). " +
			"Use schema{…} for structured output.",
		promptSnippet:
			"Execute a multi-step procedural Lua workflow with prompt/subagent/fanout/exec primitives and guaranteed step ordering.",
		promptGuidelines: [
			"Use run_workflow for long, procedural plans that need guaranteed step execution. Prefer composing smaller workflows. Inline mode is good for one-off scripts.",
		],
		parameters: Type.Object({
			name: Type.Optional(
				Type.String({
					description:
						"Name of a saved workflow (.pi/workflows/<name>.lua or ~/.pi/agent/workflows/<name>.lua)",
				}),
			),
			path: Type.Optional(
				Type.String({ description: "Path to a .lua workflow file" }),
			),
			inline: Type.Optional(
				Type.String({ description: "Inline Lua workflow code" }),
			),
			args: Type.Optional(
				Type.Unsafe({
					description:
						"Optional arguments (JSON-serializable value). Available inside the workflow as the global _WF_ARGS.",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			const source = selectWorkflowSource(params);
			try {
				const result = await runWorkflow({
					events: pi.events,
					specifier: source.value,
					kind: source.kind,
					args: params.args,
					modelRegistry: _modelRegistry,
					cwd: process.cwd(),
				});
				const text =
					typeof result === "string" ? result : JSON.stringify(result);
				return {
					content: [{ type: "text", text }],
					details: { result },
				} as any;
			} catch (e: any) {
				const msg = e instanceof Error ? e.message : String(e);
				return {
					content: [{ type: "text", text: `Workflow failed: ${msg}` }],
					details: { error: msg },
					isError: true,
				} as any;
			}
		},
	});
}

function selectWorkflowSource(params: {
	name?: unknown;
	path?: unknown;
	inline?: unknown;
}): { kind: WorkflowSourceKind; value: string } {
	if (params.name != null) {
		return { kind: "name", value: String(params.name) };
	}
	if (params.path != null) {
		return { kind: "path", value: String(params.path) };
	}
	return { kind: "inline", value: String(params.inline ?? "") };
}
