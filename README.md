# pi-workflows

Programmatic agentic workflows for Pi. Write multi-step plans as short Lua
scripts — the host **guarantees every step runs in order**, so nothing gets
forgotten.

## Quick start

**1. Install** — add to your Pi settings (`~/.pi/agent/settings.json`):

```json
{ "packages": ["npm:pi-subagents"] }
```

Then load the extension: `pi -e src/index.ts`  (or copy into `~/.pi/agent/extensions/`).

**2. Write a workflow** — create `.pi/workflows/my-plan.lua`:

```lua
set_options{ context = "continue" }

local verdict = prompt("Is the build ready?", schema{
  complete = bool,
  issues   = optional(list(str)),
}):await()

if not verdict.complete then
  subagent{
    agent   = "worker",
    task    = "Fix: " .. table.concat(verdict.issues, ", "),
    context = "fresh",
  }:await()
end

exec("echo done"):await()
```

**3. Run it** — tell the agent:

```
/wf my-plan
```

Or from the agent itself: call the `run_workflow` tool with a name, path, or
inline script.

## What you get

| Primitive | Does |
|---|---|
| `prompt(text, schema?)` | Ask the model. Returns structured data if you give it a `schema{…}`. |
| `subagent{role, task, …}` | Delegate to one worker, reviewer, oracle, etc. |
| `fanout{tasks={…}, concurrency?}` | Run independent subagents concurrently through pi-subagents. |
| `exec(cmd)` | Run a shell command. |
| `todo(action, params?)` | Manage hierarchical todo lists (if pi-todo is installed). |
| `schema{ key = type, … }` | Describe what you want back (`str`, `bool`, `num`, `list(…)`, `object{…}`, `enum(…)`, `optional(…)`). |

See **[TODO-INTEGRATION.md](TODO-INTEGRATION.md)** for delegation loops, subtree syntax, and real workflow patterns with `todo()`.

### Schema field order

Lua table iteration does not preserve source order, so `schema{ a = str, b = num }`
emits fields deterministically alphabetically unless you declare an order. Use
the ordered name/type shorthand, or add `__order` to a named-field schema:

```lua
-- Ordered shorthand (single place to edit):
local frameSchema = schema{
  "uid", str,
  "subject", describe(str, "what is visible"),
  "focus", num,
  "verdict", enum("keep", "reject"),
}

-- Or keep key = type syntax with an explicit order:
local check = schema{
  __order = {"quality", "issues"},
  quality = enum("high", "medium", "low"),
  issues = optional(list(str)),
}
```

Fields omitted from `__order` are appended alphabetically, and `__order` works
on nested `object{…}` schemas too. Unknown or duplicate names throw rather than
silently reordering.

Plus standard Lua: loops, `if`/`else`, variables, functions. Runaway loops are
automatically capped.

## Example

A review loop that keeps fixing until quality is "high" (from
`docs/review-loop.lua`):

```lua
repeat
  local check = prompt("Review the work. Is it complete?", schema{
    quality = describe(enum("high", "medium", "low"), "quality"),
    issues  = optional(list(str)),
  }):await()
  if check.quality == "high" then break end
  subagent{ agent = "worker", task = "Fix: " .. table.concat(check.issues, ", "), context = "fresh" }:await()
until false
```

## Where workflows live

- **Project:** `.pi/workflows/*.lua`  (shared with your team)
- **Global:** `~/.pi/agent/workflows/*.lua`  (available everywhere)

Files named `<foo>.lua` are available as `/wf foo`.

## Runtime limits & configuration

Two wall-clock timeouts bound a workflow; both are configurable via
environment variables. Each accepts a positive number of milliseconds, or
`0` / `off` / `none` / `unlimited` / `infinity` to disable the limit.

| Env var | What it bounds | Default |
|---|---|---|
| `PI_WORKFLOWS_TIMEOUT_MS` | Whole-workflow wall-clock cap | `600000` (10 min) |
| `PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS` | Wait for one `subagent()` / `fanout()` step | `300000` (5 min) |

For a workflow that must run for days, disable both:

```sh
PI_WORKFLOWS_TIMEOUT_MS=0 PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS=0 pi
```

A workflow can also override the wait timeout for its own `subagent()` /
`fanout()` calls, per step or as a default:

```lua
set_options{ timeoutMs = 3_600_000 }       -- default 1h for this workflow
subagent{ agent = "worker", task = "" }:await()

-- per call; 0 (or "unlimited") means wait forever
local res = fanout{ timeoutMs = 0, tasks = { … } }:await()
```

`timeoutMs` must be a non-negative number of milliseconds or an unbounded
sentinel (`0`, `"off"`, `"none"`, `"unlimited"`, `"infinity"`); an omitted
`timeoutMs` falls back to `set_options`, then to `PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS`
then the 5-minute default. On `fanout` the override applies to the group as a
whole (all tasks share one wait loop). The whole-workflow cap still applies
unless `PI_WORKFLOWS_TIMEOUT_MS=0`.

