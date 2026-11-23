# ADR: Assistant reuses ordinary session collaboration

- Status: Accepted implementation direction (user decision, 2026-10-27)
- Scope: desktop assistant tool admission; existing session collaboration

## Context

The assistant exposed only task proposals and task status. Runtime, reverse-RPC and Host identity guards prevented it from using the installed Session Orchestrator. This made ordinary coordination depend on a separate task workflow. The user explicitly rejected an assistant-specific worker partition or a second, reduced Agent implementation.

## Decision

Expose the existing `plugin_pi_session_orchestrator_SessionTask` tool from the enabled, in-scope `pi.session-orchestrator` plugin, preserving its schema, risk and action metadata. Do not clone the plugin, create a new collaboration API, or create a second session registry. Existing creator/peer links, message receipts and scoped handoffs provide continuity.

The exact collaboration tool is admitted at runtime, reverse-RPC, and both Rust tool checks. It still traverses ordinary tool permission evaluation, desktop plugin dispatch, plugin permissions, authenticated turn provenance, Agent-mode checks, permission ceilings, inbox/worker/hop limits and idempotency. The blanket assistant-identity rejection on ordinary spawn/send is removed. Other direct execution tools and Plan/Goal execution remain unavailable to assistant sessions. Read-only memory visibility does not constitute authorization to send new execution work.

Ordinary status queries and communication use existing collaboration. Explicit ordinary delegation may use that same path. Durable project workflows (automatic independent review, recovery and scheduled reporting) retain the existing proposal/grant controller. A plain spawn inherits its source directory; it is not a way to select an arbitrary worktree. No task grants are bypassed or automatically converted, and a worker report is not fresh user authorization. Do not dispatch duplicate work alongside a managed task.

New collaboration sessions use the normal sidebar: pathless sessions in the ordinary session list, project-bound sessions in their normal project group. The existing collaboration-change event uses the existing new-project reveal helper; creation is published before runtime admission events. Old closed projects are not reopened merely because a status update occurs. No assistant-only section is added. Historical hidden sessions are not migrated automatically; they remain accessible from existing task links/Projects.

## Consequences and verification

The assistant depends on the existing plugin being enabled and in scope. Removing assistant UI/policy does not remove ordinary sessions or collaboration. There is no new schema, RPC or plugin SDK contract. Tool-name allowlists deliberately remain exact, not a wildcard for arbitrary plugins.

Tests exercise launch catalog selection, unchanged ordinary plugins, unavailable-plugin behavior, real runtime exposure, reverse-RPC forwarding, Rust plugin dispatch and collaboration receipts, denied direct tools/forged names, permission ceilings, nested-worker rejection and normal sidebar grouping. These tests do not establish real-model judgment, long-running reliability or packaged visual acceptance.
