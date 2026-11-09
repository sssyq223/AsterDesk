"use strict";
// Decides whether an action may be served over the protocol channel.
//
// The routing rule this implements is: protocol first, then semantics, then pixels.
// That order is a claim about reliability, so it must only be taken when it is
// actually true. Every check here is therefore a reason to *decline*, and declining
// costs the caller nothing because the existing routes are untouched.
//
// What makes a call eligible:
//   - the app is a Chromium host (decided by inspecting its install, not guessing)
//   - a debug port is already open and answered
//   - the action is one the channel can express by name, not by coordinate
//
// A pixel click is never re-routed: the caller asked for a screen position, and
// changing the meaning of a coordinate into an element is exactly the kind of
// silent reinterpretation that makes an agent untrustworthy.

const path = require("node:path");
const { classify, restartPolicy } = require("./chromium-app");
const cdp = require("./cdp");
const dom = require("./dom-actions");

const PROBE_CACHE_MS = 30_000;
const DEFAULT_PORT = 9222;

// Actions the channel can answer without a screenshot.
const PROTOCOL_ACTIONS = new Set(["click", "type_text"]);

function enabled(env = process.env) {
  // Opt-out for diagnosis. Default on, because the whole point is that the fast,
  // resolution-independent route is tried before the slow one.
  return String(env.OCU_CDP || "").toLowerCase() !== "0";
}

// Where a target's executable lives, from whatever the runtime already knows.
function exeOf(target) {
  const candidates = [
    target?.executable_path,
    target?.exe_path,
    target?.process_path,
    target?.path,
  ];
  for (const candidate of candidates) {
    const text = String(candidate || "").trim();
    if (text.toLowerCase().endsWith(".exe")) return text;
  }
  return "";
}

// Cache port probes briefly: a closed port is the common case and must not cost a
// fresh refused connection on every single action.
const portCache = new Map();

async function portFor(exePath, { env = process.env, now = Date.now() } = {}) {
  const override = Number(env.OCU_CDP_PORT || 0);
  if (override > 0) return { port: override, source: "env" };
  const cached = portCache.get(exePath);
  if (cached && now - cached.at < PROBE_CACHE_MS) return cached.value;
  const value = { port: DEFAULT_PORT, source: "default" };
  portCache.set(exePath, { at: now, value });
  return value;
}

function _resetPortCache() {
  portCache.clear();
}

// Decide, without side effects, how this action should be served.
//
// Returns { route: "protocol", port, page } or { route: "fallback", reason }.
// `reason` is meant to be readable in a log line, not swallowed.
async function plan(action, args, target, { env = process.env, channel = cdp } = {}) {
  if (!enabled(env)) return { route: "fallback", reason: "channel_disabled" };
  if (!PROTOCOL_ACTIONS.has(action)) return { route: "fallback", reason: `not_protocol_action:${action}` };
  // A coordinate is a coordinate. Reinterpreting it as an element would silently
  // change what the caller asked for.
  if (args?.x != null && args?.y != null) return { route: "fallback", reason: "explicit_coordinates" };
  if (args?.mouse_button && String(args.mouse_button).toLowerCase() === "right") {
    return { route: "fallback", reason: "right_click" };
  }

  const exePath = exeOf(target);
  if (!exePath) return { route: "fallback", reason: "unknown_executable" };
  const info = classify(exePath);
  if (!info.chromium) return { route: "fallback", reason: `not_chromium:${info.reason}` };

  const { port } = await portFor(exePath, { env });
  const version = await channel.probe(port);
  if (!version.ok) {
    // The app is Chromium but the port is shut. Say how it could be opened; do not
    // open it here, because that decision needs user consent for most apps.
    return {
      route: "fallback",
      reason: "port_closed",
      engine: info.engine,
      port,
      hint: info.launchHint,
      restart: restartPolicy(exePath).action,
    };
  }

  const list = await channel.pages(port);
  if (!list.ok || !list.pages.length) return { route: "fallback", reason: "no_page_target", port };

  const page = channel.choosePage(list.pages, {
    title: target?.window_title || target?.title || "",
    scheme: info.engine === "cef" ? String(list.pages[0].url).split(":")[0] : "",
  });
  if (!page) return { route: "fallback", reason: "no_page_chosen", port };

  // An element index means "the control the runtime observed", so the channel may
  // only serve it when the observed control carries a name the page also knows.
  if (action === "click" && args?.element_index != null && args.element_index !== "") {
    const name = String(args.element_name || args.name || "").trim();
    if (!name) return { route: "fallback", reason: "element_has_no_name", port, page };
    return { route: "protocol", port, page, target: { name }, engine: info.engine };
  }

  return { route: "protocol", port, page, engine: info.engine };
}
async function perform(action, args, decision, { channel = cdp, controls = dom } = {}) {
  // Refuse before opening anything: an unsupported action must not cost a session.
  if (action !== "click" && action !== "type_text") {
    return { ok: false, code: "unsupported_action", route: "protocol" };
  }
  let session = null;
  try {
    session = await channel.CdpSession.open(decision.page.webSocketDebuggerUrl);
    const target = decision.target || { name: String(args?.element_name || args?.name || "") };
    if (action === "click") {
      const result = await controls.clickTarget(session, target);
      return { ...result, route: "protocol", engine: decision.engine };
    }
    const result = await controls.typeIntoTarget(session, target, String(args?.text ?? ""));
    return { ...result, route: "protocol", engine: decision.engine };
  } catch (error) {
    return { ok: false, code: "protocol_error", message: String(error && error.message || error), route: "protocol" };
  } finally {
    try { session?.close(); } catch { /* already gone */ }
  }
}

module.exports = {
  plan, perform, enabled, exeOf, portFor, PROTOCOL_ACTIONS, DEFAULT_PORT,
  PROBE_CACHE_MS, _resetPortCache,
};
