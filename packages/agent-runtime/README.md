# Agent runtime

Node sidecar and agent execution. Host operations remain owned by Rust
host-core and cross the existing `host.proxy` / `tools.execute` boundary.

## Read-only exec

`exec` accepts `{ code: string }`, an async JavaScript function body in a
fresh QuickJS/WASM worker. For example:

```js
const results = await Promise.all([
  tools.Grep({ pattern: "TODO", path: "apps/desktop/src", headLimit: 10 }),
  tools.Grep({ pattern: "TODO", path: "packages/agent-runtime/src", headLimit: 10 }),
]);
text(results);
```

Every root Agent read/search uses exec, including a single operation. Direct
Read, ReadContext, Glob and Grep schemas are hidden and ToolSearch cannot
activate them. Only currently eligible native reads are callable inside exec.
`ALL_TOOLS` lists them; `await describeTool("Grep")` returns its schema.
Tool promises resolve to native text and reject with an Error. When using
`Promise.allSettled`, inspect `reason.message` for rejected results.
Nested reads retain native argument preparation/validation, extension hooks,
instruction preflight, permissions, path containment, and native output budgets.

The root Agent exposes exec in both behavior profiles. Plan/Goal negotiation,
the personal-assistant coordinator, and delegates do not gain it. There are
no Node, network, import, or timer APIs in the VM. Writes, commands, plugin
tools and recursive exec remain outside this surface.

Each script permits 32 native reads with at most eight in flight, 64 KiB
of UTF-8 arguments per read, 32,768 source characters, a 64 MiB VM heap, and
a 60-second default / 120-second maximum deadline. Two workers may run per
runtime process. Output defaults to 32,768 characters, capped at 65,536;
the optional first-line `// @options: {"timeout_ms":60000,"max_output_tokens":8192}`
uses four characters per requested output token as a character budget.
Call summaries are appended separately. The worker bridge additionally rejects
more than 256 output items, 65,536 output characters, oversized return/store
payloads or arguments, and more than 128 helper/tool bridge calls.

Stopping, deadline expiry, and script completion cancel pending nested work.
The invocation waits for native cleanup and actual worker exit. `details.calls`
records bounded arguments, start/end timestamps, elapsed milliseconds and
success/error/cancellation for each admitted read. Elapsed time includes
queueing, hooks and permission waits. Caught failures remain visible there
and in the textual call summary. These use existing tool-result fields;
no storage migration is introduced. Additive `tools.exec.begin/end` Host RPCs
issue and revoke opaque invocation capabilities for nested `tools.execute`.

Project/scratch reads remain automatic. In Ask/Accept edits, the first external
read asks once for the script's external reads; concurrent calls share approval
or denial. Completion/Stop/timeout revoke the grant. The next script asks again,
even if an older client sent Allow session. Full access skips approval for this
and later scripts. The approval card explains this scope. Path and ignore checks
still apply. The transcript expands to show source, output and per-read metadata.

## Validation

```sh
pnpm --filter @asterdesk/agent-runtime... build
pnpm --filter @asterdesk/agent-runtime test
pnpm --filter @asterdesk/agent-runtime bundle
node scripts/e2e-exec.mjs
```

Run the last command from the repository root. It copies the sidecar, worker
and WASM outside the repository and uses an offline provider and Host proxy
fixture. It proves packaging and overlapping proxy calls, not Rust permission
implementation, real model tool selection, or the packaged Electron UI.
