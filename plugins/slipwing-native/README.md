# Slipwing Native (experimental)

A separate AsterDesk plugin that calls an already installed, unmodified Slipwing CLI. It does not replace Computer Use and does not implement UI Automation, screenshot recognition, browser control, or input delivery.

## Load and configure

Load this directory as a development plugin (or import its `.piplug`). Set **Slipwing CLI entry** to the absolute path of the installed `slipwing/bin/workflow.js` (not `agent-desktop.exe`). Set **Node executable** to Node.js 22.13+ if `node` is not on the plugin process PATH. No install scripts or updates run automatically. Original Slipwing code is not bundled or modified.

Reload the plugin and start a new conversation for tool/skill discovery. The approval window opens automatically when required; **Slipwing: Open Panel** remains available for status and emergency Stop. The tools are `guide`, `run`, and `stop` in the plugin's own namespace. Read `guide` first, then ask for one small background task. Existing Computer Use may remain installed; explicitly choose which engine a test uses.

## Native behavior and permissions

`run` uses original `slipwing run --mode ... --file ... --args-file ...`. Background/clean-browser is explicitly the default regardless of upstream preferences. `allow_input:true` opens the plugin approval window and waits for the user's one-use real-input confirmation, bound to this exact request and conversation. This permits the original authorized fallback, or original direct/watch/record modes. `allow_final:true` separately requires a one-use final-action grant. A grant is not task completion or permission for unrelated actions. Generic high-risk tool permission remains host-owned.

The plugin uses its private data directory for upstream state and temporary UTF-8 script/args files. Existing CLI sign-ins, saved routines, or preferences from other state directories are not imported. Signed-in browser operation still needs upstream's setup and consent. No API keys are read or copied by this plugin.

Runs are serialized with a shared active deadline of at most 40 seconds; no persistent jobs, watches or generic shell tool is exposed. Stop cancels the owned CLI tree and revokes grants. Panel Start is required after Stop. Native errors and unconfirmed delivery are returned, never retried. A killed run may have already affected an app: inspect before resuming. Original services with independent ownership are not killed indiscriminately.

The plugin is trusted local code that spawns an installed executable. Like upstream scripts, task JavaScript is not an additional OS sandbox. It must not be used to bypass host permissions or operate protected apps. It does not inherit the old CUA allowlist, overlay or policy: compare the engines before retiring CUA.

## Validation

Run `node --test plugins/slipwing-native/tests/*.test.js` from the repository root. Integration fixtures run real Node subprocesses, not real desktop input. Installed-plugin acceptance is separate: configure → guide → original background music Next → read back → denied real input → one-use approved foreground test → Stop during a harmless fixture. Do not test posting, payment or deletion as a connectivity check.

No commit, installation replacement, or CUA removal is required for this experiment.

## 0.1.2 — automatic operation approval

A permission-bearing `run` opens the existing plugin window (which may take foreground focus), shows the model-authored `approval_description` plus the complete script, arguments, session and engine configuration, and waits inside that same call. Click **Allow input once** or **Reject**; no settings navigation, chat acknowledgement or replay is needed. Input and final-action permissions remain separate when both are requested. Descriptions are explanatory text, not an independently verified summary or permission grant.

The window accepts only the displayed unique request id. Reject, Stop, unload, cancellation and expiry end the waiting request without dispatch. Closing the window sends a best-effort rejection; if teardown drops that message, server expiry remains authoritative. No automatic retry follows refusal or errors. Preparation happens before asking; configuration is rechecked before dispatch. Decisions are never cached for a later run.

Since 0.1.3, the wait is capped at 25 seconds and counts inside `timeout_ms` (default and active maximum 40 seconds); legacy values through 90 seconds are accepted but capped, and the original CLI gets the remaining execution budget. Short requests therefore have a short confirmation window. Background calls with both permission flags false never open the approval UI. This release uses an ordinary plugin window, not Windows notification action buttons; fullscreen/focus restrictions can prevent it from surfacing. In that case open **Slipwing: Open Panel** manually before the request expires.

