# Changelog

## Unreleased

- Dock reminders and work overview beside assistant chat, with reminder creation
  and work filters. Move proactive chat into assistant settings and separate
  cleared and retained data in restart confirmation.

- Add safe fine-grained idle-check validation diagnostics for truncated/nonfinal
  completions, JSON syntax/schema and response-envelope failures. Preserve the
  top-level error and strict output contract; expose only canonical reason enums,
  normalized stop/end-turn metadata and text length in local failure details.
  Legacy failures remain generic; no response bodies, parser snippets, reasoning,
  automatic retries or additional provider calls are introduced.
- Fix personal-assistant idle replies being persisted and marked sent while the
  renderer discarded their live delivery event. Accept complete `assistant-wake:`
  messages in the existing session-scoped, deduplicated delivery path without
  triggering notifications, sounds or another model request.
- Personal assistant: replace model-scheduled wakes with program-owned idle chat,
  default off with a new native `idle-v1` paid opt-in; old consent is not inherited.
  Defaults are 45-minute idle and 120-minute checks, configurable within integer
  bounds 5..720 and 5..1440 minutes. Each trusted owner input allows at most two
  paid starts; silence, errors and started aborts consume, busy skips are free.
  A visible reply waits for the owner; automatic checks remain limited to four
  starts per local day during 08:00 inclusive to 22:00 exclusive. New input does
  not reset cooldown/day usage or manual pause; a new day cannot revive exhaustion.
  Confirmed native Run now needs no appointment and bypasses the automatic clock,
  hours/day quota, not safety/cycle gates; it counts cycle/cooldown, not daily quota.
  Pause/off aborts checks; enable/resume/settings/restart/system resume rearm full
  idle without paid replay. `pending` stays null; model scheduling and successors
  are retired. Restricted generation returns only text or silence with bounded
  read-only task/reminder data. Host receipt/history/idle/identity fences and
  message deduplication guard publication, retaining accounting for discarded work.
  Cancel legacy nonterminal wakes while preserving history; no SQLite migration.
  Explicit reminders, including cross-day alerts, retain existing authorization
  and need no extra confirmation while idle chat is paused/off. Model-created or
  retimed alerts still require current trusted request evidence. Execution tool
  rows retain on-demand arguments and actual receipts, distinguishing reads and
  refusals from successful registrations. This is an isolated candidate, not
  a stable release or live-provider acceptance.
  Failed checks now retain safe phase/request/category/HTTP diagnostics and expose
  localized expandable details. Raw provider prose, bodies, headers and reasoning
  are never persisted or displayed. Refresh/restart does not replay paid failures;
  a new attempt clears old details and session changes prevent stale disclosure.
  Local HTTP fixtures cover batch/split read-tool follow-ups and rejected requests;
  the historical provider failure's cause remains unknown, not a claimed fix.

- Plugin and expert-private MCP configuration now rejects protected environment
  overrides, all `Object.prototype` own-property names plus `prototype` as
  record/reference keys (case-insensitive), invalid or inherited settings
  references, NUL in env/headers, and CR/LF in headers. Stdio commands/args reject
  NUL and CR/LF; URLs reject NUL, parsed credentials, and empty `@` userinfo.
  Checks run before process or network access. Invalid declarations fail
  validation; invalid settings skip the affected server.
  Plugin authors should use safe explicit env entries and own primitive settings,
  then reload. User-configured trusted MCP and permission/egress rules are unchanged.
- The Plugin SDK adds an optional env/headers mode to `resolveMcpRefs` and exports
  `PLUGIN_FS_LIST_MAX_ENTRIES = 1000`; existing two-argument calls remain supported
  and filesystem listing behavior is unchanged.

- Plugin panel interactions can reveal and focus the main window after a
  successful explicit session open. Background plugin and MCP calls remain
  focus-neutral; existing permissions and navigation behavior are preserved.
- Plugin model-context hooks now accept synchronous results in the public SDK,
  matching the existing runtime while retaining asynchronous support.

- Executable experts can read, write and delete session-private logical UTF-8
  state files with Host acknowledgement and flush support. Existing quotas,
  binding authorization and KV state remain intact; no database migration is needed.
- Private JavaScript expert tools can return objects and other serializable values;
  results normalize to text without changing string results, error/cancellation
  behavior or the existing 1 MiB UTF-8 output limit.

