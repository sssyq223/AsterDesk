/**
 * Browser — bundled first-party plugin (ADR 0170).
 *
 * The view is chrome only. The guest page and debugger stay host-owned and are
 * reached through the public `pi.browser.*` API gated by `browser.cdp`.
 */

const ACTIONS = [
  "tabs",
  "selectTab",
  "navigate",
  "snapshot",
  "screenshot",
  "click",
  "fill",
  "evaluate",
  "console",
  "cdp",
  "capabilities",
  "wait",
  "mouse",
  "hover",
  "press",
  "download",
  "viewport",
];

// Read-only actions that stay available in Plan and Goal modes (ADR 0211).
// tabs lists session-local pages; selectTab binds an existing page without navigation.
// navigate visits a URL/path; snapshot reads the accessibility tree;
// screenshot captures the visible page; console returns existing console
// messages. The mutating actions (click/fill/evaluate/cdp) remain
// Agent-only.
const PLAN_SAFE_ACTIONS = ["tabs", "selectTab", "navigate", "snapshot", "screenshot", "console"];

// Every browser action runs against the host-owned guest page. Carry its
// current title/URL with the result so the transcript can say which page was
// operated on instead of leaving the reader with the raw action arguments.
async function withPage(result) {
  try {
    const state = await pi.browser.getState();
    if (!state) return result;
    return {
      ...result,
      page: {
        url: String(state.url ?? ""),
        title: String(state.title ?? ""),
        ...(state.favicon ? { favicon: String(state.favicon) } : {}),
      },
    };
  } catch {
    return result;
  }
}

// Waiting verifies an explicit observable condition, never repeats a mutation.
async function waitAfter(args, result) {
  if (!args?.waitFor) return result;
  try {
    return { ...result, verification: await pi.browser.automation({ ...args.waitFor, action: "wait" }) };
  } catch (error) {
    return { ...result, ok: false, actionDispatched: true, verificationError: String(error?.message ?? error),
      recovery: "The action was already dispatched. Inspect the page before deciding whether to retry." };
  }
}

