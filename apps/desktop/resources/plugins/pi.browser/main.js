/**
 * Browser — bundled first-party plugin (ADR 0170).
 *
 * The view is chrome only. The guest page and debugger stay host-owned and are
 * reached through the public `pi.browser.*` API gated by `browser.cdp`.
 */

const ACTIONS = [
  "navigate",
  "snapshot",
  "screenshot",
  "click",
  "fill",
  "evaluate",
  "console",
  "cdp",
];

// Read-only actions that stay available in Plan and Goal modes (ADR 0211).
// navigate visits a URL/path; snapshot reads the accessibility tree;
// screenshot captures the visible page; console returns existing console
// messages. The mutating actions (click/fill/evaluate/cdp) remain
// Agent-only.
const PLAN_SAFE_ACTIONS = ["navigate", "snapshot", "screenshot", "console"];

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

export async function onLoad() {
  await pi.agent.registerTool({
    name: "Browser",
    description:
      "Drive this conversation's own browser tab via CDP: snapshot the accessibility tree, click/fill by uid, screenshot, evaluate JavaScript, read console output, or send an allowlisted raw CDP method. Other conversations have independent targets; switching the visible work panel does not redirect your actions. Background navigation and reads do not reveal the panel. Native backend mouse/key input supports owned background targets without stealing foreground focus. Embedded webview background click uses target-local synthetic element.click(), not trusted pointer events; unsupported elements fail without raw-input fallback. Target-local fill remains available. Background webview raw Input and bringToFront are rejected for focus safety; a focus error is not another project's browser lock. Click and fill return a fresh accessibility snapshot by default, so use the returned tree to choose the next action instead of spending an extra snapshot turn. Call ToolSearch for \"browser\" or \"cdp\" to load this tool. Use BrowserPreview to open a workspace HTML file with live reload. Include title on every call: a short plain-language description of this step in the user's language, such as opening the account menu or checking contract filters. Describe the intended action, not an unverified success; omit credentials, tokens and private input values.",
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
        url: { type: "string", description: "http(s) URL for action=navigate." },
        path: {
          type: "string",
          description: "Workspace-relative HTML file for action=navigate.",
        },
        uid: {
          type: "string",
          description: "Opaque uid from this tab's latest snapshot for click/fill; never reuse another conversation's uid.",
        },
        text: { type: "string", description: "Text to type for action=fill." },
        expression: {
          type: "string",
          description: "JavaScript for action=evaluate.",
        },
        method: { type: "string", description: "Allowlisted CDP method for action=cdp." },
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
      },
      required: ["action"],
    },
    execute: async (args) => {
      const action = String(args?.action ?? "").trim();
      switch (action) {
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
        case "click": {
          const pointer = await pi.browser.click({ uid: String(args?.uid ?? "") });
          if (args?.snapshotAfter !== false) {
            try {
              return withPage({ ok: true, action, uid: args?.uid, pointer, ...(await pi.browser.snapshot()) });
            } catch (error) {
              return withPage({ ok: true, action, uid: args?.uid, pointer, snapshotError: String(error?.message ?? error) });
            }
          }
          return withPage({ ok: true, action, uid: args?.uid, pointer });
        }
        case "fill": {
          await pi.browser.fill({
            uid: String(args?.uid ?? ""),
            text: String(args?.text ?? ""),
          });
          if (args?.snapshotAfter !== false) {
            try {
              return withPage({ ok: true, action, uid: args?.uid, ...(await pi.browser.snapshot()) });
            } catch (error) {
              return withPage({ ok: true, action, uid: args?.uid, snapshotError: String(error?.message ?? error) });
            }
          }
          return withPage({ ok: true, action, uid: args?.uid });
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
