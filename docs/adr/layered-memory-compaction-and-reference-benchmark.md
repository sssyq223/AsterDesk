# ADR: Host-owned layered memory and pre-compaction persistence

> Superseded implementation decision (2026-10-23): active memory is default-off,
> explicitly enabled per pilot session, and invoked by the main model during work.
> No pre-compaction persistence, per-turn asynchronous refiner, or automatic history
> scan runs. Daily/project/global storage and confirmation are enforced by Host.
> Compaction policy stays identical to main. See the current contract at the top of
> `docs/architecture/agent-memory-development.md`. The original decision and reference
> analysis below are retained as historical research, not runtime requirements.

- Status: Superseded implementation decision (2026-10-23); originally accepted for implementation in `feature/agent-memory`
- Date: 2026-10-17
- Scope: project/session/global durable memory, pre-compaction refiner, `MEMORY.md` projection
- Decision owner: AsterDesk Host

## Context

The original proposal compared reference memory systems to decide how durable
project/session/global memory, pre-compaction refinement and a readable
`MEMORY.md` projection could fit AsterDesk's Host-owned storage and permission
boundaries. The pinned research below explains the adopted, adapted and rejected
approaches. The 2026-10-23 supersession notice above governs current behavior;
the original proposal remains historical evidence, not an active runtime contract.

## Decision

SQLite `memory_records` is the only authoritative store. A project memory write is
accepted only after Host derives the canonical project path from the session. The
runtime may propose a structured `<durable_memory>` envelope before context
compaction, but Host validates scope, kind, confidence, sensitive content,
revision, and the decision (`skip`, `create`, `update`, or `conflict`).

Project `create` and `update` are persisted immediately and rebuild the project
root `MEMORY.md` from active SQLite records. `forget`/`restore` and candidate
acceptance rebuild it as well. The Markdown file is a readable projection, never
a permission or scope source. Global and personal writes become candidates and
never silently persist during compaction.

## Reference benchmark (evidence pinned to repository HEAD)

The references below were inspected at the listed commit. No third-party code is
copied into AsterDesk. The table records what is adopted, adapted, or rejected
and points to the implementation that carries the decision.

### 1. Nick-Hogo/AgentSeed

- Repository: <https://github.com/Nick-Hogo/AgentSeed>
- Evidence: HEAD `521b6767210f82e8a94baed4a3f4febf8fe039ed`, `README.md`, `main.py`,
  `pyproject.toml` (`version = 0.1.0`). No root `LICENSE` file was present at
  this commit; license status is therefore not assumed.
- Design finding: the repository is a small agent/application bootstrap and is
  useful as an Agent infrastructure reference, but the inspected `main.py` and
  README do not establish a durable, scoped memory store or pre-compaction
  persistence protocol.
- AsterDesk conclusion:
  - **Adopt** the principle that memory belongs in the agent runtime lifecycle,
    not in renderer-only state (`packages/agent-runtime/src/runtime.ts`).
  - **Adapt** it through Host RPC and session-derived scope rather than allowing
    an agent to choose a filesystem path (`crates/host-core/src/rpc/mod.rs`).
  - **Reject** copying AgentSeed code and reject treating its bootstrap as proof
    of memory support. SQLite/FTS5 and the existing permission boundary remain
    AsterDesk-specific.

### 2. Dataojitori/nocturne_memory

- Repository: <https://github.com/Dataojitori/nocturne_memory>
- Evidence: HEAD `1858957bf797722a9b731fb197bd9530f7ae67e4`; root `LICENSE` is MIT.
  `backend/db/search.py` implements a derived FTS search index and namespace
  filtering; migration `009_v1.3.0_add_search_fts.py` creates search documents;
  migrations `010_v2.0.0_add_namespace.py` and `012_v2.1.0_add_access_logs.py`
  provide concrete namespace and access-log evidence; frontend
  `frontend/src/features/memory/MemoryBrowser.jsx` and its components provide
  management UI evidence.
