# ADR turn-process-and-thinking-display: Turn process and thinking presentation

- Status: Accepted
- Date: 2026-09-17
- Issues: #510, #461
- Amends: D071, [ADR 0242](0242-delta-only-streaming-updates.md)

## Context

A model can alternate reasoning, tool calls and progress text many times before
answering one user request. Separate activity groups leave those progress
messages at the same visual level as the answer. Some readers also need a
thinking indicator without rapidly changing reasoning text.

## Decision

Compact mode projects each assistant-turn entry into one process area and
its trailing answer. Thinking, tools and intermediate assistant text keep
their original order inside the process. A trailing assistant text stays
visible while streaming; if a later tool or thinking block follows, that text
belongs to the process. There is no semantic final-answer marker in UiMessage,
so the renderer does not guess intent from the wording. User/system messages
retain their existing turn boundaries. A completed compaction anchored to a
user message immediately followed by an assistant turn, or to the terminal tail
of the preceding turn followed by a user message and assistant turn, is inserted
at the start of that next assistant process. The row belongs to the turn triggered
by that user message and follows its duration disclosure. If no next assistant
turn exists, a terminal completed row remains standalone after its anchor. A
completed compaction anchored within a turn stays at its chronological position;
live marks also remain in their anchored process. This changes presentation only,
not checkpoint boundaries or persisted anchors.

Within a single response, validated ordered display metadata preserves opening
and intermediate text around hosted-search rows inside the process. Completed
turns fold that prose together with tools, leaving only the trailing answer;
expanding restores the original block order. See
[Ordered assistant display blocks](ordered-assistant-display-blocks.md).
Rows without recoverable order retain the legacy projection described above.

Detailed mode does not wrap a process: thinking, tools and intermediate
assistant text stay in transcript order beside the answer. Compact mode starts
completed process areas collapsed. Manual disclosure choices survive
streaming and completion. Search navigation opens the containing process.
Tool failures open an unclaimed active process so the invocation error stays
visible even in compact mode; that does not mark the whole turn as failed.
Trailing assistant errors and stopped partial answers stay outside the process.
When reconnect recovery closes a partial answer before steering and resumed
work, that earlier failed/aborted text stays at its chronological process
position and remains visible even in a collapsed settled process. Failure
status alone must never extract an earlier message into the trailing answer
lane. Runtime waiting indicators belong after the entire turn, including its
trailing answer and steering messages, not inside the earlier process disclosure.
An inactive or empty phase reserves no additional tail row.
Tool/delegation detail controls, permission cards, and transcript actions retain
their existing behavior.

Settings → AI → Defaults exposes `showThinking`, a boolean AppSettings field
(absent reads as off). Reasoning is never a block of its own beside the prose:
it always belongs to the activity group whose calls it explains, as a row
between them (thought, call, thought, call). `showThinking` therefore only
decides whether those rows are kept. Off renders the group's calls alone; on
renders the reasoning interleaved, each run expandable in place. Changing the
setting updates mounted history immediately.

The legacy `thinkingDisplayMode` (`detailed | compact`) field is retained for
stored settings compatibility but no longer selects a projection: every turn
groups its process, and reasoning placement is governed by `showThinking`.

The field uses the existing host-owned settings JSON; no database migration or
schema/protocol version change is required. It does not alter provider thinking
levels, runtime/model context, stored reasoning, export, permissions, or copy
payloads. Process durations use message/tool timestamps and recorded durations;
a live UI clock adds no persisted fields. Step counts include rendered thinking,
tool and intermediate-text items and omit reasoning the setting hides once it
has settled; a still-live thought keeps its step so the clock does not lose a
suffix at the moment the answer starts.

## Consequences

- Completed turns have one process disclosure plus the visible answer.
- Reasoning lives inside that disclosure, never at prose level.
- Unchanged activity groups keep their memoized boundary during text deltas;
  the process wrapper does not move execution or persistence into the renderer.
- This groups loaded transcript entries; it does not reconstruct history that
  has not been loaded or join turns across compaction boundaries.

## Validation

`turn-process.test.mjs` covers projection, timing, partial/error answers and
legacy settings. `reconnect-order.test.mjs` exercises production projection and
React SSR for reconnect partials, steering, resumed tools, waiting indicators,
and completed/collapsed turns. `test:e2e:transcript` exercises real React/Chromium disclosure,
streaming, search, mode selection, mounted-history updates and the existing
100-group render boundary. `test:e2e:transcript-disclosure` retains the scroll
anchor gate; `test:e2e:theme-surfaces` checks the surrounding theme controls.
See E2E-CHAT-turn-process-and-thinking-display.
