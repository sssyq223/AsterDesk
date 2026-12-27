# Agent runtime

Node sidecar and agent execution. Host operations remain owned by Rust
host-core and cross the existing `host.proxy` / `tools.execute` boundary.

## Pi 1.10 kernel

The agent loop receives system instructions and tool declarations in a
leading system message. Runtime history and cached request lineage exclude
that generated prefix. The provider request keeps it. The runtime owns the
entry projection, compaction planning and summary rendering removed from
the public agent-core API. Window selection retains the 0.85.1 heuristic.

The local message, compaction and template modules adapt PI-Desktop
agent-runtime at c727cbef3e075de65ab85aabdc3d0e6610fe43d4. The AsterDesk
patches preserve search events, tool activation, provider replay, token
retries, service tier forwarding and the GPT-6.1 Sol fallback window.
Run the [frozen fixture suite](test/fixtures/pi-0.85.1/README.md) on each
kernel update. Do not regenerate old fixtures with the candidate SDK.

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

## Assistant provider replay

Finished assistant rows may carry versioned `providerReplay` metadata with the
source provider/API/model and original text, thinking, hosted-search and tool-call
block order. Real text/thinking/tool signatures, redacted reasoning and Responses
namespaces are retained; ordinary unsigned text rows do not gain metadata.
Capture is bounded to 8 MiB of JSON per row (the canonical replay limit), 32
nesting levels and 16,384 nodes. Streaming scratch fields are discarded before
traversal and sizing, never converted into visible content or read through getters.
Responses and Codex Responses thinking signatures must contain a JSON reasoning
object; their original strings, including encrypted content, are retained. Text
signatures keep the adapter's versioned/legacy ID format; other APIs remain opaque.

Main-session restoration and explicit Task resume join tool rows before applying
replay. The source identity, exact display text/thinking and complete unique set
of tool IDs/names/arguments must still match. Malformed or stale metadata falls
back atomically to the existing transcript conversion, without injecting calls or
copying signatures between models. Legacy hosted-search fallback checks every
recorded provider/model identity and any API declared in provider replay; genuinely
unknown legacy identities remain compatible. The legacy DeepSeek fallback remains
available; compaction strategy is unchanged.

Offline regression coverage: `src/assistant-provider-replay.test.ts` validates the
bounded codec and `src/provider-replay-runtime.test.ts` exercises save/reload,
provider/model fallback, child tool alignment and a real explicit Task resume.

## Validation

File-backed `ViewImage` uses Host `tools.execute` for permissions and bounded
reads. Full access reads external images directly; Ask/Accept edits use the
normal permission card. The runtime validates Host image replies before adding
pixels to model context and never falls back to direct filesystem reads.
Session-owned `context-image:` recovery remains local. Offline coverage:
`view-image-host.test.ts`, `runtime.test.ts` and
`node scripts/e2e-view-image.mjs` (build the runtime and host-core first).

Native Pi history reads support numeric v1/v2, unversioned sessions and the
pre-tree `"1.0.0"` header alias through an isolated in-memory SDK projection.
Legacy history remains read-only: browsing never upgrades the source or enables
prompt/fork. Display IDs remain stable across search, detail and refresh.
`native-pi-legacy.test.ts` exercises that user path with temporary files;
`native-pi-projection.test.ts` covers compaction references and v2 branch identity.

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

## OpenAI Fast mode

Main resolves session intent and model permission before passing `fastMode`.
Only supported main-session streams request the priority tier. Reused runtimes
update it with `setFastMode`; extension model changes clear it. Compaction,
delegates and one-shot requests keep their default tier.

## Native Pi rollback preflight

Stop writers and use an isolated copy of the native Pi sessions directory.
From the repository root, run the read-only check against that copy.

    node packages/agent-runtime/scripts/check-native-rollback.mjs <snapshot-directory>

Exit 2 blocks rollback because Pi 0.85.1 ignores context edits and may send
omitted or superseded content to the provider. Exit 1 blocks rollback when
the snapshot cannot be checked. Exit 0 only rules out recorded context edits.
It does not establish compatibility of the rest of the profile. This check
is manual and does not intercept launches of older binaries.

Keep affected files with the newer reader. For a rollback use a separate
pre-upgrade snapshot, retain the current profile and reconcile later turns
before switching. Never remove edit rows to make the check pass.

To reproduce the compatibility boundary without using any profile, supply
the installed baseline checkout's agent-runtime package directory.

    node packages/agent-runtime/scripts/verify-native-downgrade.mjs <old-checkout>/packages/agent-runtime

### Export one edited branch for rollback

With writers stopped, use a trusted 0.85.1 installation and an offline
snapshot. Choose a fresh output path outside both live session directories.

    node packages/agent-runtime/scripts/export-native-rollback.mjs <old-checkout>/packages/agent-runtime <snapshot.jsonl> <new.jsonl>

This writes only the active branch and materializes its latest context edits.
Inert entries preserve branch and checkpoint references. The exporter checks
non-system replay against the earlier SDK before writing. It rejects existing
destinations. Discard partial output on failure. Preserve the complete source
for other branches. This is a compatibility copy, not a redaction utility.
Test it in a separate old profile before switching and never load both copies
in one profile because they share a session ID.
