# ADR 0077: Add an interactive multi-question asktool

- Status: Accepted for implementation
- Date: 2026-08-12
- Deciders: AsterDesk core
- Related: E2E-123

## Context

The model needs a structured way to collect several user decisions without
turning them into chat prose or permission approvals. The user may answer one
question at a time, choose multiple options, provide custom text, skip a
question, or decline the complete prompt. An unanswered response still needs a
stable tool output so the model can distinguish it from a missing tool result.

## Decision

1. Add a built-in `asktool` to every operating mode. It emits a typed
   `asktool_request` event and pauses the runtime until the renderer resolves
   the request through `asterdesk/agent/askTool/resolve`.
2. The request carries an ordered array of question text, option labels, and an
   optional multi-select flag. The renderer always supplies a custom text-input
   option, regardless of the model's option list.
3. The renderer owns draft selection state and displays one question at a time.
   Skip and decline resolve to `null`; answer arrays carry selected labels and
   custom text. The card is mounted in the shared composer approval surface
   used by Plan and Goal approvals. There is no asktool timeout or expiry.
4. The runtime formats the resolved values as normal tool content: each line is
   `question：answer`, multiple questions use `\n---\n`, and null answers use an
   empty value after the separator.

## Consequences

- The model receives a deterministic, compact tool result rather than UI state.
- The interactive wait is outside host permission policy and cannot grant a
  workspace capability.
- The request is additive to the existing agent event envelope and does not
  require a protocol version bump.
- Aborting a turn completes the outstanding tool call with skipped values so a
  pending card cannot strand the runtime.


## Sidebar attention indicator (2026-10-31)

- Pending asktool requests are visible in the desktop sidebar even when another
  session is selected. A right-aligned, localized confirmation capsule replaces
  the running dot while either the ask queue or permission queue is nonempty.
- Opening the session does not clear pending interaction. Answer, skip, decline,
  cancellation and turn cleanup use the existing queue lifecycle; only an empty
  pending queue restores the ordinary status. Multiple asks retain the capsule.
- The capsule occupies the status dot's trailing guide (`right: 4px`), stays
  visible on hover/focus of the row, and shares the existing row renderer across
  pinned, project and temporary sessions. The assistant entry uses the same
  status resolver. No new durable state or permission grant is introduced.
- The capsule sits out of flow on the same 4px inset as the running dot, so it
  lands where the dot would have been rather than trailing the title, and the row
  reserves its width on the title so a long title ellipsizes before it. The row's
  24px actions slot keeps its position, so hovering reveals the session menu
  without shifting it; the capsule fades out for that moment (mirroring how the
  dot yields the edge) and returns when the pointer leaves, including when a
  blurred window keeps `:hover` latched. The status resolver returns a single
  value and prefers pending interaction, so the dot and the capsule never
  co-exist on one row.
