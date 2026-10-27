# Personal assistant role prompt

## Current ownership

- `packages/agent-runtime/src/assistant-prompt.ts`: built-in coordinator identity, conversational style, evidence reconciliation, paused-work handling, task and permission boundaries.
- `packages/agent-runtime/src/runtime.ts`: appends this role only for Host-authorized assistant coordinator sessions. Ordinary coding sessions do not receive it.
- `packages/agent-runtime/src/active-memory.ts`: assistant-specific memory guidance, layered on when memory is authorized.
- `crates/host-core/src/assistant_identity.rs`: persistent assistant identity and Host enforcement. This is not a user-editable persona card and must not be weakened by prompt customization.

## Editable role card

Open **Personal assistant > Role** in the assistant header. Edit tone, preferred name, background and working habits; Save persists only `assistantPersona` in the local profile's Host-owned app settings. Cancel discards edits. Restore default clears the draft and requires Save. Empty text uses the built-in role. The UI and Host enforce a maximum of 8000 UTF-16 code units.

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