Note the whole-workflow cap is checked between steps (after each `:await()`),
so a single in-flight call is only cut off by its own step timeout. Runaway
Lua loops are still capped by the per-slice CPU budget (1000 ms per resume),
which is independent of these limits and does not count time spent awaiting a
primitive.

## Context modes

Set per-step or for the whole workflow:

| Mode | What it means |
|---|---|
| `continue` | Extend the same conversation (default for `prompt`) |
| `fresh` | Brand-new context — good for implementation agents |
| `fork` | Branched thread inheriting history — good for review |

```lua
set_options{ context = "fresh" }       -- set default
subagent{ context = "fresh", … }      -- override per step
```

## Parallel subagent fan-out

Use `fanout` for one bounded, independent group. It is one deterministic
workflow step: the workflow waits once while `pi-subagents` runs its children
concurrently. Separate `subagent(...):await()` calls remain sequential.

```lua
local reviews = fanout{
  context = "fresh",
  concurrency = 2,
  tasks = {
    { agent = "reviewer", task = "Review correctness. Do not edit files." },
    { agent = "reviewer", task = "Review tests. Do not edit files." },
  },
}:await()

local synthesis = prompt(
  "Combine these reviews:\n" .. reviews.results[1].text .. "\n---\n" .. reviews.results[2].text
):await()
```

Each task can override `model`, `cwd`, and `outputSchema`; group defaults from
`set_options` apply otherwise. `results` preserves input order, even when tasks
use the same agent role. A failed or stopped child halts the workflow after its
outcomes are collected, rather than silently passing partial work downstream.

Fan-outs should be read-only. For concurrent writers, explicitly set
`worktree = true` and reconcile the resulting worktrees; never let writers
share the active worktree. `context` must be `fresh` or `fork`.

## Running workflows from outside Pi

`pi-workflows` can be called programmatically without attaching to a running
Pi process. Each invocation **spawns a fresh Pi session through the SDK**,
loads the configured Pi extensions (including `pi-subagents`, so `subagent()`
and `fanout()` still use its native RPC bridge), runs the workflow inside that
session, and tears it down. The new session gets its own model registry,
working directory, event bus, and `pi-workflows` progress entries.

### CLI

```sh
# Package bin, or run directly with Node.
pi-workflows run my-plan --args '{"ticket": 123}'
pi-workflows run --path ./plan.lua --args @args.json
pi-workflows run --inline 'return exec("echo hi"):await()'

# Ephemeral session (no session file written)
pi-workflows run my-plan --memory --json
```

Options: `--cwd <dir>` for the new session, `--agent-dir <dir>` for Pi config,
`--memory` for an in-memory session (default creates a new persistent session
file), `--no-extensions` to skip extension loading, `--timeout <ms>` to override
the workflow wall-clock cap, and `--quiet` / `--json` for output control.

Progress lines summarize each step with its task/command and a short result
preview, e.g. `[wf] step 3 subagent ok (2m50s) [worker] "Annotate bursts" ->
"Done"`. Set `PI_WORKFLOWS_TRACE=1` to also stream live agent activity — tool
call names and one-line non-thinking assistant text — scoped by source:

```text
[wf]   subagent[worker] -> started: annotate bursts
[wf]   subagent[worker] -> tool read
[wf]   subagent[worker] -> tool bash
[wf]   subagent[worker] -> "Found 12 bursts; checking captions."
```

### Programmatic API

```ts
import { runWorkflowInNewSession } from "./src/external.ts";

const { result, sessionId, sessionFile } = await runWorkflowInNewSession({
  specifier: "my-plan",
  kind: "name", // "name" | "path" | "inline"
  args: { ticket: 123 },
  cwd: process.cwd(),
  sessionMode: "memory", // or "persist" (default)
});
console.log(result);
```

Pass a `logger` (`WorkflowLogger`) to observe `runStart` / `step` / `runEnd`
events. Progress is also appended to the newly created Pi session as
`pi-workflows` custom entries, so the session can be inspected or resumed with
Pi afterwards.

### Standalone setup

Standalone Node execution needs the Pi SDK host. The host-provided packages
(`@earendil-works/pi-coding-agent` and `typebox`, declared as `*` peer
dependencies) are resolved normally first; when they are absent from
`node_modules` — for example in Pi's managed git install, which intentionally
omits host peers — the CLI falls back to the installed Pi host located through
the `pi` executable on `PATH`. No manual symlinks or separate SDK install are
needed.

If `pi` is not on `PATH`, set `PI_WORKFLOWS_PI_PACKAGE` to the
`@earendil-works/pi-coding-agent` package directory (or its `package.json`).
Use Node 22.19+ or 24 when running `src/cli.ts` directly, or install the
package and invoke the `pi-workflows` bin.

## More

- **Agents:** see `.pi/skills/pi-workflows/SKILL.md` for the full primitive reference.
- **Why this exists:** [OBJECTIVE.md](OBJECTIVE.md).
- **Architecture:** [PLAN.md](PLAN.md).
