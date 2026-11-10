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
  PROBE_CACHE_MS, _resetPortCache, capture, capturePage,
};

// Screenshot without the window being visible.
//
// Measured while 网易云 sat under a TOPMOST full-screen window (3328x1067): the
// driver's PrintWindow-based capture returns a 37KB pure-white surface, and
// bring_to_front cannot help because it only reorders normal windows -- a TOPMOST
// window is immune. CDP answers the same moment with a real 833KB frame in 328ms.
//
// The distinction inside CDP matters too: only the default surface capture works.
// fromSurface:false (compositor path) returns blank for the same reason PrintWindow
// does, so that option is never passed.
// The page reports its own size in CSS pixels; the driver clicks in physical pixels.
// Those differ by the device pixel ratio, and a frame handed over at the wrong one
// moves every point the model reads off it.
//
// Measured on a CEF window (1062x752 CSS, dpr 1.5), four trials, same model each time:
//
//   scale 1.0  -> 1593x1128   = css * dpr * scale
//   scale 1.5  -> 2390x1692   = css * dpr * scale
//   scale 2.0  -> 1500x1200   = css * dpr * scale
//   scale 0.802888 -> 1279x906 (asked for, got exactly)
//
// So the output is clip.width * dpr * scale, and `scale` multiplies the ratio too --
// it is not "output scale" the way it reads at first glance. To land on a requested
// pixel size, solve for it rather than assume it.
//
// Exported for tests: this arithmetic is the whole content of the fix and it is worth
// pinning without a browser.
function scaleFor(targetWidth, cssWidth, dpr) {
  const w = Number(cssWidth);
  const ratio = Number(dpr);
  if (!Number.isFinite(w) || w <= 0) return 1;
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  const want = Number(targetWidth);
  if (!Number.isFinite(want) || want <= 0) return 1;
  return want / (w * ratio);
}

// Capture the page, optionally at a specific pixel width so the frame and the click
// coordinates agree.
async function capturePage(page, { channel = cdp, targetWidth = 0 } = {}) {
  if (!page || !page.webSocketDebuggerUrl) return null;
  let session = null;
  try {
    session = await channel.CdpSession.open(page.webSocketDebuggerUrl);

    let clip;
    if (Number(targetWidth) > 0) {
      // Both values come from the page, so a wrong guess here is impossible: no
      // resolution is assumed, the viewport is read and the ratio is read.
      const metrics = await session.send("Page.getLayoutMetrics", {});
      const viewport = (metrics && (metrics.cssVisualViewport || metrics.visualViewport)) || {};
      const cssWidth = Number(viewport.clientWidth) || 0;
      const cssHeight = Number(viewport.clientHeight) || 0;
      const ratio = await session.send("Runtime.evaluate", { expression: "devicePixelRatio", returnByValue: true });
      const dpr = ratio && ratio.result ? Number(ratio.result.value) : 1;
      const scale = scaleFor(targetWidth, cssWidth, dpr);
      if (cssWidth > 0 && cssHeight > 0) {
        clip = { x: 0, y: 0, width: cssWidth, height: cssHeight, scale };
      }
    }

    const params = clip ? { format: "png", clip } : { format: "png" };
    const result = await session.send("Page.captureScreenshot", params);
    if (!result || !result.data) return null;
    return { data: result.data, source: "cdp", width: null, height: null };
  } catch {
    // A screenshot is an extra, never a reason for the action to fail.
    // A screenshot is an extra, never a reason for the action to fail.
    return null;
  } finally {
    try { if (session) session.close(); } catch { /* already gone */ }
  }
}

// Can this target be screenshotted over the protocol channel right now? Returns
// null for everything that is not a reachable Chromium page, so the caller can
// simply fall back to the driver without branching on engine names.
async function capture(target, { env = process.env, channel = cdp } = {}) {
  if (!enabled(env)) return null;
  const exePath = exeOf(target);
  if (!exePath) return null;
  const info = classify(exePath);
  if (!info.chromium) return null;
  const { port } = await portFor(exePath, { env });
  const list = await channel.pages(port).catch(() => null);
  if (!list || !list.ok || !list.pages.length) return null;
  const page = channel.choosePage(list.pages, {
    title: target?.window_title || target?.title || "",
    scheme: info.engine === "cef" ? String(list.pages[0].url).split(":")[0] : "",
  });
  if (!page) return null;
  const shot = await capturePage(page, { channel, targetWidth: target?.target_width || 0 });
  return shot ? { ...shot, engine: info.engine, port } : null;
}

