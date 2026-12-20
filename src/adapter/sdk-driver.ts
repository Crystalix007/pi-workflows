// Real PromptDriver using the pi SDK's createAgentSession.
// Manages a persistent session for `continue` context and creates
// disposable sessions for `fresh`/`fork`. Each run() injects a
// structured_output tool matching the requested schema.
//
// NOTE: this driver is designed to run inside a pi extension context,
// where createAgentSession resolves auth/model from ~/.pi/agent defaults
// and the "typebox" module is provided by pi's jiti loader.

import {
	createAgentSession,
	defineTool,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
	PromptDriver,
	PromptOpts,
	PromptResult,
	JsonSchema,
} from "./driver.ts";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	clipLine,
	emitActivity,
	type WorkflowLogger,
} from "../logging.ts";

type Schema = ReturnType<typeof Type.Any>;

// ---- JsonSchema -> typebox converter ----
function jsonSchemaToTypebox(s: JsonSchema): any {
	if (!s.properties) return Type.Any();
	const props: Record<string, Schema> = {};
	for (const [k, v] of Object.entries(s.properties)) {
		props[k] = fieldToTB(v);
	}
	return Type.Object(props);
}

function fieldToTB(f: JsonSchema): any {
	let inner: any;
	if (f.type === "string") inner = Type.String();
	else if (f.type === "boolean") inner = Type.Boolean();
	else if (f.type === "number" || f.type === "integer") inner = Type.Number();
	else if (f.type === "array" && f.items)
		inner = Type.Array(fieldToTB(f.items));
	else if (f.type === "object" && f.properties) {
		const p: Record<string, Schema> = {};
		for (const [k, v] of Object.entries(f.properties)) p[k] = fieldToTB(v);
		inner = Type.Object(p);
	} else inner = Type.Any();
	if (f.description) (inner as any).description = f.description;
	return inner;
}

function toolLabel(name: string): string {
	return name === "__wf_structured_output" ? "structured_output" : name;
}

/** Extract only visible assistant text blocks (never thinking). */
function assistantText(message: any): string {
	const content = message?.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part: any) =>
				part &&
				part.type === "text" &&
				typeof part.text === "string" &&
				part.text.trim(),
		)
		.map((part: any) => part.text.trim())
		.join(" ")
		.trim();
}

// ---- driver ----
export class SdkPromptDriver implements PromptDriver {
	private persistSession: any = null; // AgentSession for `continue` context
	private modelRegistry?: ModelRegistry;
	private logger?: WorkflowLogger;

	constructor(modelRegistry?: ModelRegistry, logger?: WorkflowLogger) {
		this.modelRegistry = modelRegistry;
		this.logger = logger;
	}

	async run(opts: PromptOpts): Promise<PromptResult> {
		let session: any;
		const ownsSession = opts.context !== "continue" || !this.persistSession;

		if (opts.context === "continue" && this.persistSession) {
			session = this.persistSession;
		} else {
			const sm = SessionManager.inMemory();
			const sessionOpts: Record<string, unknown> = {
				sessionManager: sm,
			};
			// Resolve per-step model override
			if (opts.model && this.modelRegistry) {
				const slashIdx = opts.model.indexOf("/");
				const provider = slashIdx > 0 ? opts.model.slice(0, slashIdx) : "";
				const modelId =
					slashIdx > 0 ? opts.model.slice(slashIdx + 1) : opts.model;
				const resolved = provider
					? this.modelRegistry.find(provider, modelId)
					: undefined;
				if (resolved) {
					sessionOpts.model = resolved;
				}
			}
			const { session: s } = await createAgentSession(sessionOpts as any);
			session = s;
			if (opts.context === "continue") this.persistSession = session;
		}

		let captured: unknown = null;
		let finalText = "";
		const toolName = "__wf_structured_output";

		if (opts.schema) {
			const tbSchema = jsonSchemaToTypebox(opts.schema);
			// defineTool returns a type incompatible with AgentTool[] at the TS
			// level; the runtime types are compatible inside pi's jiti loader.
			const tool = defineTool({
				name: toolName,
				label: "Structured Output",
				description: "Call this tool with your final answer. You MUST call it.",
				parameters: tbSchema,
				async execute(_toolCallId: string, params: any) {
					captured = params;
					return {
						content: [{ type: "text", text: "Result recorded." }],
						details: {},
						terminate: true,
					};
				},
			} as any);
			session.agent.state.tools = [...session.agent.state.tools, tool];
		}

		const unsub = session.subscribe((event: any) => {
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent?.type === "text_delta"
			) {
				finalText += event.assistantMessageEvent.delta;
				return;
			}
			if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
				emitActivity(this.logger, {
					primitive: "prompt",
					kind: "tool",
					text: toolLabel(event.toolName),
				});
				return;
			}
			if (
				event.type === "tool_execution_end" &&
				event.isError &&
				typeof event.toolName === "string"
			) {
				emitActivity(this.logger, {
					primitive: "prompt",
					kind: "tool",
					text: `${toolLabel(event.toolName)} failed`,
					isError: true,
				});
				return;
			}
			if (event.type === "message_end" && event.message?.role === "assistant") {
				const text = assistantText(event.message);
				if (text) {
					emitActivity(this.logger, {
						primitive: "prompt",
						kind: "text",
						text: clipLine(text, 200),
					});
				}
			}
		});

		try {
			await session.prompt(opts.text);
		} finally {
			unsub();
			if (opts.schema) {
				session.agent.state.tools = session.agent.state.tools.filter(
					(t: any) => t.name !== toolName,
				);
			}
			if (ownsSession) {
				// Dispose non-continue sessions (best-effort)
				try {
					session.dispose();
				} catch {
					/* best-effort */
				}
			}
		}

		return {
			result: opts.schema ? captured : finalText || null,
			text: finalText,
		};
	}
}