- Context-budget warnings stay in the live request history until the next
  checkpoint, preserving cached prefixes across following tool requests.
  Optional diagnostics distinguish system appends, message edits/moves and
  changes to request settings without logging private contents.

- Main and child agents preserve complete ordinary request history and wait
  for pending compaction at the safe context boundary. Checkpoint installation
  preserves unsummarized live reasoning/tool tails; obsolete trimming state no
  longer carries across checkpoints. Formal context recovery remains active.

- Ordinary Responses requests preserve earlier conversation input when new
  directory rules are discovered, avoiding unnecessary prompt-cache resets.
  Rule review and execution permissions remain required.



- Persist untrusted natural-follow-up candidate proposals and idempotent result receipts in the same transaction as bounded input checkpoints; validate source quotes and current consent before consumption, without enabling extraction or sending.

- Persist epoch-fenced personal-assistant idle input cursors with atomic trusted-input registration, a ten-minute Host-time deadline, restart reconciliation, and bounded private batch discovery; no extraction or proactive sending is enabled.

- Add a private Host-only, default-off natural follow-up authorization foundation with persistent consent revisions, source watermarks, stale-request fencing and atomic revocation on history edits. No extraction or sending is enabled.

- Persist trusted direct owner-input source receipts separately from chat messages as a foundation for future opt-in natural follow-ups; plugin, automated and historical inputs are not attributed to the owner. This does not enable proactive messages or extraction.
- Skip a delivered personal assistant reminder on desktop or phone without recording a check-in or stopping future reminders and their authorized follow-ups.
- Reopening an in-progress recurring assistant task no longer shows the previous run’s result in the task or a new progress report.
- The personal assistant can now check earlier recurring task results after rescheduling or restarting. Deleted or changed results are marked unavailable rather than inferred from a notification.
- Assistant tasks now wait for a result summary instead of reporting completion or scheduling the next occurrence when a worker finishes without one.

- Personal Assistant: manage recurring goals by stable series identity on desktop and phone, with independent occurrence message IDs, current/next items and completed/skipped/unconfirmed counts from retained authoritative records, not lifetime history. Edit or stop the schedule separately from stopping follow-ups; existing plans stay off by default and schedule edits/cancellation revoke future-series consent without ending manual occurrence windows.
- Reminder follow-ups support configurable one/two-round timing, defaulting to 30/110 minutes with a 120-minute cutoff; windows crossing desktop-local midnight are not started. Changing series settings ends old grant-linked windows and applies only to future deliveries. Desktop shows the scheduler time zone and timing preview; older Hosts retain basic actions without receiving unsupported settings. Host schema 42 adds request settings with migration backups and team-preview v29/v30 compatibility; scheduling remains JSON.

- Personal assistant: keep recurring reminders distinct across restarts and prevent a cancelled successor from returning after history pruning.
- Personal assistant: recover interrupted follow-up chat messages within their time window without repeating system alerts or restoring deleted deliveries.

- Personal assistant: opt into up to two follow-ups for a single delivered reminder. Defer, stop or check off from desktop or mobile without changing future recurrences.

- Personal assistant: desktop reminder cards, the reminder popover and paired mobile clients now share confirmed check-ins for retained deliveries. Stale edits reload the latest state instead of overwriting another device.

- Temporary expert lookup failures no longer add a graduation-cap button or
  expert error notice to ordinary chats. Existing expert choices and known
  bound-session errors retain their retry controls.

- The context inspector now separates last-request cache hit rate from the
  token-weighted parent-agent turn rate, including requests before compaction.
  Cache writes count as uncached input; incomplete turn/cache data stays
  unavailable. Request totals are labeled separately from context occupancy.