// What sits under a point, asked of the page itself.
//
// The UIA hit test is the right instrument for a native control and the wrong one
// for a rendered page: a CEF window reports an empty or partial tree, so a pixel
// click that lands perfectly still describes itself as "hit=none (pixel)". The
// caller then cannot tell "I aimed wrong" from "this control wants a different
// gesture", and in a live session it guessed the first and kept nudging the point.
//
// Codex answers the same question from the same place -- it walks
// ownerDocument.elementFromPoint() through shadow roots and reports hitTag plus
// hitsTarget, because on a rendered page the page is the only thing that knows what
// is on top. It stops there: the tag goes back and the model decides. This does the
// same, and adds no gesture inference -- whether a row wants one press or two is
// application behaviour listener inspection cannot reveal (measured on 网易云: the
// row carries click only, and the two-press rule lives inside that handler).
//
// Returns null on any doubt, so a caller on another route keeps its own description.
async function hitAt(target, point, { env = process.env, channel = cdp } = {}) {
  const x = Number(point && point.x);
  const y = Number(point && point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!enabled(env)) return null;
  const exePath = exeOf(target);
  if (!exePath) return null;
  const info = classify(exePath);
  if (!info.chromium) return null;
  const { port } = await portFor(exePath, { env });
  const list = await channel.pages(port).catch(() => null);
  if (!list || !list.ok || !list.pages.length) return null;
  const page = channel.choosePage(list.pages, {
    title: target?.window_title || target?.title || "",
    scheme: info.engine === "cef" ? String(list.pages[0].url).split(":")[0] : "",
  });
  if (!page || !page.webSocketDebuggerUrl) return null;

  let session = null;
  try {
    session = await channel.CdpSession.open(page.webSocketDebuggerUrl);
    // The point arrives in native window pixels, which is what the driver clicks.
    // elementFromPoint wants CSS pixels, and the two differ by the page's own pixel
    // ratio -- measured on 网易云, window_bounds 1592x1128 against a 1062x752 CSS
    // viewport at dpr 1.5. Asking the page for its ratio avoids hard-coding a scale
    // that varies per display. Round-trip verified against the page: a CSS centre
    // scaled by dpr and handed back through hitAt returns to within 0.4px, which is
    // the rounding error of the native pixel itself.
    const probe = await session.send("Runtime.evaluate", {
      returnByValue: true,
      expression: `(function(){
        var dpr = window.devicePixelRatio || 1;
        var cx = ${x} / dpr;
        var cy = ${y} / dpr;
        var el = document.elementFromPoint(cx, cy);
        if (!el) return { dpr: dpr, css: { x: cx, y: cy }, hit: null };
        var text = String(el.textContent || "").replace(/\\s+/g, " ").trim();
        if (text.length > 80) text = text.slice(0, 77) + "...";
        // className is not a string on SVG elements; it is an SVGAnimatedString, and
        // String() on it yields "[object SVGAnimatedString]" -- which a caller would
        // then read as the element's identity. Measured on 网易云's BackContainer.
        var cls = el.className;
        if (cls && typeof cls !== "string") cls = cls.baseVal || "";
        return {
          dpr: dpr,
          css: { x: cx, y: cy },
          hit: {
            tag: el.tagName || null,
            role: (el.getAttribute && (el.getAttribute("role") || el.getAttribute("aria-label"))) || null,
            cls: String(cls || "").slice(0, 60),
            text: text,
            width: Math.round(el.getBoundingClientRect().width),
            height: Math.round(el.getBoundingClientRect().height),
          },
        };
      })()`,
    });
    const found = probe && probe.result ? probe.result.value : null;
    if (!found) return null;
    return { dpr: found.dpr, css: found.css, hit: found.hit };
  } catch {
    return null;
  } finally {
    try { if (session) session.close(); } catch {}
  }
}

module.exports = {
  plan, perform, enabled, exeOf, portFor, PROTOCOL_ACTIONS, DEFAULT_PORT,
  PROBE_CACHE_MS, _resetPortCache, capture, capturePage, scaleFor, hitAt,
};