export async function onLoad() {
  await pi.agent.registerTool({
    name: "Browser",
    description:
      "Built-in browser. For multi-step tasks, loops, retained state or coordinate mouse, activate and stay in BrowserREPL when available (ToolSearch; tab.mouse). Batch actions, tab.wait and verification together. Use Browser directly when the entire task is a single step (search, open, read, screenshot or click/fill). Prefer current UIDs for single-step element actions; avoid shell scraping. Do not use evaluate, DOM mutations or app-internal JS hooks to substitute for click, fill or mouse actions on an interactive page; use the real UI action, and in BrowserREPL pack steps and polling into a loop. Control only this tool invocation's conversation browser tabs. For an already-open page, start with tabs, identify the intended available tab by title and URL, then selectTab with its exact tabId; ask the user if ambiguous. Once selected, keep that target; do not automatically navigate or reload an already-open page, reselect another tab, or use an external fallback if it becomes unavailable. Use navigate only when the task calls for opening a URL, not for binding an existing page; use its current uids for click/fill/hover and capabilities to check input support. Click and fill return a fresh accessibility snapshot by default. Add waitFor to verify an expected selector, visible text or exact URL in the same call; actionDispatched means the action happened even if verification failed: inspect before retrying. Use wait for delayed page changes, press for keys and modifier chords (current page focus; fill does not focus), download with uid for a direct link and user Save As, then status/wait/cancel with result.downloadId; never repeat the click to poll. Use viewport for precise dimensions/DPR/mobile/touch or reset:true to restore panel size. Viewport does not change the user agent. Use mouse for viewport CSS coordinates. Check pointer (native) or syntheticPointer (untrusted DOM gestures, trusted:false); verify the page result. Background webview supports synthetic click/fill but no dedicated hover, key events or raw Input; do not retry those or bringToFront after a capability error. Native background input preserves foreground focus. Session targets stay independent of the visible panel. Use evaluate/allowlisted cdp only when dedicated actions do not suffice; screenshot and console are available. Use BrowserPreview for workspace HTML live reload. A manually opened page can be selected through tabs/selectTab without a toolbar button. Never switch to Playwright, Edge or desktop tools for a built-in browser request; if no matching available tab exists, report that and ask the user rather than changing targets. For canvas or coordinate input, use mouse with viewport CSS pixels: move, click, drag or wheel. Include a short title in the user's language describing the intended step, without private input or unverified success claims.",
    risk: "medium",
    planSafeActions: PLAN_SAFE_ACTIONS,
    schema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ACTIONS,
          description: "Operation on the calling conversation's browser tab, not the globally visible page.",
        },
        title: {
          type: "string",
          maxLength: 120,
          description: "Short user-facing purpose of this step, in the user's language (for example: Open the account menu). Plain text; no code, URLs, secrets or unverified success claims. Display metadata only; it does not change the action.",
        },
        tabId: { type: "string", minLength: 1, pattern: "^\\S(?:[\\s\\S]*\\S)?$", description: "Exact opaque tabId returned by tabs, only for selectTab. Selects an available page in the calling conversation without navigation or reload." },
        url: { type: "string", description: "http(s) URL for navigate; exact expected URL for wait." },
        path: {
          type: "string",
          description: "Workspace-relative HTML file for action=navigate.",
        },
        uid: {
          type: "string",
          description: "Opaque uid from this tab's latest snapshot for click/fill/hover/download; never reuse another conversation's uid.",
        },
        text: { type: "string", description: "Value for fill; expected rendered text substring for wait." },
        expression: {
          type: "string",
          description: "JavaScript for action=evaluate.",
        },
        method: { type: "string", description: "Allowlisted CDP method for action=cdp." },
        gesture: { type: "string", enum: ["move", "click", "drag", "scroll"], description: "For mouse: viewport CSS pixels. Left button. Prefer snapshot UIDs when available." },
        x: { type: "number", minimum: 0 },
        y: { type: "number", minimum: 0 },
        toX: { type: "number", minimum: 0 },
        toY: { type: "number", minimum: 0 },
        steps: { type: "integer", minimum: 1, maximum: 32, description: "Drag interpolation steps (default 8)." },
        deltaX: { type: "number", minimum: -10000, maximum: 10000 },
        deltaY: { type: "number", minimum: -10000, maximum: 10000, description: "Wheel pixels; positive scrolls down." },
        params: {
          type: "object",
          description: "CDP parameters for action=cdp.",
        },
        fullPage: {
          type: "boolean",
          description: "Capture the full page for action=screenshot.",
        },
        limit: {
          type: "number",
          description: "Max console messages for action=console.",
        },
        snapshotAfter: {
          type: "boolean",
          description: "For click/fill, include a fresh accessibility snapshot in the same result (default true).",
          default: true,
        },
        key: { type: "string", description: "Named key from capabilities, A-Z, 0-9 or F1-F12. Use separate modifier flags." },
        ctrl: { type: "boolean" }, alt: { type: "boolean" }, meta: { type: "boolean" },
        repeat: { type: "integer", minimum: 1, maximum: 32, description: "Number of paired presses. Use separate press calls for different keys." },
        operation: { type: "string", enum: ["start", "status", "wait", "cancel"], description: "Download operation. Start is the default and clicks a link once." },
        downloadId: { type: "string", description: "Same-tab download ID for status, wait or cancel." },
        shift: { type: "boolean", description: "Hold Shift for action=press (for example Shift+Tab)." },
        selector: { type: "string", description: "CSS selector for action=wait; combine with text to constrain it to the matched element." },
        state: { type: "string", enum: ["visible", "hidden"], description: "Selector condition for action=wait (default visible)." },
        timeoutMs: { type: "integer", minimum: 0, maximum: 15000, description: "Wait limit; default 5000ms. Zero checks once." },
        waitFor: {
          type: "object", additionalProperties: false,
          description: "Optional postcondition for click/fill/hover/press. Conditions are combined with AND. Failure does not undo or repeat the action.",
          properties: { selector: { type: "string" }, text: { type: "string" }, url: { type: "string" },
            state: { type: "string", enum: ["visible", "hidden"] }, timeoutMs: { type: "integer", minimum: 0, maximum: 15000 } },
        },
        width: { type: "integer", minimum: 240, maximum: 3840, description: "Viewport width in CSS pixels." },
        height: { type: "integer", minimum: 240, maximum: 3840, description: "Viewport height in CSS pixels." },
        deviceScaleFactor: { type: "number", minimum: 1, maximum: 4 },
        mobile: { type: "boolean", description: "Mobile layout emulation; user agent remains unchanged." },
        touch: { type: "boolean", description: "Touch capability emulation; defaults to mobile." },
        reset: { type: "boolean", description: "For viewport: restore the actual panel viewport and disable touch emulation." },
      },
      required: ["action"],
    },
    execute: async (args) => {
      const action = String(args?.action ?? "").trim();
      if (action === "selectTab") {
        if (typeof args?.tabId !== "string" || !args.tabId || args.tabId.trim() !== args.tabId) {
          throw new Error("selectTab requires an exact non-empty tabId from tabs.");
        }
      } else if (args && Object.prototype.hasOwnProperty.call(args, "tabId")) {
        throw new Error("tabId is only allowed for selectTab.");
      }
      switch (action) {
        case "tabs":
          return { ok: true, action, tabs: await pi.browser.listTabs() };
        case "selectTab":
          return withPage({ ok: true, action, state: await pi.browser.selectTab(args.tabId) });
        case "navigate": {
          // Reuse the agent's browsing tab by default; `newTab` keeps the
          // current page on screen when that page still matters.
          const state = await pi.browser.navigate({
            url: args?.url ? String(args.url) : undefined,
            path: args?.path ? String(args.path) : undefined,
            newTab: args?.newTab === true,
          });
          return withPage({ ok: true, action, state });
        }
        case "snapshot":
          return withPage({ ok: true, action, ...(await pi.browser.snapshot()) });
        case "screenshot": {
          const shot = await pi.browser.screenshot({
            fullPage: args?.fullPage === true,
          });
          return withPage({
            ok: true,
            action,
            text: shot.path
              ? `Captured screenshot (${shot.mimeType}) saved at ${shot.path}.`
              : `Captured screenshot (${shot.mimeType}).`,
            path: shot.path,
            mimeType: shot.mimeType,
            images: [{ mimeType: shot.mimeType, data: shot.data }],
          });
        }
        case "download":
        case "capabilities":
        case "mouse":
        case "viewport":
        case "wait":
          return withPage({ ok: true, action, result: await pi.browser.automation({ ...args, action }) });
        case "hover":
        case "press": {
          const result = await pi.browser.automation({ ...args, action });
          const verified = await waitAfter(args, { ok: true, action, result });
          if (args?.snapshotAfter === false) return withPage(verified);
          try { return withPage({ ...verified, ...(await pi.browser.snapshot()) }); }
          catch (error) { return withPage({ ...verified, snapshotError: String(error?.message ?? error) }); }
        }
        case "click": {
          const pointer = await pi.browser.click({ uid: String(args?.uid ?? "") });
          const verified = await waitAfter(args, { ok: true, action, uid: args?.uid, pointer });
          if (args?.snapshotAfter !== false) {
            try {
              return withPage({ ...verified, ...(await pi.browser.snapshot()) });
            } catch (error) {
              return withPage({ ...verified, snapshotError: String(error?.message ?? error) });
            }
          }
          return withPage(verified);
        }
        case "fill": {
          await pi.browser.fill({
            uid: String(args?.uid ?? ""),
            text: String(args?.text ?? ""),
          });
          const verified = await waitAfter(args, { ok: true, action, uid: args?.uid });
          if (args?.snapshotAfter !== false) {
            try {
              return withPage({ ...verified, ...(await pi.browser.snapshot()) });
            } catch (error) {
              return withPage({ ...verified, snapshotError: String(error?.message ?? error) });
            }
          }
          return withPage(verified);
        }
        case "evaluate":
          return withPage({
            ok: true,
            action,
            result: await pi.browser.evaluate({
              expression: String(args?.expression ?? ""),
            }),
          });
        case "console":
          return withPage({
            ok: true,
            action,
            ...(await pi.browser.console({
              limit: typeof args?.limit === "number" ? args.limit : undefined,
            })),
          });
        case "cdp":
          return withPage({
            ok: true,
            action,
            result: await pi.browser.cdp({
              method: String(args?.method ?? ""),
              params: args?.params,
            }),
          });
        default:
          return {
            ok: false,
            error: `unknown action "${action}"; use ${ACTIONS.join(", ")}`,
          };
      }
    },
  });
}

export async function onUnload() {
  await pi.agent.unregisterTool("Browser");
}
