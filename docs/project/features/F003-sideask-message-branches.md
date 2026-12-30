# F003: SideAsk Message Branches

Status: **Review**
Branch: `release/0.16.0`
Depends on: F001 asynchronous context compaction and the existing session fork API

## Goal

Allow a user to ask a follow-up question about a settled assistant response
without adding that question to the original conversation. The SideAsk uses a
message-anchored session fork, so the parent transcript and its future context
remain unchanged while the new branch can continue independently.

## First slice

- Add a SideAsk action to the assistant response context menu.
- Add a one-click SideAsk action beside the response toolbar.
- Create a child session anchored at the selected assistant message.
- Label the child session as a SideAsk branch.
- Focus the SideAsk composer so the user can type the question.
- Reuse the existing fork persistence and tail isolation guarantees.

## Second slice

- Persist a renderer-owned relation from each SideAsk child to its source
  session and assistant message.
- Show a compact SideAsk marker in the sidebar with the source title as its
  accessible label.
- Add a session-menu action that returns to the original conversation.
- Return through the transcript reader and position the source assistant
  message when the original conversation is opened.
- Keep the relation in sidebar preferences so it survives renderer restarts;
  the host session format is unchanged for now.

## Third slice (historical one-shot presentation)

- Open SideAsk from a shell-level button on the right edge of the left sidebar;
  the panel no longer inherits the assistant message row's geometry.
- Submit the entered question as a user message in the isolated child branch;
  the original conversation stays unchanged.
- The child is created with `session/fork` at the source assistant message;
  the host copies the complete ancestor branch, so the SideAsk request reuses
  the original conversation prefix and adds only one new user turn.
- Hide SideAsk children from the ordinary left session list.
- Show right-side markers aligned with their source assistant messages; clicking
  a marker opens the saved question card in the shell panel.
- Search the SideAsk history by question or branch title without leaving the
  source conversation.
- Clicking a right-side marker first centers the originating message, applies a
  selected state to that row, and shows only the SideAsk question and reply.
- When text is selected in the source reply, the send path injects a focused
  explanation instruction and keeps the user's short question separate from
  the internal prompt.

## Adjacent workspace

The continuous, independently controlled work panel tab supersedes the historical
floating card above. It shares panel sizing and controls, retains drafts when
switching tabs, and restores each parent session's own target. See [SideAsk workspace](../../spec/04-ux/08-component-spec.md#_7-5b-sideask-workspace)
for completed-turn snapshots, concurrent parent/child execution, model/thinking
selection, history reopening and non-destructive pane closure.

New SideAsk messages are ordinary branch questions: selected text remains source
metadata and no explanation instruction is prepended. The historical one-shot
selection wrapper above no longer applies; existing messages are not rewritten.
Use a compact conversation header, one-line source reference and the shared
composer pickers. Open saved-question search in a modal dialog rather than an
inline list above the transcript.

## Deferred

- Provider cache reuse measurements for anchored branches.

## Acceptance checklist

- [x] A settled assistant response exposes a SideAsk menu action.
- [x] A settled assistant response exposes a one-click SideAsk toolbar action.
- [x] SideAsk creates a child from the selected message instead of mutating the parent.
- [x] The child title identifies it as a SideAsk branch.
- [x] The SideAsk panel composer receives focus before branch creation.
- [x] Existing fork/session tests remain valid.
- [x] The sidebar keeps the SideAsk source relation across renderer restarts.
- [x] A SideAsk session offers a return-to-source action.
- [x] Returning to the source positions the originating assistant message.
- [x] SideAsk opens a floating input card and only creates a branch on send.
- [x] The SideAsk question is submitted as a user message in the child branch.
- [x] A SideAsk child keeps the full ancestor transcript through the selected
  assistant message; it is not a reply-only context reconstruction.
- [x] SideAsk children stay out of the ordinary left session list.
- [x] The parent transcript shows right-side SideAsk markers and a question card.
- [x] The shell SideAsk panel searches existing questions without navigating away.
- [ ] Manual native-window test with a real model request.
- [ ] Add a message-level backlink and SideAsk search after the first two slices are verified.
