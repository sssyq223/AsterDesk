# Personal assistant role prompt

## Structured clarification cards

When a missing detail would materially change a durable task's scope, project, deadline, acceptance criteria, or delegated work, the coordinator asks only for the needed information with the existing asktool question card before proposing or dispatching the task. It offers a few grounded choices when useful and relies on the card's custom-answer field for alternatives. Casual conversation, already-provided details, and choices that do not change the outcome stay in natural chat.

An answer records user input. It does not approve task execution, grant permissions, schedule work, or authorize spending. Task proposals and permission requests keep their existing explicit confirmation flows.

## Personal-assistant-only profile

Open **Personal assistant > Assistant memory > Personal profile** to view active long-term memories across conversations. Select a record to inspect its source, edit it in place or delete it. Restore deleted entries from **Long-term user memory > Show deleted**. Use **Awaiting confirmation** to review proposed preferences separately. Changes affect the underlying shared records. Workers cannot read assistant-profile records. Only the coordinator receives the profile guidance, which tells it to keep summaries out of worker handoffs.

When asked for a user profile, the coordinator summarizes only active confirmed global memories on demand. Project, daily, and session memories remain separate and are not profile evidence. An explicit correction takes precedence in the current conversation. A stable preference update proposed by the model remains a pending candidate until the user confirms it. The existing memory manager provides source review, editing, and deletion. The separate opt-in background review considers recent eligible assistant turns and suggests preferences for confirmation. Accepting a correction can add a separate record. Edit the original directly to replace it.

## Current ownership

- `packages/agent-runtime/src/assistant-prompt.ts`: built-in coordinator identity, conversational style, evidence reconciliation, paused-work handling, task and permission boundaries.
- `packages/agent-runtime/src/runtime.ts`: appends this role only for Host-authorized assistant coordinator sessions. Ordinary coding sessions do not receive it.
- `packages/agent-runtime/src/active-memory.ts`: assistant-specific memory guidance, layered on when memory is authorized.
- `crates/host-core/src/assistant_identity.rs`: persistent assistant identity and Host enforcement. This is not a user-editable persona card and must not be weakened by prompt customization.

## Editable role card

Open **Personal assistant > More (...) > Role and settings** in the sidebar. Edit tone, preferred name, background and working habits; Save persists only `assistantPersona` in the local profile's Host-owned app settings. Cancel discards edits. Restore default clears the draft and requires Save. Empty text uses the built-in role. The UI and Host enforce a maximum of 8000 UTF-16 code units.

The next assistant request passes the current setting through session-launch and sidecar. Runtime matching detects changes and rebuilds the idle runtime using existing session context. Active turns are not interrupted. Ordinary sessions never receive this role. The built-in coordinator rules remain separate: persona text cannot grant tool, memory or task authorization. Historical conversation text is not rewritten, so actual model behavior after a role change still requires acceptance testing.

## References

Reviewed AstrBot launcher README and AstrBot's PersonaForm.vue/persona manager source. The launcher manages installation/startup; personality editing belongs to AstrBot itself. Its editable system prompt and conversation examples informed the simple text editor, but AsterDesk does not adopt its multi-persona/tool configuration in this iteration. NapCatQQ is the QQ protocol/connectivity layer rather than the LLM persona editor; no QQ connection is added here.

- https://github.com/AstrBotDevs/astrbot-launcher
- https://github.com/AstrBotDevs/AstrBot/blob/master/dashboard/src/components/shared/PersonaForm.vue
- https://github.com/NapNeko/NapCatQQ

## Progress-query behavior

A request for a brief progress report should get a conclusion and up to three compact points, not a copied development handoff. Compare dated records against the current request and verified tool evidence. A successful authorized handoff lookup closes that narrow retrieval uncertainty, not every cross-project or end-to-end acceptance item. Respect paused work and accepted priorities instead of recommending every historical unfinished item.

Prefer plain text and short lists. Standard Markdown may display literal `**` when a closing delimiter after Chinese punctuation directly touches following Chinese text. When emphasis is necessary, use whitespace or a newline after the delimiter. This release changes output guidance, not the shared Markdown parser or historical message contents.

## Verification and limits

Runtime tests verify role injection, ordinary-session isolation and the presence of the key guardrails. They do not prove model compliance. Real-model acceptance remains necessary: repeat a brief progress query with a stale pending item and a paused task; verify concise output, narrow evidence reconciliation, no unsolicited revival of paused work, and readable formatting.

## Optional time awareness

The assistant settings dialog has an independent **Time awareness** switch, default off. Save persists assistantTimeAwareness in local-profile app settings; cancel does not persist and resetting the role draft does not change the switch. The next assistant request receives a fresh device-clock snapshot: local date/time, weekday, IANA timezone, UTC offset and UTC instant. Runtime reuse detects changes to the switch. Prompt preparation refreshes time even when memory settings and directory are unchanged. Ordinary workers do not receive the additional block.

This is not the scheduler: it neither creates nor cancels reminders or registered tasks, and does not promise background execution. Disabling only stops additional time injection, not timestamps in existing messages or date memories. Device timezone is not necessarily the user's location (especially on cloud computers). Clock accuracy depends on the running device; the snapshot may become stale during long turns.

Verification: runtime tests cover opt-in isolation, changed-clock composition and configuration reuse; Host RPC test covers boolean persistence, invalid types and reopening the database. Isolated actual-component Electron tests with mocked settings cover default off, cancel, save on/off, reload and role-reset independence. Shared build and runtime/desktop typechecks pass. Full desktop/real-model acceptance remains pending; no automatic timer behavior is claimed.

## Compact assistant navigation

The sidebar assistant row owns a single anchored menu: Role and settings (user icon), Assistant memory (fingerprint), Tasks and reports (task-list icon). The ellipsis stays hidden at rest without changing layout; row hover/focus and an open menu reveal it. Clicking the assistant label still opens chat. The old transcript header controls and withdrawal button are not rendered; message-context withdrawal remains unchanged. Memory resolves the dedicated assistant session, never the selected project worker. Escape/outside click closes the menu; pending memory lookup results are ignored after dismissal.

## Shared central dialog shell

Role/settings, memory management and tasks/reports use CentralDialog for a shared portal, backdrop and centered responsive 900px layout. Each view retains its own state, close guards and content. Task management now blocks background chat interactions and traps keyboard focus; it no longer appears as a right-side floating panel. These daily assistant operations remain in the sidebar menu rather than global application settings. Role textarea minimum height is 280px.

Validation: desktop typecheck and focused menu/panel/withdrawal tests; isolated shared-shell layout checks with actual styles at 1200px and 520px viewport widths for all three dialog classes. This is not full desktop or real-data E2E acceptance.
