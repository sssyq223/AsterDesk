# Session experts: declaration, persistence and prompt-only operation

A plugin may contribute up to 16 experts with up to 16 versions each. Use
`schemaVersion: 1` and the SDK `PluginExpertContrib` type. For example:

```json
{
  "schemaVersion": 1, "id": "demo.review", "name": "Review", "version": "1.0.0",
  "main": "index.js", "permissions": ["agent.expert"],
  "contributes": { "experts": [{
    "id": "review", "label": "Review", "latest": "v2",
    "versions": { "v1": { "prompt": "Review changes." }, "v2": { "entry": "review.mjs" } }
  }] }
}
```

Include the referenced files in the package. SDK validation checks identifiers,
version references, role grants and resource limits. DevKit and host validate
package paths and assets, including retained versions. A private HTTP MCP
endpoint must match `net.domains` or declare `net.anyHost` (not a blanket
metadata-host exception). `agent.expert` and `net.anyHost` require separate
explicit approval, including development loads and upgrades. Neither permits
execution or adds network access. A declaration is never a renderer extension.

## Internal host contract

- `experts.createSession` accepts ordinary local session options and a strict
  `binding: { pluginId, expertId, boundVersion }`. The current, enabled,
  in-scope plugin must still be approved and its validated declaration must
  identify that version as `latest`. A stale choice or unavailable expert rolls
  back creation. The response is `{ session }` like `session.create`. There is
  no operation to attach to or switch experts on existing history.
- `experts.resolve({ sessionId })` checks availability, grants, package and
  current project again. `unbound` has no binding. `exact` returns the binding
  and `latestVersion` even if a newer version exists. `upgraded` indicates the
  pinned version disappeared and reports the proposed latest version **without
  writing**. `unavailable` keeps the binding and reports a reason. History and
  mode survive revocation, disablement, removal and reinstall.
- The desktop can read resolution metadata. The unrestricted creation RPC
  and the turn prompt are not exposed to plugins or the renderer.
- Host-only state verifies the full binding and session visibility. Each
  session has 512 JSON keys and 256 logical files at most, with a shared
  10 MiB value and file payload budget. There is no physical path or generic
  storage RPC. See [data storage](../03-runtime/04-data-storage.md).

An unbound personal-assistant session resolves without expert instructions;
registering it as an assistant never grants expert execution. A bound assistant
is rejected, as are native/remote expert execution requests.

## Local desktop selection and execution

Choose an expert beside New Chat to create a new, version-bound local chat.
Ordinary creation, existing history, mode and permission controls are unchanged.
The picker hides empty results. The composer shows the binding and version;
missing versions and unavailable plugins block sending without changing history.
Retry after restoring the plugin, grant, project scope or retained version.

- `sessionExpertsList` maps the selected path to a registered project ID.
  Unknown paths yield no candidates, never a global fallback. `experts.list`
  returns only approved, active and supported latest versions. A choice has
  `binding`, `label` and optional `description`, never prompt text.
- `sessionExpertCreate` forwards only normal creation metadata and the binding.
  `experts.createPromptSession` checks the current latest and project again
  before creating the bound session. `sessionExpertResolve` reads the saved
  identity through `experts.resolve`; resolution does not grant execution.
- Only a nonempty inline `prompt` or a validated package `promptFile` is
  runnable. Do not partially activate executable versions, private tools,
  Skills, MCP, base modes, subagents, roles or completion checks.
- `experts.forTurn` validates the actual session, activation, grants, package
  and pinned version. Only an explicit null expert means ordinary operation.
  A retained older version still runs. Removal, revocation or a failed read
  must not continue as an ordinary session or silently select a newer version.
  Expert instructions apply to the primary only, not to child system prompts,
  history, or a persisted context overlay. No expert code is launched.
