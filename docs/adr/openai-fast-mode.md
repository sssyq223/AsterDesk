# ADR: OpenAI Fast mode with explicit model permission and session intent

- Status: Accepted
- Date: 2026-12-12
- Related: [Provider/model system](../spec/03-runtime/11-provider-model-system.md),
  [Data storage](../spec/03-runtime/04-data-storage.md)

## Context

PI upstream offers OpenAI's priority tier through `/fast`. It can consume more
subscription allowance or cost more per token. A global switch would change
the cost of other conversations. The pinned pi-ai adapters support the tier,
but `streamSimple` drops it while building its base options.

## Decision

The model binding stores optional `fastModeAllowed` in provider `config_json`.
Only explicit `true` grants permission. Settings enables the control on Responses
and Codex Responses wires, including compatible relays, and describes plan limits
or per-token pricing and relay uncertainty.

The builtin `/fast` toggles optional session `fastMode`, defaulting off. Schema
v28 adds `sessions.fast_mode` with a boolean constraint and a transactional,
backed-up v27 upgrade. Create/configure accept an optional boolean; omission
preserves configuration, forks copy it, and new-task drafts carry it into their
first session. Scheduled tasks and delegated workers start off. Active work
queues the change at its existing configuration boundary; pending approval
continues to block configuration changes.

Main resolves both gates at every launch. Only the main session stream receives
`serviceTier: "priority"` on a supported wire. Runtime reuse updates the flag
without changing runtime identity. Switching to an extension's model clears the
launch permission until the next launch. Compaction, subagents and one-shot
requests keep the default tier. The existing pi-ai patch forwards the option
through `streamSimple`.

## Consequences

Existing records stay off. A stale stored switch is inert after permission is
removed or the wire changes. Composer shows an accessible Fast mark only while
both gates hold. Remote sessions reject the local command. Older apps refuse
v28 databases; the pre-upgrade backup remains available. No Plugin SDK capability
or permission is added. The shared schema constant is synchronized with Rust;
its previous v16 value was stale and unused by production consumers.

## Alternatives

- A model-only switch changes cost for every conversation using that model.
- An official-host allowlist excludes compatible relays without proving how
  they bill priority requests.

## Validation

Offline tests cover wire payloads, runtime reuse/extension switching, commands,
drafts, import/copy, RPC, fork/restart, backups and old-schema upgrades.
`node scripts/e2e-fast-mode.mjs` exercises production settings and Composer
components through real preload, IPC, Host stdio and isolated SQLite. Bootstrap
routing is a fixture; production launch wiring is separately covered by
`fast-mode-session-launch.test.mjs`. No real provider is used.
