# 18. Original Slipwing CLI plugin

Status: experimental, separately installed. Existing Computer Use is unchanged.

## Contract

`cn.star.slipwing-native` registers `run` (high risk), `guide`, and `stop` through the existing plugin tool API. The plugin spawns the configured original `bin/workflow.js` using Node.js 22.13+. It is a bounded CLI client, not an MCP server or another implementation of desktop/browser automation. No host protocol, SDK, storage schema, or global settings change.

Default run parameters are explicitly background mode, clean browser, and no real input or final actions. Original background-with-authorized-fallback and direct/watch/record modes are retained. Real input and final actions each need a separate one-use confirmation in the automatically opened plugin window. The call waits for the decision, capped at 25 seconds within its 40-second active deadline; only remaining time is passed to the CLI. Foreground modes require `allow_input:true`; every grant is consumed before dispatch. Grants are volatile and revoked by Stop/unload. Plan and Goal modes cannot execute tools.

The original engine owns recognition, browser routing, input, effect verification and errors. The plugin owns strict argument validation, private temporary files, one running invocation, a 40-second maximum active deadline, bounded output and cancellation. No retries, detached jobs, watches, install/update hooks, saved permission changes, or raw command passthrough are exposed. Guide content referring to unexposed commands is documentation, not extra tool permission.

Host cancellation and panel Stop cancel the owned CLI tree; the panel must be explicitly started again after Stop. Unload stops the same owned work. An interrupted action may have reached the app, so the next attempt must inspect state. Unrelated native services are not killed. The plugin uses its own data directory for Slipwing state, does not import browser credentials or old CUA policies, and does not claim scripts are an OS sandbox.

## Acceptance

Automated tests exercise registered tool -> validation -> real CLI fixture -> original result, one-use grants, refusal before input, expiry, Stop, host abort, unload, cleanup, Unicode, bounded output, and error preservation. Real application acceptance must load the plugin and verify background music Next (title change without focus), then an explicitly authorized harmless foreground task and cancellation. Passing a direct original-CLI test is not a substitute for installed-plugin acceptance. Browser and Office compatibility remain separate comparisons.

See [E2E test plan](../06-delivery/04-e2e-test-plan.md#local-plugin-release-and-relink-maintenance).

## Private state permission repair (0.1.1)

The bridge must prepare `native-state` before native dispatch. On Windows it restricts directory and existing-file DACLs to the current user, SYSTEM and Administrators, preserving data and leaving parent/sibling directories untouched. On Unix it applies owner-only modes. Linked/reparse paths and filesystem roots fail closed. The fixed local ACL helper is asynchronous and cancellable; no elevation is requested. Preparation failure leaves one-use grants unconsumed. Regression coverage includes existing broad ACLs, inherited permissions, repeated use, link rejection and cancellation before dispatch.

## Browser guidance acceptance

The bundled Skill must cover these user paths without altering engine behavior:

1. Authorized closed-Edge setup: discover the app, launch with loopback-only debugging arguments, verify the intended endpoint, connect explicitly, and pause for user login/approval when needed. Do not force-kill a residual process or silently switch profiles.
2. Closed previous task tab: establish a dedicated new tab before URL/content reads; never recover by navigating an unrelated user tab. Preserve the original `web.open` recovery when intentionally reusing an agent-owned tab.
3. Search and note reading: select the visible search field, confirm actual results, use fresh note/dialog controls, read actual body/comments and verify dismissal back to results. A wrong close ref must not become a site-wide workaround in persistent guidance.
4. Recovery: obey stop-on-error requests; otherwise reread before one evidence-based recovery, preserve final-action guards and never replay uncertain consequential delivery.
5. Dual-monitor reporting: browser visibility on one display and AsterDesk visibility on another are compatible. Foreground focus is a global Windows property. Record samples around launch/page actions and do not present them as continuous or per-monitor focus evidence.

This is instruction/documentation maintenance, not a new browser adapter or permission change. Validate referenced original APIs against installed source, review these scenarios against the observed session, and retain the existing plugin regression suite. Live browser E2E is separate and is not implied by documentation checks.

## Automatic approval window (0.1.2)

No host or SDK changes. Requests with `allow_input` or `allow_final` open the existing plugin panel and wait within the same serialized invocation. Background requests without those flags do not open UI. The window may take focus. It presents a model-authored optional `approval_description`, the full script and arguments, session, mode, browser and configured engine; text is never interpreted as HTML. Missing description expands the exact request by default.

A random invocation id prevents an old window response from authorizing even an identical later request. Every permission requested must be explicitly confirmed; partial input approval never downgrades a final-action script. Rejection, Stop, cancellation, unload or expiry discards the request. Page close attempts rejection, but server expiry covers dropped teardown IPC. Decisions are volatile and cannot authorize another invocation. Settings are compared again before dispatch; changed engine or disabled plugin aborts. Private-state preparation remains a pre-dispatch prerequisite and runs before opening the approval window.

Panel polling is single-flight, ignores old responses after newer actions, and does not erase action errors. Approve handlers return immediately; the original tool call resumes independently. Since 0.1.3, settings, preparation, approval and execution share a maximum 40-second active deadline, with a separate bounded cleanup reserve below the Rust host default of 60 seconds. Electron's 110-second child limit is not the outer dispatch deadline. There are no Windows toast action buttons or guaranteed topmost/fullscreen delivery. Reload the plugin to use the new schema and UI; no settings or private state migration is needed.


## Host dispatch budget (0.1.3)

Accept legacy `timeout_ms` values through 90000; the default and effective maximum active budget are 40000ms. The timer starts at invocation entry, before settings and preparation. Every native call, including background and guide calls, receives only the remaining time. Permission windows expire after at most 25000ms and before the active deadline, without relying on panel polling.

Expiry aborts settings waits and prevents late dispatch, cancels owned preparation/native work, preserves partial output and cleanup warnings, and retains the serialized slot until owned cleanup settles. TIMEOUT latches Stop and clears the pending approval; the panel renders terminal timeout/native-error state. Preserve separate one-use input/final grants and configuration binding. Automated acceptance covers approved late dispatch with remaining time, no-decision expiry, stalled settings before/after approval, background preparation accounting, cancellation cleanup ownership, real CLI deadline cancellation and panel terminal-state rendering. Real Edge hover and installed-host delayed-approval acceptance remain separate from fixture checks.


## Compact localized panel (0.1.4)

The default permission window is 500×520 with compact spacing, shorter instructions and scrollable full request details. In response to the user's explicit language preference, the panel defaults to Chinese and provides Chinese, English and Follow system options. The explicit choice persists in panel local storage and survives polling; Follow system uses the host locale. Browser language does not override an explicit choice. Language changes preserve the pending request ID, grants and disabled controls. Single-permission requests omit the redundant all-permissions hint. Existing panel bounds may remain until it is closed/reopened. This is a panel presentation change only: background requests still dispatch without a permission window; real input/final actions retain their separate one-use approval requirements.