- Tool and activity metadata use a softer neutral gray (#767676 in light mode,
  #9a9a9a in dark mode) on desktop and remote web, without changing secondary
  copy in Settings, assistant personas, or Memory Manager.

- Pasting an image in the desktop composer now replaces selected text and
  leaves the caret at the start of the selection without interrupting later typing.
  Snapshot-based file imports and large-text pastes keep input locked until all
  overlapping attachment saves finish. Mixed image/file pastes persist every
  attachment even before the editor commits its optimistic inline tokens.

- Tool calls paused for project-rule review now show a neutral notice explaining
  that the operation has not run and the agent needs to read the rules first.

- Plugins can follow authorized active sessions and live turns; experts gain SDK helpers, state key listing and guarded workspace reads without changing existing bindings.

- Agents now use one execution workflow without a Safe/Fast selector. Existing
  profiles keep working; editing uses Edit, and file reads and searches use
  read-only exec. The OpenAI /fast priority option remains independent.

- Multiple failed edits to one file in a single assistant reply now count
  once. Each agent gets one chance to correct a text mismatch before it
  counts toward the three-failure limit.

- Plugins can open or focus their own work panel tabs in the current local
  conversation without reloading a live view or losing unsaved edits.

- Open the read-only session overview from the mobile chat header on LAN or
  encrypted Relay. Refresh to see the project branch, recent session file
  changes and checklist progress without exposing native paths.

- Plugins can add sidebar entries that open full pages in the center. Use
  Back and Forward to switch pages or click the active entry again to go
  back. Your conversation and work panel tabs stay in place.

- The built-in Browser now supports sign-in popups on sites that use OAuth
  and allow embedded sign-in. Keep the tab visible until sign-in finishes.
  Ordinary external links still open in your system browser.

- In the built-in Browser, choose **Select an element** and click a page
  element to add its HTML as a removable file card to your chat draft.
  Existing text and attachments stay in place. Nothing is sent automatically.
  Press Esc to cancel.

- Plugin providers can show localized categories and descriptions and declare
  model thinking levels and adapter options. Binary fetches report the content
  type and byte count. The SDK types preview timestamps and model context results.

- Worktree Display is now a bundled plugin enabled by default. Disable it
  in Plugins to hide the composer chip without hiding live file changes.

- Agent subagents can batch authorized native reads in `exec`. Each
  read keeps the subagent's permissions and path checks.

- Sidebar project and standalone histories show every root conversation without
  Load more pagination, while preserving collaboration grouping and disclosure.

- TaskList now shows running subagents by default. Request specific tasks
  with `delegationIds` or include past work with `includeHistory: true`.

- Add workspace identity guards to plugin filesystem listing/preview and expose
  persisted remote workspace metadata, with read-only remote plugin file access
  over the existing paired-host connection.

- With assistant memory and cross-project reading enabled, the primary
  assistant uses its configured model to refresh Current focus and Recent
  activity after midnight on days with eligible Worker notes. Dated versions
  appear in profile history. The assistant reads them on demand.

- Plugin compatibility: support `net.fetch.maxResponseBytes` alongside `maxBytes`
  (the stricter supplied limit wins), expose `appearance.fontScale` alongside
  `typography.fontScale`, and declare the existing `onModelContext` module hook.
- Plugins can query the selected local session's scratch directory, preview
  authorized HTML files in the embedded Browser, and reveal the calling
  conversation's existing Browser without navigating or reloading it.
- Compaction summaries now open in a wider reader with heading navigation,
  an exact Markdown-source view, readable long paths and locally scrolling
  tables/code. Narrow layouts keep the outline and content within the viewport.
- Granted `net.anyHost` now consistently lifts plugin domain allowlists for
  HTTP, WebSocket, remote MCP and embedded views without bypassing operation
  permissions, protocol validation or cloud metadata protections.
- Expert checks now run before Plan/Goal proposal submission and Goal completion,
  with same-turn revision, durable confirmation and checks-only Plan/Goal leases.
  Existing user approval, private-resource permissions and completion audits remain unchanged.
- Plan and Goal tasks retain their place after Stop, failure or restart. Continue
  resumes approved work with a fresh execution attempt and unchanged safeguards;
  Cancel releases the task. Existing tasks and history are preserved, while normal
  Agent chat and background delegates keep their existing behavior.
- Ask beside the main conversation in a shared work panel tab, with continuous
  follow-ups and independent model, thinking and Send/Stop controls. Reopening
  history stays beside the parent; hiding the pane does not stop its task.
  SideAsk snapshots a completed turn and can start while a later parent turn
  runs; the active turn is never a valid snapshot boundary.
- SideAsk input cards now share the main composer typography, focus shadow,
  growing editor, compact footer and icon Send/Stop controls while preserving
  branch-only draft, submission and cancellation.
- Keep the SideAsk composer inside a resized work panel and wrap toolbar controls
  instead of clipping the input. Add child-owned Agent/Plan/Goal mode, context
  usage and file/image attachment controls without changing the parent draft.
- SideAsk now sends the original branch question without a hidden explanation
  prefix. Its compact conversation header, one-line source reference, shared
  composer pickers and modal history search leave more room for the conversation.

- Subagent results distinguish final reports, partial work and diagnostics.
  Failed runs preserve usable answer text, while empty successful runs report
  a no-report failure. Task summaries keep these grades across history reloads.
- Ask before retrying a subagent chain after three consecutive identical diagnostic
  failures. Approval is one-shot; skipped, cancelled or expired questions never
  launch a retry. Background report delivery remains uncapped.
- Change model or thinking level during a running conversation. The saved choice
  applies at the next normal model request without interrupting the current
  response, tools or retries. Delivery status distinguishes queued, failed and
  uncertain switches; existing subagents keep their own models.

- Everyday browsing now favors the built-in browser, including hover, keyboard
  shortcuts and link downloads. Agents can track and cancel a download while
  you choose where to save it. Playwright guidance focuses on automated tests
  and network interception.

- Local Agent experts can review an answer before delivery, request a revision,
  block it or ask for a decision in the composer. Rejected drafts stay out of
  chat history. Interrupted confirmations never count as approval.

- Session experts can declare role-scoped private tools, Skills and MCP access
  for local Task delegates. Local roles use fresh turn-owned grants; ordinary
  background agents keep their existing lifecycle and never inherit these grants.

- Session experts can now load private Skills and MCP tools without a JavaScript
  entry. Resources are isolated to their local primary Agent turn, reauthorized
  on access and closed on completion, Stop or revocation; MCP calls retain host
  approval and trusted settings stay outside the model and renderer.

- Keep background subagent cards consistent with their details after the main
  turn finishes or is stopped. Cards stay running until the child actually
  completes, fails, or is explicitly stopped.

- Browser coordinate gestures now travel smoothly from the previous visible
  position before clicking or scrolling. Distance-based timing keeps input
  and cursor movement together and skips missed frames to reduce delays.
  Interrupted travel stops before pressing. Held drags retain their timing.

- Plugins can declare versioned session experts for separate approval. The
  host preserves each binding and private state across restarts and forks.
  Choose an approved expert beside New Chat on desktop. Executable experts
  run per session, separate from resident plugins, with permission-checked
  private tools and persistent state. Idle processes retire after five minutes.
  Sessions keep their version and remain readable if the expert becomes unavailable.

- On a paired LAN phone, open the same chat on desktop with Tab Prediction
  enabled. Tap a suggestion or press Tab to fill the draft. Use Settings →
  Appearance to choose Aurora, Winter Glass or follow the desktop theme.

- Wallpaper Engine remembers the selected wallpaper and imports local images
  and folders. The optional Wallpaper Glass theme adds separate transparency
  and blur controls for the sidebar and composer and requires `ui.theme`.

- Subagents can keep running after the main turn ends. Finished reports are
  delivered automatically when the session is idle, injected into the current
  turn while it is busy, and held after a manual Stop until your next message.
  A new `TaskSend` tool lets the main agent send guidance to a running subagent.

- The sidebar now loads project and standalone history ten root chats at a
  time. With the updated session orchestrator enabled, existing local worker
  chats group under their creator. Selecting a chat reveals its page and
  parents, and collapsed families surface failures and permission requests.

- Browser and BrowserREPL can list the current conversation's tabs and select
  a loaded target by tabId without a manual toolbar handoff. Selection preserves
  the live page and stays independent of visible-tab switches; cross-session,
  unloaded and closed targets fail without automatic reload or replacement.

- Improve Browser and BrowserREPL discovery hints for proactive selection of
  retained multi-step workflows and coordinate mouse operations while keeping
  single-step browsing on Browser.

- Keep the browser AI-control indicator and page cursor stable between browser
  calls in the same Agent turn; clear them at turn end, stop or page close
  without retaining input authority. Repeated browser-tab presentation no longer
  supersedes the first navigation while its guest is attaching.

- Browser and BrowserREPL support viewport move, click, drag and wheel gestures
  with a visible in-page cursor, without moving the system pointer. When the
  composer owns focus, eligible webviews use explicitly untrusted DOM gestures
  instead of redirecting native input or interrupting typing.
- Root desktop Agent conversations can discover BrowserREPL for dependent browser
  steps with persistent JavaScript bindings and functions. Each action keeps
  existing Browser permissions; reset clears JavaScript without closing tabs.
  Stop, timeout and runtime cleanup discard state, not already dispatched actions.

- Aligned mobile Personal Assistant Profile view with desktop's versioned
  five-chapter Personal Profile Document (`profileHistory` / `profileDocument` /
  `profileSave`), with version browsing, read-only historical inspection,
  multi-chapter editing, and a sibling Global Memories tab.
- Completed mobile Personal Assistant settings, memory transparency, and live
  sync: added the Assistant Settings page (name, profile card, time awareness,
  dedicated model/thinking, and permission mode with explicit auto consent),
  in-chat turn memory tags with view/undo/restore, and real-time `host.changed`
  push refreshes for assistant tasks, reminders, and chat cards.
- Aligned high-frequency mobile Personal Assistant features with desktop:
  recurring reminder creation/editing (daily, weekly with weekday selection,
  monthly) and failed-reminder retry; scheduled dispatch and candidate-session
  selection on proposals plus `run_now`, `reschedule`, and candidate-session
  resume on managed tasks; and in-chat reminder snooze/check-in actions and
  confirmation quick-reply chips.
- Polished the mobile web composer and session options: scaled down the
  composer upload button, context ring, model chip, and send button; added
  inline thumbnail previews for pending image attachments; enabled keyboard
  navigation (`ArrowUp`/`ArrowDown`/`Tab`/`Enter`/`Escape`) in the `/` slash
  command menu; and added a Copy Session Link action to the mobile `···` sheet.
- Fixed manual `/compact` triggered from mobile showing live compaction
  progress on desktop as well, and prevented stale failed compaction status
  snapshots from temporarily relabeling mobile manual compaction as a working
  turn.
- Fixed mobile streaming reconnect and session reattach dropping deltas emitted
  between `session/attach` and `events/subscribe`, and preserved the live
  thinking step count across full page reloads as well as session switches.
- Synchronized session model, thinking-level and metadata changes between
  desktop and mobile LAN/Relay clients in both directions.
- Questions stay answerable on mobile while the desktop is waiting, including
  after reconnect. Approval cards use the original Host deadline. Expired
  approvals yield to queued requests and can be dismissed when none remain.
- Aligned `UpdateProgress` step counting across desktop, mobile live metrics
  and Rust host-core history summaries.
- Plugins may request the independent high-risk `agent.modelContext` permission
  to contribute bounded, marked untrusted context to managed desktop turns.
  Hooks receive identifiers only; retries reuse a revocation-aware snapshot and
  no contribution is written to chat history or supplied to subagents.

- Desktop script rows summarize tool counts and fold individual call details.
  Shell rows open directly on output; copy the original command from the header.
  Other desktop tool rows put results first and fold supplemental details and inputs.
- Desktop shows a rolling line count while the assistant drafts file writes and
  edits. Successful tools still show the actual additions and deletions.
- Local conversations retain versions of tool writes and explicitly delivered
  files. Plugins need new approvals to list or locate them, and an additional
  grant to preview or save a copy. Schema v35 backs up v34 before migration.
- Plugins can request `session.autoTitle` to name new local conversations in
  their activation scope using up to 1,000 characters of the first prompt and
  500 of the first reply. Existing and manually saved titles are protected.
  Schema v34 preserves old names and creates a backup before upgrading v33.
- Plugins can request `projects.read` to list project names, IDs and folder
  paths within their activation scope without opening a workspace. Existing
  permissions do not grant access to the project list.
- Globally enabled plugins can now request separate approval to read conversation
  history, edit titles and messages, or delete conversations and messages across
  projects. Existing permissions stay unchanged. Edits wait for idle sessions;
  the open conversation refreshes automatically.

- Avoid repainting hidden session rows when opening a mobile chat and reuse
  the history index for deferred context usage on long sessions.
- Keep truncated titles visible when hovering or focusing the mobile session list.
- Mobile user messages show copied session links as tappable titles instead
  of exposing the encoded URL.

- Mobile opens active conversations without an intermediate working state
  and keeps settled turns in place while loading earlier steps. In LAN mode,
  locally queued images retain small previews across same-tab reloads.

- Type a matching value in the global launcher to find a plugin panel, then
  press Enter or click to open it with that text. Only the panel you choose
  receives the text. The launcher never saves it in history or pins.

- In a local desktop chat, select text in a message and right-click to send
  it to a work panel view that accepts selections. Only the view you choose
  receives the excerpt and chat ID. It gets no access to the rest of the chat.

- Plugins can now keep work panel inputs and scroll positions separate by
  project or conversation. Existing views stay shared by default. This does
  not change plugin storage or require new permissions.

- Plugins with `composer.suggest` can offer up to three alternatives in an
  empty visible composer. Switch with Up/Down or the arrow buttons, use Tab
  to fill the draft without sending, or dismiss the group with Escape.
- Plugins can keep the selected suggestion when you switch chats in the same
  project and offer navigation and refresh buttons without extra permissions.
  These suggestions stay in memory for up to 64 chats and clear on reload.

- Process plugins can query app and network features. The optional
  `session.observe` grant adds project-scoped turn-start and direct
  user-message save notifications (IDs only).

- Themes can size composer decorations using the current fraction of the
  context window in use, without reading the conversation.

- Plugins can now offer explicit, undoable draft rewrites in local chats.
  Granting suggestions alone does not let a plugin read the draft.

- Plugins can show session-specific progress, lists and actions in native
  context cards with a separate permission. No page scripts are needed.

- Plugins can add host-rendered buttons, menus, text and badges to chat
  actions and the composer without running plugin code in the chat page.

- Unsent text now survives a restart in each chat. Home drafts and attachments
  stay in memory. Clearing the text reveals the chat's saved Tab prediction
  once authorized, without another model request.

- Tab Prediction now uses the active model and its effective context, including
  tool results, instead of six short excerpts. Re-enable session-context
  predictions in plugin settings; old model and thinking overrides are ignored.
  Confidence scores are diagnostic only and do not filter suggestions.
  An extension that leaves the model request untouched no longer suppresses
  Tab predictions in unrelated chats.
  Switching chats during a reply or prediction now saves the result for the
  original chat without replacing the active chat's suggestion.
  Suggestions stay with each session across restarts and image pastes until
  you accept or dismiss them, start another turn or disable predictions.
  Typing hides the suggestion, even if it arrives mid-edit. Erasing all text
  reveals it without another model request.

- Edit profile chapters directly from their preview with a double-click. Save
  with Enter or by clicking outside, use Shift+Enter for newlines and Esc to cancel,
  without a floating action bar or unnecessary versions for unchanged text.

- Edit the personal profile as one five-chapter document from its header. Retain
  immutable history: compaction advances the major version and manual saves
  advance the minor version, with atomic writes and stale-editor protection.
- Save evidence-checked personal/work background facts directly during assistant
  compaction, retaining automatic provenance and confirmation for other global
  facts/decisions. Keep profile prose brief and move source metadata into one
  default-closed document footer while preserving access to source records.

- Personal-assistant profile synthesis now combines original conversation with a
  bounded, authorized Host snapshot of the existing profile and project/daily
  records. Five-chapter synthesis precedes candidate admission; aggregate
  diagnostics distinguish draft coverage, validation loss and write quotas.
  Project records can support session dynamics only, never personal background or
  global preferences; stale/revoked evidence is rechecked by Host.
- Route `current_focus` and `recent_activity` facts to session scope even when a
  model draft labels them global, keeping current discussions visible without
  bypassing evidence checks or creating confirmation-only biography records.
  Restrict separate open items to explicitly requested unresolved actions and
  reject legacy candidate arrays that have no chapter assignment.

- Extract the assistant's five-section profile independently from original
  conversation alongside continuation compaction, with tools disabled, shared
  cancellation, safe failures and unchanged confirmation/evidence boundaries.
- Preserve assistant memory candidates from every profile extraction chunk, reserve
  separate focus/activity budgets, and show source-backed session discussions
  in the profile without promoting them to confirmed global facts.
- Fix assistant compaction memory reconciliation through both Host policies; extract
  natural user facts into the five profile sections, preserve confirmation and
  provenance, keep todos separate, and report safe saved/duplicate/rejected counts.
- Open personal profile as a complete five-section reading document instead of
  selectable cards, retaining full passages, source details and edit actions.

- Keep assistant entry responsive during delegated work by routing unread reports
  from the verified open response rather than a queued full work snapshot.

- Retry persisted scheduled-task notices without rerunning work.
- Keep recurring reminders alive after a failed occurrence and allow safe retry
  without changing the original message content or repeat settings. Progress
  reports retain explicit acknowledgement rather than ordinary reminder retry.
- Refresh assistant work receipts after events, failures and focus changes.

- Keep personal assistant conversations out of ordinary sidebar groups after
  bootstrap and background updates. Share verified identities across navigation
  and chat, retain worker sessions, and ignore stale identity snapshots.

- Configure speech in personal assistant settings > Voice, with a compact service
  dialog, enable switch and large voice library for favorites, discovery, samples
  and JSON import. Remove the global Audio destination. Disabling preserves keys
  and favorites. The assistant chooses text, durable voice messages or both through
  `send_voice`; saved clips play on click without resynthesis or an outer bubble.
  Voice pills match assistant bubble colors, show total duration before playback
  and count down while playing, freezing on pause and restoring duration on end.
- Keep single-line personal-assistant predictions at the compact editor height,
  sharing padding and line height with the editable draft.

- Simplify personal-assistant work cards to task summary, status and elapsed time.
  Open task details for model information, execution-session navigation, retry and
  manual hand-back. Move stop into details with confirmation; unnamed tasks use
  their original instructions. Keep completed and cancelled cards visible.
  Match task details to the compact preview with an icon-only close, grouped
  information, receipt-backed progress and a primary execution-session action.
  Expand mobile proposals only when ready to review.

- Start or continue chatting from the mobile Assistant home screen. Task,
  report, reminder and profile pages no longer repeat the chat button.

- Group personal assistant messages by five-minute gaps or local day changes.
  Hover on desktop or hold a message on mobile to see its exact time.
- Confirm proposals in mobile assistant chat and open worker and review
  sessions from their live receipt cards.

- Keep mobile messages and the input bar steady while the keyboard opens.
  Restore its position when returning from the background. Assistant chats
  place actions below the draft. Chat text stops above the input bar.

- Open the personal assistant from the new mobile Assistant tab. Paired
  owners can manage tasks, read reports, schedule one-time reminders and
  edit confirmed profile entries. The floating navigation sits closer to
  the bottom edge and disappears during chat.

- Keep the mobile input bar and the latest reply above the on-screen
  keyboard, including when the browser pans the page on focus.

- Mobile opens messages before loading context usage, previews recent chats
  on the same connection and shows whole-turn totals across history pages.
  Personal assistants use simple conversation bubbles with approval and
  question cards.

- Unread personal assistant replies now show a sidebar number alongside work
  reports. The badge follows user-message bubble colors, clears after opening
  the conversation, and does not add native completion notifications.

- Personal assistant context menus are compact with icons on every action.
  The sidebar no longer shows a trailing run-status circle, and Simplified
  Chinese interface labels consistently use 助手, including settings and memory.

- Personal assistant chat shows a Read receipt and waiting time under the user
  message until the first model event, then a three-dot bubble becomes the
  streamed reply. It shows reply bubbles without transient thinking or
  tool rows. Right-click a reply to inspect its execution history, with distinct
  thinking, tool and reply sections in neutral gray. Recorded thinking remains
  visible in explicit review regardless of the inline thinking setting. Tool
  failures use separate status notices instead of assistant reply bubbles.

- Personal assistant tasks update when their worker finishes. Cancelling a
  task waits for the worker to stop and survives lost receipts and restarts.

- The personal assistant can dispatch confirmed work to a registered project
  without a workspace of its own. Scheduled reports retain the original
  observation on retry, and old receipts cannot clear a later blocker.

- A live task card highlights pending decisions and opens the matching task
  in Tasks and reports. Status changes leave the chat scroll position intact.

- The personal assistant can recover earlier exchanges on demand. It keeps
  original recording times separate from plans and task outcomes, including
  after a restart or time zone change.

- Assistant time checks and schedule edits now return compact receipts.
  Task and workspace lookups fetch only the requested information.

- Keep other conversations responsive during long file searches. Cancelling
  a directory scan now stops traversal and releases its read slot. Stopping
  a read no longer waits for a stalled Host to acknowledge cancellation.

- Removed AI providers disappear immediately after confirmation, even when
  the host is busy. Overlapping removals share refresh work and a warning
  distinguishes a refresh problem from a failed deletion.

- Show full, wrapping Tab predictions in the composer without a visible keyboard
  hint. Long predictions use the normal composer height limit and scrolling.
- Move Voice chat from the composer to the conversation top bar. Manage the
  bundled plugin per project and turn on calls in Settings → AI. Opening the
  waveform shows call controls without requesting microphone access.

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

- Move Voice chat from the composer to the conversation top bar. Manage the
  bundled plugin per project and turn on calls in Settings → AI. Opening the
  waveform shows call controls without requesting microphone access.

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