- AsterDesk conclusion:
  - **Adopt** derived full-text recall, explicit namespace/scope isolation, and
    access/audit visibility as design directions.
  - **Adapt** the index to SQLite FTS5 in `crates/host-core/src/db/memory.rs`,
    scopes to project/session/global, and audit records to Host `audit_log`.
  - **Reject** Nocturne's network-service, PostgreSQL/Neo4j, and graph runtime
    assumptions: AsterDesk stays local-first with no embedding or service
    dependency. Management is implemented in
    `apps/desktop/src/components/MemoryManagerDialog.tsx`.

### 3. mem0ai/mem0

- Repository: <https://github.com/mem0ai/mem0>
- Evidence: HEAD `0724291bd864cf807e88ee8981c8226644e8fb42`; `LICENSE` is Apache-2.0;
  `pyproject.toml` reports version `2.2.1` and `Apache-2.0`. `mem0/memory/main.py`
  contains the add/search/update/delete orchestration and decay/temporal hooks;
  `docs/core-concepts/memory-operations/update.mdx` documents locate-update-
  re-search behavior; the API docs cover add/search/update/delete/history.
- AsterDesk conclusion:
  - **Adopt** the explicit memory lifecycle: extract a candidate, locate an
    existing fact, update when safe, and preserve history/audit.
  - **Adapt** conflict handling to revision-checked SQLite updates and a
    user-confirmed candidate instead of an embedding/vector service. The
    compaction RPC exposes the four decisions in
    `crates/host-core/src/rpc/mod.rs`.
  - **Reject** hosted platform, telemetry, embedding, and implicit transcript
    ingestion. Sensitive-content rejection and bounded structured envelopes are
    enforced in `memory-compaction.ts` and Host validation.

### 4. vooccc/liuruyan

- Repository: <https://github.com/vooccc/liuruyan>
- Evidence: HEAD `1269f88c9b3df4ac4f24b40ad5df51f5684bcc71`; root `LICENSE` is
  Apache-2.0. `backend/memory_refiner_v2.py` parses/normalizes structured
  extraction and writes reflections; `backend/memory_manager.py` defines the
  per-agent `MEMORY.md` budget (200 lines/25 KB), temperature/decay concepts and
  memory context assembly; `backend/_context_audit.py` measures history,
  tools, and memory context; `agents/default/MEMORY.md` and
  `agents/templates/liuruyan/MEMORY_FRAGMENTS.md` show the readable projection.
- AsterDesk conclusion:
  - **Adopt** pre-compaction refinement, explicit structured extraction,
    context-budget awareness, and separate audit measurement.
  - **Adapt** the refiner to the guarded `<durable_memory>` JSON envelope in
    `packages/agent-runtime/src/memory-compaction.ts`; persist before installing
    the checkpoint and strip the envelope from the visible summary. Use SQLite
    as truth and generate a bounded, deduplicated project `MEMORY.md` in
    `crates/host-core/src/db/memory.rs`.
  - **Reject** direct file writes by the model, per-agent path authority,
    unbounded reflection/transcript persistence, and temperature/decay behavior
    without a Host policy. Global/personal items still require the existing
    candidate confirmation UI.

## Acceptance evidence mapping

| Requirement | AsterDesk evidence |
|---|---|
| Pre-compaction extraction before checkpoint | `persistCompactionMemories()` and `memory-compaction.ts`; runtime tests cover envelope stripping and failed-save checkpoint safety. |
| Structured decisions and provenance | `skip/create/update/conflict`, `source`, `confidence`, `reason`, timestamped SQLite/audit rows. |
| Scope and confirmation | Session-derived project path in `rpc/mod.rs`; global compaction writes `memory_candidates`. |
| SQLite to Markdown projection | `Database::memory_sync_project_markdown`; `db/tests.rs` projection/deletion test. |
| Recall/cache/UI | `memory_recall`, runtime TTL cache, `MemoryManagerDialog.tsx`. |
| No secrets/transcripts | sensitive-content validation, bounded parser, projection excludes source/id/deleted rows and never reads transcript files. |

## Follow-up / explicit non-goals

- Do not add a network memory service, embeddings, or copied third-party code.
- Do not make `MEMORY.md` editable authority; edits must go through Host RPC.
- Provider-backed token benchmarks and real Electron E2E remain verification
  follow-ups, not claims of completion in this ADR.
