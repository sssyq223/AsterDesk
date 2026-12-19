# Changelog

## Unreleased

- Default team questions to complementary member discussion, align the team
  overview, and show Leader waiting/typing/reconnect status with real streamed
  member output previews while retaining full conversations.

- Support repeated parallel team phases with task execution IDs, independent
  status/timing/steps, explicit dependency handoffs and retained plan history.
  Add canvas zoom, background dragging and Fit to window.

- Show one team progress card per dispatch round, with a team plan canvas and
  recorded handoffs in the work panel. Switch to streaming full member
  conversations with older history, elapsed time, steps and tool details.


- Fix duplicate team Leader wakes by grouping task reports and completion
  receipts through Host-recorded handoffs, and stop reverse completion
  callbacks from a Leader summary to its reporting member.

- Publish a versioned shared team plan through SessionTask. Validate member IDs
  and dependencies, retry notifications safely and pass project-relative
  artifact references between tasks without changing file permissions.

- Coalesce team completion wakes by the Leader source turn. Wait for outstanding
  member work, retain original results and end coordination loops after a
  wait or denied tool approval instead of polling or sending reminders.

- Keep team questions and replies in the standard transcript across session
  switches. Address members from the composer, see delivery status and open
  read-only member and nested Task traces from the work panel. Include the
  Leader or use @all to request a summary. Team members retain the original
  question and their role while reading files. The Leader waits for requested
  reviews before using native file edits. Completed SessionTask waits send
  the model one copy of each matching report and keep the full tool trace.

- Choose independent review per assistant task. New tasks default to a single
  worker and wait for your acceptance after the result arrives. Existing
  authorizations retain their original review step.

- Reopen ordinary projects, chats and settings in the assistant build after
  using team preview v29 or v30. Team conversations stay in the preview and
  the assistant leaves the database version unchanged.

- Switch between Tasks, Reports, Reminders and Settings without losing task
  drafts. The assistant composer hides the project worktree control.
- Clarify missing task details with question cards before approving work.
  Review, edit and delete active global memories in the assistant profile.
- Add opt-in asynchronous personal-preference review for the personal assistant.
  After 60 seconds of idle time, a separate no-tools model call can propose
  up to two evidence-backed memory candidates. Nothing is saved as confirmed
  profile memory until the user approves it. Worker conversations are excluded.

- Ordinary chats now look up active memories on demand. The personal assistant
  still receives a recent memory directory when its memory is enabled.
- Add the opt-in Tab Prediction plugin and permission-gated composer suggestions.
  After a completed reply, an empty composer can show a suggested next message;
  Tab accepts it into the draft and Escape dismisses it. Predictions use bounded
  visible conversation excerpts and can use a separately configured model.
- Keep historical processes folded during manual context compaction and retain
  one continuous elapsed indicator at the transcript tail.

- Copy individual Markdown tables or download safe CSV files, expand tables for
  reading, export Mermaid diagrams as standalone SVG, and copy selected formulas
  as TeX while preserving surrounding text.

- Add opt-in OpenAI Fast mode: allow it per model, toggle `/fast` per session,
  and show the active priority tier in Composer with pricing/usage guidance.

- Search and open installed local applications from the global launcher, with
  pins, recent successful launches and the existing plugin search shortcuts.

- Add a per-tab mute control to the bundled browser, retaining audio choices
  across navigation and tab switches with isolated chrome authorization.

- Add opt-in Base64 request and response bodies to plugin HTTP, preserving text
  callers and credential isolation with bounded binary allocation.

- Isolate plugin HTTP requests from host browser credentials and cache, preserving
  explicitly supplied cookies. Add redirect control, streamed response limits,
  effective URLs, and credential-safe redirect handling.

- Restore retained browser pages without refresh after returning from a
  conversation whose work panel is closed.

- Show legacy Pi conversation history with stable search anchors while keeping
  the source file read-only, and translate native-session continuation notices.

- Default sidebar projects to folder rows with their conversations collapsed,
  while preserving saved disclosure choices and explicit import reveals.

- Allow plugins to opt into an isolated custom Settings window while preserving
  generated settings for existing plugins and failed custom-page launches.

- Refresh paired LAN devices on connection changes and keep the device list
  compact, with pairing time immediately left of the rightmost Revoke action.

- Keep paired LAN devices authorized when generating a new invitation. Add a
  single-use six-digit code for Safari and Home Screen pairing without scanning.
- Bound and cancel stalled mobile HTTP sends, batch streaming transcript paints,
  and discard stale scroll callbacks after switching conversations.
- Keep mobile Settings controls scrollable when browser chrome reduces height.
- Show the first mobile message while its conversation is being created and
  reduce transcript rendering work before sending messages.

## 0.18.0 — 2026-12-07

- Harden queued-message persistence with atomic outbox writes and recovery from corrupt outbox data.
- Shut down in order, clean up scratch files, and retire parent and child sessions together.
- Preview HTML files and keep very large messages responsive while retaining raw-content copying.
- Recover the renderer more reliably and stabilize transcript following.
- Share asynchronous compaction and context accounting with subagents, preserving context checkpoints.
- Restore provider-native conversation replay after restart and normalize tool identities to prevent duplicate replay.
- Align plugin IDs and commands, and keep plugin session-read access durably scoped.
- Retry an initial host handshake timeout once without creating an unbounded retry loop.

Scheduling remains deferred to the personal assistant; this release adds no
background auto-wake. No manual data migration is required.

- Add Settings > Notifications with system sound, a custom local audio file,
  or None. Imported sounds support preview and survive moving the original file.

- Batch independent reads and searches through the Agent's isolated `exec`
  tool, with parallel calls, per-read outcomes and timings, bounded output,
  and cancellation that waits for cleanup. Root Agent reads/searches use this
  entry point exclusively. Script rows show source, output and nested calls;
  external reads share one invocation-only approval, while Full access stays
  automatic across scripts.

- Improve Windows notification header artwork with a tightly framed PNG and
  explicit native identity registration, keeping window/taskbar icons unchanged
  and retaining header-only notification layout.

- Clear Windows taskbar attention when returning to AsterDesk without consuming
  other conversations’ unread records. Retire permission, question and plan
  notification banners when their request is answered or viewed, preventing
  stale approval reminders and repeated alerts.

- Restore Windows taskbar unread numbers in neutral black, including the `99+`
  cap, and acknowledge the loaded conversation when its window regains focus,
  without requiring another sidebar click. Notifications use a concise
  conversation title and header-only application branding; audio follows the application notification sound preference (system by default).

- Copy conversation links from the sidebar and paste them as readable title
  chips. Sent references open the original conversation, and agents can read
  its history through the existing file-permission flow without guessing the
  application data directory.

Published release notes remain in `packages/shared/src/changelog.ts` and its
shipped-locale catalogs.