Reload the plugin once after updating. Existing settings and private engine state are preserved. The tool schema adds optional `approval_description`; original scripts are unchanged. The old manual grant-then-retry protocol is replaced.

## Experimental limits

Normal cancellation, timeout and unload terminate the owned process tree. Force-killing or crashing the host can orphan original CLI/native work; the bridge is not an OS job supervisor and does not claim crash-proof cleanup. Scripts can access local resources through upstream facilities: the environment allowlist reduces accidental host secret exposure but is not a security sandbox. Foreground tests require a separate, explicit one-use approval. Installing this experiment does not prove equivalence to CUA.

## 0.1.1 — private state permissions

Before invoking the original engine, the plugin repairs the ACL of its own `native-state` directory and existing ordinary files. Windows access is restricted to the current user, SYSTEM, and Administrators; Unix uses owner-only modes. Reparse points and filesystem roots are refused. Existing state is retained, and no parent directory or other plugin data is modified. Failed preparation aborts dispatch and does not consume a one-use grant. Preparation is cancellable by Stop, unload and host cancellation. Reload the development plugin after updating; there is no need to delete settings or snapshots.

## Browser workflow guidance

The bundled Skill documents authorized Edge launch arguments, loopback endpoint verification, explicit CDP connection and dedicated test tabs. It requires current visible controls, result verification and bounded recovery rather than stale references or blind retries. Browser login/approval remains a user action. No runtime capability or permission defaults change.

Multi-monitor reports distinguish window visibility from the single Windows foreground/input focus, and describe sampled focus rather than claiming continuous observation. Reload the plugin and use a new conversation to load the revised Skill.

## 0.1.3 — fit the host dispatch deadline

The Rust host has a 60-second default plugin-dispatch timeout, outside Electron's 110-second plugin-tool limit. All plugin calls now share a 40-second active deadline across settings, private-state preparation, approval and native execution. Approval waits at most 25 seconds (less when the request budget is shorter). Existing `timeout_ms` values up to 90000 remain valid but cannot extend that deadline. Split longer tasks into verified steps.

At the deadline the plugin cancels its owned preparation or CLI and waits for process cleanup before releasing the invocation slot. Twenty seconds below host dispatch are reserved for bounded cancellation and response delivery, including two 5-second tree-kill attempts and a 3-second close wait. This reserve is not an OS real-time guarantee. A late settings response cannot launch native work. Timeout latches Stop; inspect partial output/cleanup warnings and current app state before using Start. The panel shows timeout/native error after completion instead of leaving a completed run marked as running. Reload the plugin; no host rebuild or private-state deletion is needed.

## 0.1.4 — compact, explicit panel language

The permission panel uses a 500×520 default window with tighter spacing and shorter copy. It defaults to Chinese on this installation request and offers Chinese, English, or Follow system in the header; the explicit choice persists in panel local storage and is not overwritten by polling. Follow system still honors the host locale. Single-permission requests omit the redundant all-permissions hint; full request details remain inspectable. Permission, deadline, background routing and input delivery are unchanged. Existing already-open panel bounds may be retained by Electron until the window is closed and reopened.

## 0.1.5 — opt-in per-turn waiver

The approval panel now offers a checkbox, **Do not ask again for the rest of this turn** (Chinese: 本回合内不再询问), shown only when the host supplies a turn id. When checked, one click on a requested permission approves every permission of that pending request and records a volatile waiver bound to the exact `sessionId` + `turnId`. Later `run` calls that require input or final permission in the same turn and session skip the approval window; a new turn, another session, Stop, Reject, plugin unload or a 10-minute cap invalidates the waiver. The waiver is never persisted, never reused across turns, and never auto-checked for a new request. The panel shows the active grant and a **Revoke turn grant** button. Requests without a host turn id keep the old one-use confirmation. The tool description now warns the model never to assume a waiver exists.
