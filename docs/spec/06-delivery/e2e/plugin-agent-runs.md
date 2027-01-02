# E2E-PLUGIN-agent-runs: explicit independent runs

## Environment

Use a temporary plugin installation, isolated in-memory/temporary Host database
and workspace, and a loopback HTTP/SSE provider. Use the actual plugin child,
Main broker/service, compiled one-run runtime and native executor boundaries.
Never attach a user's profile, live Desktop, model endpoint or provider account.
No `verify:ui:*` suite is required: this API is process-only, not a panel UI.

## Representative path

1. Install a fixture declaring `agent.run`, `agent.run.project` and
   `agent.run.project.write`. Approve each explicitly, not through legacy
   manifest inference. A tool registration triggers the API from the plugin
   process; the current chat's getters must never be called.
2. Start in the background with explicit ordered assistant/user messages,
   `permissionMode: "acceptEdits"`, Read/Edit tools and one temporary directory.
3. A loopback model requests Read, then Edit using the returned line receipt,
   then reads/acknowledges the changed content and finishes. Assert the actual
   file, assistant/tool result order, final text, counts and aggregated usage.
4. Observe owner-tagged text/turn/tool events and status. Pause before a dispatch,
   send a user message, verify the returned accepted ID, then resume. The next
   request includes it once; terminal pending IDs exclude dispatched messages.
5. Stop a blocked tool and observe `stopping`; no next model/tool dispatch or
   resurrecting event is allowed. Keep the execution slot until its owned
   native work and child cleanup settle. A queued stop returns without a child.

## Negative and lifecycle cases

- `agent.complete` alone, missing project/write grants, default read-only input,
  panel bridge, foreign run IDs and replacement owner cannot gain authority.
- Reject shell/unknown tool names, unsupported session/context/attachment/MCP/
  delegation fields, malformed frames, over-limit input and output.
- Test workspace switch, unload, disable, live grant revocation, Host replacement,
  cancellation during begin/auth/tool work, EOF, child crash and deadline.
  No late tool response, lease, callback or result can target a replacement owner.
- Reject external/traversal/link/protected root and nested sensitive paths;
  Read/Grep/Glob must not reveal ignored protected content. Cross-run Edit
  receipts must fail, and end/expiry clears retained line receipts.
- Test exact provider/model/thinking selection and request-bound OAuth refresh;
  no default-model fallback or raw credential/error string reaches the plugin.
- Explicit zero usage is complete; missing usage is incomplete. Exercise turn,
  token, pending-message, admission and concurrency bounds with controlled gates.

## Focused executable coverage

- `apps/desktop/test/plugin-run-native-flow.test.mjs`: one real process chain from
  plugin SDK through Main, the bundled one-run sidecar and an isolated native
  Host, using loopback HTTP/SSE for Read/Edit/Read/final. Build and freeze the
  current Host, verify its SHA256, and set `ASTERDESK_PROFILE_TEST_HOST` to that
  executable before running `node --test apps/desktop/test/plugin-run-native-flow.test.mjs`.
  A missing Host setting skips this test; a skip is not a passing native flow.
- `apps/desktop/test/plugin-runs.test.mjs`: real plugin process, SDK event/control
  bridge, owner-scoped broker, permissions and admission/worker lifecycle.
- `apps/desktop/test/plugin-run-service.test.mjs`: real Main service with Host,
  provider-launch and child transport as external boundaries; exact binding,
  lease RPCs, revocation, cleanup and secret-safe failures.
- `apps/desktop/test/plugin-run-transport.test.mjs`: native child transport,
  bounded NDJSON, framing, environment isolation and exit/stop behavior.
- `packages/agent-runtime/src/plugin-run*.test.ts`: both tsc-emitted and bundled
  Node children with the pi adapter against loopback HTTP/SSE, plus deterministic controls.
- Rust `plugin_agent` tests: temporary native Read/Edit/Read and file authority,
  live grants, receipt isolation and cancellation lifetime.

These focused suites cover complementary boundaries. Do not describe passing
one layer as a single full-stack Desktop end-to-end run. Record exact commands
and results in delivery; failures or skipped cases remain explicit.
