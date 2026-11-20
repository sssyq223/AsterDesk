"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { ControlBanner, BANNER_TEXT } = require("./overlay");
const { CursorTheme } = require("./cursor-theme");
const { probe: probeCua, doctor: cuaDoctor, installPreview } = require("./cua");
const { filterRecords, gateRecord, namesMatch, normalize } = require("./policy");
const { resolvePowerShell } = require("./powershell");
const { envFor, compileAsync, UNITS, setCacheDir: setNativeCacheDir } = require("./native-cache");
const { loadCatalog, peekCatalog, matchCatalog, displayStem } = require("./app-catalog");
const routeProtocol = require("./route-protocol");
const { captureWindow, driverMapping, driverPoint } = require("./window-capture");
const { filterElements, queryBudget, queryView } = require("./tree-query");

const PLUGIN_VERSION = "0.5.10";
const START_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 90_000;
const FOCUS_TIMEOUT_MS = 8_000;
// Existing driver fallback's settle delay after an authorized foreground change.
const CAPTURE_SETTLE_MS = 180;
// Desktop input is a lease, not a flag. A flag can be left set by any path that
// forgot to lower it, and nothing downstream can tell "still held" from "nobody
// remembered to lower it" -- which is exactly how a finished session kept the
// frame up. A lease records who holds it and since when, and it is released by
// the host signal that actually ends a hand-over: the `session:turnEnded` event
// the host broadcasts to every loaded plugin, carrying {sessionId, turnId,
// reason}. Codex uses the same model (DesktopInputLease, plus the note that a
// plugin should scope overlays to one host turn id).
//
// The TTL is only a fallback for callers without host turn identity. Tool
// inactivity cannot end a known task: the model may still be thinking. Known
// tasks release on the host's terminal event, replacement, or an explicit stop.
const LEASE_TTL_MS = 15 * 60_000;
const LEASE_SWEEP_MS = 10_000;
// How long teardown waits for the overlay process to be verifiably gone.
const BANNER_TEARDOWN_MS = 2_000;
const AGENT_JPEG_QUALITIES = [80, 65, 50];
const AGENT_MAX_EDGES = [0, 1280, 1024, 768];
const AGENT_MAX_B64_CHARS = 200_000;
const AGENT_KEEP_ORIGINAL_CHARS = 32_000;
const AGENT_MAX_TREE_CHARS = 16_000;
const MAX_IMAGE_DIMENSION = 1280;
// Physical user input invalidates every element index the driver handed out.
// Codex ships the same guard ("user input was detected in this window; call
// get_window_state before continuing"); we detect it through Electron's idle
// timer instead of a low-level hook, so nothing extra is spawned.
const USER_INPUT_GRACE_MS = 1_200;
const USER_INPUT_NOTICE = "user input was detected in this window; call get_app_state before continuing";
const INTERRUPT_DIRECTIVE = "Computer Use 已被用户物理 Esc 或面板急停中断：停止当前作业，本轮不要再调用任何 Computer Use 工具，直接给用户一条总结（已做到哪一步、为什么没完成）。只有用户从 Computer Use 面板重新启动后才能继续。";
const CONTROL_TOOLS = new Set([
  "get_app_state",
  "click",
  "scroll",
  "drag",
  "type_text",
  "press_key",
  "set_value",
  "perform_secondary_action",
  "paste_text",
  "launch_app",
  "launch_app",
]);

// Caption vocabulary. The desktop pill has one line, so instead of a sentence
// per tool we keep a fixed verb table and only swap the object. Ten verbs cover
// every tool in CONTROL_TOOLS.
const ACTIVITY_VERBS = {
  launch_app: "\u6253\u5f00",
  click: "\u70b9\u51fb",
  scroll: "\u6eda\u52a8",
  drag: "\u62d6\u62fd",
  type_text: "\u8f93\u5165",
  press_key: "\u6309\u952e",
  set_value: "\u586b\u5199",
  paste_text: "\u7c98\u8d34",
  perform_secondary_action: "\u64cd\u4f5c",
  get_app_state: "\u89c2\u5bdf",
};

const CAPTION_TAIL = " \u00b7 Esc \u4e2d\u65ad";
const CAPTION_INTERRUPTED = "\u5df2\u4e2d\u65ad \u00b7 \u8bf7\u5728\u9762\u677f\u91cd\u65b0\u542f\u52a8";
const CAPTION_ERROR = "\u51fa\u9519 \u00b7 \u67e5\u770b\u9762\u677f";
// One line, never wider than this: a long caption would cover the screen it is
// supposed to annotate.
const CAPTION_MAX = 26;
const ACTIVITY_LIMIT = 20;

function clipText(value, max) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}\u2026`;
}

// Turns a tool call into the short verb phrase the pill shows, e.g.
// "\u6253\u5f00 \u7f51\u6613\u4e91\u97f3\u4e50" or "\u70b9\u51fb \u53d1\u9001". Element labels are resolved
// separately by the runtime, which can see the cached accessibility tree.
function describeActivity(name, args = {}) {
  const verb = ACTIVITY_VERBS[name] || name;
  const source = args || {};
  let detail = "";
  if (name === "launch_app") detail = clipText(source.name || source.app, 16);
  else if (name === "type_text" || name === "paste_text") detail = source.text ? `\u201c${clipText(source.text, 12)}\u201d` : "";
  else if (name === "press_key") detail = clipText(source.key, 12);
  else if (name === "scroll") {
    detail = source.direction === "up" ? "\u5411\u4e0a" : source.direction === "left" ? "\u5411\u5de6" : source.direction === "right" ? "\u5411\u53f3" : "\u5411\u4e0b";
  } else if (name === "set_value") detail = clipText(source.value, 12);
  else if (Number.isFinite(Number(source.element_index))) detail = `#${Number(source.element_index)}`;
  const app = clipText(source.app || source.name, 16);
  const head = detail ? `${verb} ${detail}` : verb;
  return clipText(app && name !== "launch_app" && !detail ? `${head} ${app}` : head, 22);
}

function pngSize(b64) {
  try {
    const buf = Buffer.from(String(b64 || ""), "base64");
    if (buf.length < 24) return { width: 0, height: 0 };
    if (buf[0] === 0x89 && buf[1] === 0x50) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    return { width: 0, height: 0 };
  } catch {
    return { width: 0, height: 0 };
  }
}

function jpegSize(b64) {
  try {
    const buf = Buffer.from(String(b64 || ""), "base64");
    if (buf.length < 10 || buf[0] !== 0xff || buf[1] !== 0xd8) return { width: 0, height: 0 };
    let i = 2;
    while (i + 8 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      if (i + 3 >= buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return { width: 0, height: 0 };
  } catch {
    return { width: 0, height: 0 };
  }
}

function imageSize(item) {
  if (!item || !item.data) return { width: 0, height: 0 };
  const mime = String(item.mimeType || item.mime_type || "").toLowerCase();
  if (mime.includes("jpeg") || mime.includes("jpg")) {
    const jpeg = jpegSize(item.data);
    if (jpeg.width) return jpeg;
  }
  const png = pngSize(item.data);
  if (png.width) return png;
  return jpegSize(item.data);
}

function tryCompressWithElectron(buf, options = {}) {
  try {
    const { nativeImage } = require("electron");
    const original = nativeImage.createFromBuffer(buf);
    if (!original || original.isEmpty()) return null;
    const src = original.getSize();
    if (!src.width || !src.height) return null;
    const qualities = options.qualities || AGENT_JPEG_QUALITIES;
    const maxEdges = options.maxEdges || AGENT_MAX_EDGES;
    const maxB64 = options.maxB64Chars || AGENT_MAX_B64_CHARS;
    for (const maxEdge of maxEdges) {
      let img = original;
      const edge = Math.max(src.width, src.height);
      if (maxEdge > 0 && edge > maxEdge) {
        const scale = maxEdge / edge;
        img = original.resize({
          width: Math.max(1, Math.round(src.width * scale)),
          height: Math.max(1, Math.round(src.height * scale)),
          quality: "better",
        });
      }
      for (const quality of qualities) {
        const jpeg = img.toJPEG(quality);
        const data = jpeg.toString("base64");
        if (data.length <= maxB64) {
          return { type: "image", mimeType: "image/jpeg", data };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function tryCompressWithPowerShell(buf, options = {}) {
  if (process.platform !== "win32") return null;
  const script = path.join(__dirname, "scripts", "windows-jpeg.ps1");
  if (!fs.existsSync(script)) return null;
  const maxB64 = options.maxB64Chars || AGENT_MAX_B64_CHARS;
  const qualities = options.qualities || AGENT_JPEG_QUALITIES;
  try {
    for (const quality of qualities) {
      const result = spawnSync(resolvePowerShell({
        env: options.env,
        powershellPath: options.powershellPath || (options.env && options.env.powershellPath),
        powershellExe: options.powershellExe || (options.env && options.env.powershellExe),
      }), [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-MaxB64Chars",
        String(maxB64),
        "-Qualities",
        String(quality),
      ], {
        input: buf.toString("base64"),
        encoding: "utf8",
        timeout: 12000,
        windowsHide: true,
        maxBuffer: 2_000_000,
      });
      if (result.status !== 0) continue;
      const line = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (!parsed || !parsed.ok || !parsed.jpeg) continue;
      const data = String(parsed.jpeg);
      if (data.length <= maxB64) return { type: "image", mimeType: "image/jpeg", data };
    }
    return null;
  } catch {
    return null;
  }
}

function compressImageForAgent(item, options = {}) {
  if (!item || !item.data) return null;
  const mime = String(item.mimeType || "image/png");
  const data = String(item.data);
  const keepOriginalChars = options.keepOriginalChars != null ? options.keepOriginalChars : AGENT_KEEP_ORIGINAL_CHARS;
  const maxB64 = options.maxB64Chars || AGENT_MAX_B64_CHARS;
  if (keepOriginalChars > 0 && data.length <= keepOriginalChars) {
    return { type: "image", mimeType: mime, data };
  }
  if ((mime === "image/jpeg" || mime === "image/jpg") && data.length <= maxB64 && !options.forceJpeg) {
    return { type: "image", mimeType: "image/jpeg", data };
  }
  const buf = Buffer.from(data, "base64");
  const compressed = tryCompressWithElectron(buf, options) || tryCompressWithPowerShell(buf, options);
  if (compressed && compressed.data.length < data.length) return compressed;
  if (data.length <= maxB64) {
    return { type: "image", mimeType: mime, data };
  }
  return compressed;
}

function parseRegion(region) {
  if (!region || typeof region !== "object") return null;
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(value => typeof value === "number" && Number.isFinite(value)) ||
      x < 0 || y < 0 || width < 2 || height < 2) return null;
  return { x, y, width, height };
}


function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function textFromResult(result) {
  const content = Array.isArray(result && result.content) ? result.content : [];
  return content.filter((item) => item && item.type === "text").map((item) => String(item.text || "")).join("\n");
}

function imageFromResult(result) {
  const content = Array.isArray(result && result.content) ? result.content : [];
  const fromContent = content.find((item) => item && item.type === "image" && item.data);
  if (fromContent) {
    return {
      type: "image",
      mimeType: fromContent.mimeType || fromContent.mime_type || "image/png",
      data: String(fromContent.data),
    };
  }
  const structured = structuredOf(result);
  const data =
    structured.screenshot_png_b64 ||
    structured.screenshot_png_base64 ||
    structured.screenshot_base64 ||
    (typeof structured.screenshot === "string" ? structured.screenshot : null);
  if (!data) return null;
  return {
    type: "image",
    mimeType: structured.screenshot_mime_type || structured.mimeType || "image/png",
    data: String(data),
  };
}

function structuredOf(result) {
  return (result && result.structuredContent) || {};
}

// Kept lazy: decoding a PNG costs a few milliseconds, and observations that
// carry no screenshot must not pay for it.
function captureHealthModule() {
  try {
    return require("./capture-health");
  } catch {
    return null;
  }
}

// Which executable to classify. The target may have been remembered from
// list_apps (full path) or named directly by the caller ("cloudmusic.exe");
// capture-health resolves a bare name through the installed-app catalog
// without spawning anything.
function captureCandidates(args, target) {
  const out = [];
  for (const source of [target || {}, args || {}]) {
    for (const key of ["executable_path", "exe_path", "process_path", "process_name", "exe", "app"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) out.push(value.trim());
    }
  }
  return out;
}

function assessScreenshot(image, args, target, options = {}) {
  const module = captureHealthModule();
  if (!module) return null;
  try {
    return module.assessCapture(image, { candidates: captureCandidates(args, target),
      foreground: options.foreground === true });
  } catch {
    return null;
  }
}

function captureNote(health) {
  if (!health) return null;
  const module = captureHealthModule();
  if (!module) return null;
  try {
    return module.captureNote(health);
  } catch {
    return null;
  }
}

function runtimeError(code, message, delivery = "unknown") {
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { code, delivery } };
}

function normalizeActionResult(result, action) {
  result = result && typeof result === "object" ? result : runtimeError("empty_result", "Empty runtime result");
  const s = structuredOf(result);
  const readOnly = !CONTROL_TOOLS.has(action) || action === "get_app_state";
  let delivery = readOnly ? "not_sent" : "unknown";
  if (!readOnly) {
    if (Number.isInteger(s.sent) && s.sent >= 0) {
      delivery = s.sent === 0 ? "not_sent"
        : Number.isInteger(s.expected) && s.expected > s.sent ? "partial"
        : s.expected === s.sent ? "sent" : "unknown";
    } else if (["sent", "not_sent", "partial", "unknown"].includes(s.delivery)) delivery = s.delivery;
    else if (s.transport_sent === true) delivery = "sent";
    else if (s.transport_sent === false) delivery = "not_sent";
  }
  // Driver verified/effect=confirmed often means Invoke succeeded, not that the
  // UI changed or the user's business goal succeeded. Never promote those flags.
  const uiChange = ["changed", "unchanged"].includes(s.ui_change) ? s.ui_change : "unknown";
  const matched = action === "get_app_state" && s.wait?.status === "matched" && Array.isArray(s.wait.evidence) && s.wait.evidence.length > 0;
  const evidence = [];
  if (Number.isInteger(s.sent)) evidence.push({ kind: "transport", sent: s.sent, expected: s.expected });
  if (uiChange !== "unknown") evidence.push({ kind: "ui_change", value: uiChange });
  if (matched) evidence.push(...s.wait.evidence);
  if (s.window_verification?.status === "absent" && s.window_verification.source === "list_windows") {
    evidence.push({ kind: "target_window_absent", ...s.window_verification });
  }
  return { ...result, structuredContent: { ...s, action_result: {
    schema_version: 1, action, delivery, ui_change: uiChange,
    goal: matched ? "confirmed" : "unconfirmed",
    retry_safe: s.do_not_retry !== true && s.retry_safe !== false && s.code !== "stopped_by_user" && (readOnly || delivery === "not_sent"), evidence,
    next_step: nextStepFor(action, delivery, uiChange, s, readOnly),
  } } };
}

// A refusal has to name the way out, otherwise the caller's only option is to
// repeat itself. `delivery=not_sent` alone does not say whether the answer is
// "dismiss the dialog", "re-observe" or "just try again".
function nextStepFor(action, delivery, uiChange, s, readOnly) {
  if (s.do_not_retry === true || s.code === "stopped_by_user") return "stop";
  if (["foreground_unavailable", "foreground_mismatch", "observation_required"].includes(s.code)) return "observe";
  if (readOnly) return "continue";
  if (delivery === "not_sent") {
    if (s.code === "click_blocked") return "dismiss_blocker";
    if (s.code === "target_unpositioned" || s.code === "target_not_found") return "observe";
    if (s.code === "target_disabled") return "observe";
    return "retry";
  }
  // Delivered but unverified: the only honest instruction is to look.
  if (uiChange === "unchanged") return "observe";
  return "continue";
}

function validateStateArgs(args) {
  if (args.activate !== undefined && typeof args.activate !== "boolean") return "activate must be a boolean";
  if (args.activate && (args.wait_for !== undefined || args.read_value !== undefined)) return "activate cannot be combined with a read-only wait or read_value";
  if ([false, "false"].includes(args.include_screenshot) && [false, "false"].includes(args.include_tree)) return "include_screenshot and include_tree cannot both be false";
  if (args.refresh !== undefined && typeof args.refresh !== "boolean") return "refresh must be a boolean";
  for (const [key, min, max] of [["wait_timeout_ms", 0, 30000], ["poll_interval_ms", 100, 5000]]) {
    if (args[key] !== undefined && (typeof args[key] !== "number" || !Number.isFinite(args[key]) || args[key] < min || args[key] > max)) return `${key} must be between ${min} and ${max}`;
  }
  if (args.wait_for === undefined) return null;
  const p = args.wait_for;
  if (!p || typeof p !== "object" || Array.isArray(p)) return "wait_for must be an object";
  if (Object.keys(p).some((key) => !["kind", "text", "name", "role", "value", "baseline"].includes(key))) return "unknown wait_for field";
  if (!["text_present", "text_absent", "value_equals", "value_changed"].includes(p.kind)) return "invalid wait_for.kind";
  for (const key of ["text", "name", "role", "value", "baseline"]) if (p[key] !== undefined && typeof p[key] !== "string") return `wait_for.${key} must be a string`;
  if (p.kind.startsWith("text_") && !p.text?.trim()) return "wait_for.text is required and must be nonempty";
  if (p.kind.startsWith("value_") && !p.name?.trim()) return "wait_for.name is required and must be nonempty";
  if (p.kind === "value_equals" && p.value === undefined) return "wait_for.value is required";
  if (p.kind === "value_changed" && p.baseline === undefined) return "wait_for.baseline is required";
  return null;
}

function refusalCode(result) {
  const s = structuredOf(result);
  if (s && s.refusal && typeof s.refusal.code === "string") return s.refusal.code;
  return "";
}
function captureFailed(result) {
  const s = structuredOf(result);
  return !result || result.isError || result.ok === false || s.ok === false || s.success === false
    || Boolean(s.error || s.error_code) || /^(failed|error|unavailable)$/i.test(String(s.status || s.tree_status || result.status || ""));
}

function evaluateWait(result, predicate, maxElements, maxDepth) {
  const s = structuredOf(result);
  if (captureFailed(result) || !Array.isArray(s.elements)) return { matched: false, reason: "capture_failed", evidence: [] };
  const lower = (value) => String(value ?? "").toLowerCase();
  const candidates = s.elements.filter((el) => el
    && (predicate.name === undefined || lower(el.name ?? el.label) === lower(predicate.name))
    && (predicate.role === undefined || lower(el.role) === lower(predicate.role)));
  const complete = completeFreshTree(result, maxElements, maxDepth, true);
  let matched = false;
  let hits = [];
  if (predicate.kind.startsWith("text_")) {
    hits = candidates.filter((el) => [el.name, el.label, el.text, el.value].some((v) => v != null && lower(v).includes(lower(predicate.text))));
    matched = predicate.kind === "text_present" ? hits.length > 0 : complete && hits.length === 0;
  } else {
    hits = candidates;
    matched = complete && hits.length === 1 && hits[0].value != null
      && (predicate.kind === "value_equals" ? String(hits[0].value) === predicate.value : String(hits[0].value) !== predicate.baseline);
  }
  let reason = "predicate_not_matched";
  if (matched) reason = "predicate_matched";
  else if (!complete) reason = "incomplete_tree";
  else if (predicate.kind.startsWith("value_")) {
    if (hits.length === 0) reason = "target_missing";
    else if (hits.length > 1) reason = "ambiguous_target";
    else if (hits[0].value == null) reason = "value_missing";
  }
  return { matched, reason,
    evidence: matched ? [{ kind: "wait_predicate", predicate: { ...predicate }, observation_id: s.observation_id,
      tree_version: s.tree_version, matches: hits.map((el) => ({ element_index: el.element_index, name: el.name ?? el.label, role: el.role, value: el.value })) }] : [] };
}

function observationFields(cached) {
  return Object.fromEntries(["observation_id", "image_version", "tree_version", "image_captured_at", "tree_captured_at", "tree_actionable", "snapshot_actionable", "pid", "window_id"].map((key) => [key, cached[key] ?? null]));
}

function observationText(cached) {
  return Object.entries(observationFields(cached)).map(([key, value]) => `${key}=${value}`).join(" ");
}
// True when a requested channel was not refreshed and its timestamp is
// inherited from an earlier capture; surfaced so a fresh image never implies
// a fresh tree (or vice versa).
function stalenessFields(state) {
  const out = {};
  if (state && state.tree_stale === true) out.tree_stale = true;
  if (state && state.image_stale === true) out.image_stale = true;
  return out;
}

function trimTreeText(text) {
  let out = String(text || "");
  if (out.length <= AGENT_MAX_TREE_CHARS) return out;
  const cut = out.slice(0, AGENT_MAX_TREE_CHARS);
  const lastNl = cut.lastIndexOf("\n");
  const omitted = out.length - AGENT_MAX_TREE_CHARS;
  return `${lastNl > 0 ? cut.slice(0, lastNl) : cut}\n... [tree truncated, ${omitted} chars omitted; use query= or include_screenshot=false]`;
}

function compactElements(elements) {
  if (!Array.isArray(elements) || !elements.length) return "";
  return elements.map((el) => {
    const idx = el.element_index != null ? el.element_index : "?";
    const role = el.role || "";
    let label = String(el.label || el.value || "");
    if (label.length > 80) label = `${label.slice(0, 77)}...`;
    const actions = Array.isArray(el.actions) && el.actions.length ? ` {${el.actions.join(",")}}` : "";
    return `[${idx}] ${role} ${label}${actions}`.trim();
  }).join("\n");
}

function elementFrame(el) {
  const f = (el && (el.frame || el.bounds || el.rect)) || {};
  const x = Number(f.x ?? f.left ?? 0);
  const y = Number(f.y ?? f.top ?? 0);
  const w = Number(f.w ?? f.width ?? 0);
  const h = Number(f.h ?? f.height ?? 0);
  if (![x, y, w, h].every(Number.isFinite) || w < 2 || h < 2) return null;
  return { x, y, w, h, area: w * h };
}

function originFromBounds(bounds) {
  if (!bounds || typeof bounds !== "object") return null;
  const x = Number(bounds.x ?? bounds.left);
  const y = Number(bounds.y ?? bounds.top);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function localizeElements(elements, origin) {
  if (!Array.isArray(elements)) return [];
  if (!origin) return elements;
  return elements.map((el) => {
    const f = elementFrame(el);
    if (!f) return el;
    return { ...el, frame: { x: f.x - origin.x, y: f.y - origin.y, w: f.w, h: f.h } };
  });
}

function mergeTreeCache(prev, incoming, opts = {}) {
  const hasPrev = Array.isArray(prev && prev.elements) && prev.elements.length > 0;
  if (opts.query && hasPrev) {
    return { elements: prev.elements, snapshot_id: prev.snapshot_id, kept: true };
  }
  if (opts.includeTree === false && hasPrev) {
    return { elements: prev.elements, snapshot_id: opts.snapshotId || prev.snapshot_id, kept: true };
  }
  return {
    elements: localizeElements(incoming, opts.origin),
    snapshot_id: opts.snapshotId,
    kept: false,
  };
}

const AX_CLICK_ROLES = new Set([
  "button",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tabitem",
  "tab",
  "checkbox",
  "radiobutton",
  "radio",
  "hyperlink",
  "link",
  "splitbutton",
  "combobox",
]);

const AX_CLICK_SKIP = new Set([
  "document",
  "pane",
  "list",
  "window",
  "titlebar",
  "scrollbar",
  "thumb",
  "separator",
  "image",
  "group",
  "custom",
  "datagrid",
  "table",
  "text",
  "edit",
  "editor",
  "documenttext",
]);

function shouldUpgradePixelToAx(el) {
  if (!el) return false;
  const role = String(el.role || "").toLowerCase();
  if (AX_CLICK_SKIP.has(role)) return false;
  if (AX_CLICK_ROLES.has(role)) return true;
  const actions = Array.isArray(el.actions) ? el.actions.map((item) => String(item).toLowerCase()) : [];
  return actions.includes("invoke") || actions.includes("select") || actions.includes("toggle");
}

function hitTestElement(elements, x, y) {
  if (!Array.isArray(elements) || !elements.length) return null;
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  let best = null;
  let bestArea = Infinity;
  for (const el of elements) {
    if (!el || el.enabled === false) continue;
    const frame = elementFrame(el);
    if (!frame) continue;
    if (px < frame.x || py < frame.y || px > frame.x + frame.w || py > frame.y + frame.h) continue;
    const role = String(el.role || "").toLowerCase();
    if (AX_CLICK_SKIP.has(role)) continue;
    if (frame.area < bestArea) {
      bestArea = frame.area;
      best = el;
    }
  }
  return best;
}

// A screenshot coordinate is not a native pixel. Captures are downscaled to fit the
// driver's dimension cap, while element frames are stored in native window pixels,
// so hit-testing an image point directly against those frames picks the wrong
// control as soon as the window is larger than the cap. That is not a cosmetic
// error: the pixel-to-AX upgrade would then invoke a control the caller never
// pointed at. Convert for the hit test only; the driver is still given image
// coordinates, because that is the space the caller reads them from.
function imageToNativePoint(cached, x, y) {
  // Number(null) and Number("") are both 0, which would silently mean "the top left
  // corner". A coordinate that was never supplied must not become one.
  if (x == null || y == null || x === "" || y === "") return null;
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  if (cached?.capture_source === "wgc") {
    const mapped = driverPoint(cached, x, y);
    const bounds = cached._driverImage?.bounds;
    const elements = cached.element_window_bounds;
    if (!mapped || !bounds || !elements || bounds.x !== elements.x || bounds.y !== elements.y
      || bounds.width !== Number(elements.width ?? elements.w) || bounds.height !== Number(elements.height ?? elements.h)) return null;
    return { x: mapped.x * bounds.width / cached._driverImage.width, y: mapped.y * bounds.height / cached._driverImage.height };
  }
  const bounds = (cached && cached.window_bounds) || null;
  const frameW = bounds ? Number(bounds.width ?? bounds.w) : NaN;
  const frameH = bounds ? Number(bounds.height ?? bounds.h) : NaN;
  const shotW = Number(cached && cached.screenshot_width);
  const shotH = Number(cached && cached.screenshot_height);
  if (!Number.isFinite(frameW) || frameW <= 0 || !Number.isFinite(shotW) || shotW <= 0) {
    return { x: px, y: py };
  }
  const scaleX = frameW / shotW;
  const scaleY = Number.isFinite(frameH) && frameH > 0 && Number.isFinite(shotH) && shotH > 0
    ? frameH / shotH
    : scaleX;
  return { x: px * scaleX, y: py * scaleY };
}

function describeHit(el, via) {
  if (!el) return via === "pixel" ? "hit=none (pixel)" : "";
  const role = el.role || "";
  let label = String(el.label || el.value || "");
  if (label.length > 60) label = `${label.slice(0, 57)}...`;
  const idx = el.element_index != null ? el.element_index : "?";
  return `hit=[${idx}] ${role} ${label} via=${via || "ax"}`.trim();
}

function annotateHit(result, el, via) {
  const desc = describeHit(el, via);
  if (!desc || !result || typeof result !== "object") return result;
  const content = Array.isArray(result.content) ? result.content.map((item) => ({ ...item })) : [];
  const textItem = content.find((item) => item && item.type === "text");
  if (textItem) textItem.text = `${String(textItem.text || "").trim()}. ${desc}`;
  else content.unshift({ type: "text", text: desc });
  return { ...result, content };
}

// The same line, when the page -- not the accessibility tree -- is what knows what
// was under the point. Kept as a separate formatter because the two descriptions
// carry different evidence: an AX element has an index the caller can reuse, a DOM
// node has a tag and its own text but no index in the tree we published.
//
// The wording stops at "this is what is there". It does not suggest a gesture: on a
// rendered page the same DOM shape can want one press or two, and that is the
// caller's call to make from what it sees happen.

// Identifies the window an executable path belongs to. app and pid alone are not enough:
// a process can own several windows, and the path describes the process while everything
// else here describes one window. window_id is included when known and omitted when not,
// so a path learned for one window never answers for another.
function executableKey(target) {
  if (!target) return "";
  const app = normalize(target.app || "");
  const pid = Number(target.pid);
  const windowId = Number(target.window_id);
  if (!app && !(Number.isSafeInteger(pid) && pid > 0)) return "";
  const parts = [app || "-", Number.isSafeInteger(pid) && pid > 0 ? String(pid) : "-"];
  if (Number.isSafeInteger(windowId) && windowId > 0) parts.push(String(windowId));
  return parts.join(":");
}
function describeDomHit(found) {
  if (!found || !found.hit) return "";
  const h = found.hit;
  const role = h.role ? ` ${h.role}` : "";
  const text = String(h.text || "");
  const label = text.length > 60 ? `${text.slice(0, 57)}...` : text;
  const size = h.width > 0 && h.height > 0 ? ` ${h.width}x${h.height}` : "";
  return `hit=${h.tag || "?"}${role}${size} "${label}" via=protocol`;
}

const EDIT_ROLES = new Set([
  "document",
  "edit",
  "editor",
  "text",
  "textbox",
  "documenttext",
  "richedit",
  "combobox",
]);
const SKIP_EDIT_ROLES = new Set([
  "button",
  "menu",
  "menuitem",
  "menubar",
  "tab",
  "toolbar",
  "titlebar",
  "image",
  "scrollbar",
  "thumb",
  "separator",
  "hyperlink",
  "link",
]);

function pickEditableElement(elements) {
  if (!Array.isArray(elements) || !elements.length) return null;
  let best = null;
  let bestScore = 0;
  for (const el of elements) {
    if (!el || el.element_index == null || el.enabled === false) continue;
    const role = String(el.role || "").toLowerCase();
    const label = String(el.label || "").toLowerCase();
    const actions = Array.isArray(el.actions) ? el.actions.map((item) => String(item).toLowerCase()) : [];
    let score = 0;
    if (el.has_keyboard_focus || el.focused || el.keyboard_focus) score += 50;
    if (EDIT_ROLES.has(role)) score += 30;
    if (actions.some((item) => item.includes("setvalue") || item === "value" || item.includes("text"))) score += 20;
    if (/document|editor|text editor|contents|rich text/.test(label)) score += 15;
    if (SKIP_EDIT_ROLES.has(role)) score -= 50;
    const frame = el.frame || {};
    const width = Number(frame.w || frame.width || 0);
    const height = Number(frame.h || frame.height || 0);
    if (width > 0 && height > 0) score += Math.min(25, Math.floor((width * height) / 40000));
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return bestScore >= 20 ? best : null;
}

function isTypeIndexError(result) {
  const text = `${textFromResult(result)}\n${JSON.stringify(structuredOf(result))}`;
  return /element_index/i.test(text) && /xaml|winui|uwp|valuepattern|setvalue|requires? element/i.test(text);
}

function isBackgroundUnavailable(result) {
  const structured = structuredOf(result);
  const code = String(structured.code || structured.error_code || structured.error || "");
  const rec = structured.escalation && structured.escalation.recommended
    ? String(structured.escalation.recommended)
    : "";
  const text = `${textFromResult(result)}\n${JSON.stringify(structured)}`;
  const blob = `${code}\n${rec}\n${text}`;
  if (/background_unavailable/i.test(blob)) return true;
  if (/background coordinate injection cannot reach/i.test(blob)) return true;
  if (/coordinate injection cannot reach this target/i.test(blob)) return true;
  if (/cannot reach this target/i.test(blob) && /background|foreground|occlud/i.test(blob)) return true;
  if (/escalate to delivery_mode/i.test(blob)) return true;
  if (/occlud/i.test(blob) && /background/i.test(blob)) return true;
  if (/^foreground$/i.test(rec.trim())) return true;
  return false;
}

const OVERLAY_LABEL_RE = /删除记录|查看详情|设置提醒|分享此记录|复制记录链接|智能总结|向上插入|向下插入/;
const CHROME_MENU_RE = /重新加载|reload|另存为|save as|检查|inspect|查看网页源代码/;
const OVERLAY_KEYS = new Set(["escape", "return", "down", "up", "left", "right", "delete", "insert", "tab", "end", "home", "pageup", "pagedown", "menu", "f10"]);
const NATIVE_MENU_CONTEXT_MS = 30_000;
const MENU_NAV_KEYS = new Set(["escape", "return", "down", "up", "left", "right", "end", "home", "pageup", "pagedown", "tab", "space"]);
const WINDOWS_NATIVE_NAV_KEYS = new Set(["right", "left", "up", "down", "home", "end", "pageup", "pagedown", "tab", "return"]);
// A fresh tree is only a guard, never proof that an OS key had an effect. At
// driver caps, absence of an editor/menu is inconclusive even without a flag.
function completeFreshTree(result, maxElements = 400, maxDepth = 20, allowEmpty = false) {
  const structured = structuredOf(result);
  const elements = structured.elements;
  if (captureFailed(result) || !Array.isArray(elements) || (!allowEmpty && !elements.length)
    || elements.length >= maxElements || structured.query || structured.query_local) return false;
  function incomplete(value, nesting = 0) {
    if (!value || typeof value !== "object") return false;
    if (nesting > 64) return true;
    return Object.entries(value).some(([key, item]) => {
      const name = key.replace(/[_-]/g, "").toLowerCase();
      const flagged = item != null && item !== false && item !== 0 && item !== "" && item !== "false";
      if (/error|unavailable|degrad|truncat|incomplete|partial|(limit|cap)(reached|hit|exceeded)|limited|capped|hasmore/.test(name) && flagged) return true;
      if (/(complete|full|fulltree)$/.test(name) && (item === false || item === "false")) return true;
      if (/depthreached$/.test(name) && (item === true || item === "true")) return true;
      if (/^(status|treestatus)$/.test(name) && /error|degrad|truncat|incomplete|partial/i.test(String(item))) return true;
      if (/^(depth|treedepth|level|depthreached|maxdepthreached)$/.test(name) && Number(item) >= maxDepth) return true;
      return typeof item === "object" && incomplete(item, nesting + 1);
    });
  }
  return !incomplete(structured) && !incomplete({ ...result, structuredContent: undefined, content: undefined });
}

function treeHasMenu(elements) {
  return treeHasContextOverlay(elements) || elements.some((el) => el && !isWindowChromeMenu(el)
    && /^menu(item(checkbox|radio)?)?$/i.test(String(el.role || "")));
}

function treeHasContextOverlay(elements) {
  if (!Array.isArray(elements) || !elements.length) return false;
  let hits = 0;
  let deleteHit = false;
  for (const el of elements) {
    if (!el) continue;
    const blob = `${el.label || ""} ${el.value || ""}`;
    if (CHROME_MENU_RE.test(blob)) continue;
    if (OVERLAY_LABEL_RE.test(blob)) {
      hits += 1;
      if (/删除记录/.test(blob)) deleteHit = true;
    }
  }
  return hits >= 2 || deleteHit;
}

function clickTargetsOverlay(hit, elements, mouseButton) {
  if (String(mouseButton || "left").toLowerCase() === "right") return false;
  if (!treeHasContextOverlay(elements)) return false;
  if (!hit) return false;
  return OVERLAY_LABEL_RE.test(`${hit.label || ""} ${hit.value || ""}`);
}

function isUnverifiedAction(result) {
  if (!result) return true;
  if (result.isError) return true;
  const structured = structuredOf(result);
  if (structured.verified === true || structured.effect === "confirmed") return false;
  if (structured.effect === "unverifiable") return true;
  if (structured.verified === false || structured.effect === "suspected_noop") return true;
  return false;
}

function overlayKeyAction(parsed) {
  if (!nativeKeyChord(parsed)) return false;
  return parsed.kind === "hotkey" || OVERLAY_KEYS.has(parsed.key);
}

function isContextMenuKey(parsed) {
  if (!parsed) return false;
  if (parsed.kind === "press_key") return parsed.key === "menu";
  const keys = parsed.keys || [];
  return keys.includes("menu") || (keys.includes("shift") && keys.includes("f10"));
}

function isCellEditorMarker(el) {
  if (!el) return false;
  const blob = `${el.role || ""} ${el.label || ""} ${el.value || ""} ${el.name || ""}`;
  return /BITABLE_TEXT_EDITOR|number-editor-input|ai-cell-toolbar/i.test(blob);
}

function editorMarkerUnavailable(el) {
  const on = (value) => value === true || value === 1 || value === "true" || value === "1";
  const off = (value) => value === false || value === 0 || value === "false" || value === "0";
  return on(el.hidden) || off(el.visible) || off(el.enabled) || on(el.disabled)
    || on(el.is_hidden) || off(el.is_visible) || off(el.is_enabled);
}

function markerText(el) {
  if (!el) return "";
  return [el.name, el.label, el.value, el.text].map((value) => String(value ?? "").trim()).find(Boolean) || "";
}
// The title-bar system menu item ("系统" / "System") is resident window chrome,
// not a context menu or editing popup; it must never feed cancellation or
// native-menu evidence (AX-less game windows expose only this chrome).
const WINDOW_CHROME_MENU_NAME_RE = /^(系统|系统菜单|system)$/i;
function isWindowChromeMenu(el) {
  if (!el) return false;
  const role = String(el.role || "").replace(/[ _-]/g, "").toLowerCase();
  if (!/^menu(item(checkbox|radio)?)?$/.test(role)) return false;
  return WINDOW_CHROME_MENU_NAME_RE.test(markerText(el));
}


function cancellationMarkerKind(el) {
  if (!el || isWindowChromeMenu(el)) return null;
  const role = String(el.role || "").replace(/[ _-]/g, "").toLowerCase();
  const blob = `${el.role || ""} ${el.label || ""} ${el.value || ""} ${el.name || ""}`;
  if (/BITABLE_TEXT_EDITOR|number-editor-input/i.test(blob)) return "cell_editor";
  if (/ai-cell-toolbar/i.test(blob)) return "editor_toolbar";
  if (role === "edit" && markerText(el) === "查找或创建选项") return "option_popup";
  const expanded = el.expanded === true || el.is_expanded === true || el.aria_expanded === true
    || el.expanded === "true" || el.is_expanded === "true" || el.aria_expanded === "true";
  const active = el.focused === true || el.has_keyboard_focus === true || el.hasKeyboardFocus === true
    || el.contains_focus === true || el.active === true || el.is_active === true;
  if (role === "combobox" && expanded && active) return "expanded_combobox";
  if (role === "listbox" && active) return "listbox_popup";
  if (role === "dialog" && (active || el.modal === true || el.is_modal === true)) return "dialog";
  if (/^menu(item(checkbox|radio)?)?$/.test(role) && (el.in_web_content !== true || active)) return "context_menu";
  return null;
}

function cancellationEvidence(elements) {
  if (!Array.isArray(elements)) return { kind: "none", markers: [], unavailable: [] };
  const candidates = elements.map((el) => ({ el, kind: cancellationMarkerKind(el) })).filter((item) => item.kind);
  const unavailable = candidates.filter(({ el }) => editorMarkerUnavailable(el));
  const visible = candidates.filter(({ el }) => !editorMarkerUnavailable(el));
  const markers = visible.map(({ el, kind }) => ({
    kind, role: el.role || null, name: markerText(el) || null,
    element_index: el.element_index ?? null,
  }));
  const kinds = [...new Set(markers.map((marker) => marker.kind))];
  return { kind: kinds.length === 0 ? "none" : kinds.length === 1 ? kinds[0] : "multiple", markers, unavailable };
}

function normalizeMarkerName(name) {
  return String(name || "").replace(/[_-]?(?:[0-9a-z]{6,}|\d+)$/i, "");
}

function markerSignature(marker) {
  return `${marker.kind}|${marker.role || ""}|${normalizeMarkerName(marker.name)}`;
}

function treeSignature(elements) {
  if (!Array.isArray(elements)) return null;
  const parts = elements.map((el) => `${(el && el.role) || ""}:${(el && (el.name ?? el.label)) ?? ""}`).sort();
  let hash = 0x811c9dc5;
  const text = parts.join("\n");
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return { count: elements.length, hash };
}

function treeHasCellEditor(elements) {
  if (!Array.isArray(elements) || !elements.length) return false;
  return elements.some((el) => isCellEditorMarker(el) && !editorMarkerUnavailable(el));
}

function responseFlaggedUnhealthy(result) {
  function scan(value, nesting = 0) {
    if (!value || typeof value !== "object") return false;
    if (nesting > 64) return true;
    return Object.entries(value).some(([key, item]) => {
      // tree_stale/image_stale are informational freshness annotations added by
      // _getAppState, not capture health flags; they must not poison the guard.
      if (key === "content" || key === "elements" || key === "tree_markdown"
        || key === "tree_stale" || key === "image_stale") return false;
      const name = key.replace(/[_-]/g, "").toLowerCase();
      const flagged = item != null && item !== false && item !== 0 && item !== "" && item !== "false";
      if (/error|unavailable|degrad|stale/.test(name) && flagged) return true;
      if (/^(status|treestatus|capturestatus)$/.test(name) && /degrad|failed|error|unavailable|stale/i.test(String(item))) return true;
      if (/^(ok|success)$/.test(name) && item === false) return true;
      if (/^(cached|fromcache|cachehit|querylocal)$/.test(name) && flagged) return true;
      if (name === "fresh" && item === false) return true;
      if (/^(source|treesource)$/.test(name) && /^(cache|cached)$/i.test(String(item))) return true;
      return typeof item === "object" && scan(item, nesting + 1);
    });
  }
  return scan(result);
}

function nestedTargetMismatch(value, target, nesting = 0) {
  if (!value || typeof value !== "object" || nesting > 64) return false;
  return Object.entries(value).some(([key, item]) => {
    if (key === "elements" || key === "content" || key === "tree_markdown") return false;
    const name = key.replace(/[_-]/g, "").toLowerCase();
    if (/^(pid|targetpid|capturepid)$/.test(name) && Number.isFinite(Number(item)) && Number(item) !== Number(target.pid)) return true;
    if (/^(windowid|targetwindowid|capturewindowid|hwnd|targethwnd)$/.test(name) && Number.isFinite(Number(item)) && Number(item) !== Number(target.window_id)) return true;
    return typeof item === "object" && nestedTargetMismatch(item, target, nesting + 1);
  });
}

// Explicit indices need a fresh, target-bound capture, not proof that every
// control was enumerated. Cancellation/navigation still use liveTreeGuard.
function explicitSnapshotTrusted(result, target) {
  const s = structuredOf(result);
  return !captureFailed(result) && !responseFlaggedUnhealthy(result)
    && Array.isArray(s.elements) && !s.query && !s.query_local && s.tree_stale !== true
    && s._capture_target_match !== false && !nestedTargetMismatch(result, target);
}

function validElementIndex(value) {
  return (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
}

function elementAvailable(el, requireExplicit) {
  const on = (v) => v === true || v === 1 || v === "true" || v === "1";
  const off = (v) => v === false || v === 0 || v === "false" || v === "0";
  const enabled = [el.enabled, el.is_enabled];
  const visible = [el.visible, el.is_visible];
  const offscreen = [el.offscreen, el.is_offscreen, el.is_off_screen];
  if (editorMarkerUnavailable(el) || offscreen.some(on)
    || [el.password, el.is_password, el.isPassword, el.protected, el.is_protected].some(on)) return false;
  // CUA Office snapshots omit visibility flags even for valid token-bound controls.
  // Explicit hidden/disabled/offscreen values above still reject the element.
  return !requireExplicit || enabled.some(on);
}

function uiaCaptureTimeout(result) {
  const s = structuredOf(result);
  if (!result?.message && !captureFailed(result) && !responseFlaggedUnhealthy(result)) return false;
  const text = typeof result?.message === "string" ? `${result.code || ""} ${result.message}`
    : JSON.stringify({ ...s, elements: undefined, tree_markdown: undefined,
      content: (result?.content || []).filter((item) => item.type === "text") });
  return /timed[ _-]?out|timeout|provider.{0,80}unresponsive|unresponsive.{0,80}provider/i.test(text);
}

// A timed-out tree can accompany a valid driver frame. Retain only independently
// verified capture fields; no element token or tree status crosses this boundary.
function driverFrameForWgc(result, target, shot) {
  const s = structuredOf(result);
  const stale = s.cached === true || s.from_cache === true || s.cache_hit === true
    || s.fresh === false || s.image_stale === true || /^(cache|cached)$/i.test(String(s.source || ""));
  if ((captureFailed(result) && !uiaCaptureTimeout(result)) || stale
    || s._capture_target_match === false || nestedTargetMismatch(result, target)
    || Number(s.pid) !== Number(target.pid) || Number(s.window_id) !== Number(target.window_id)) return null;
  const image = imageFromResult(result);
  const mapping = driverMapping(shot, s, image);
  if (!mapping) return null;
  return { content: [image], structuredContent: {
    pid: Number(s.pid), window_id: Number(s.window_id), window_bounds: { ...mapping.bounds },
    screenshot_width: mapping.width, screenshot_height: mapping.height,
    ...(s.capture_id ? { capture_id: s.capture_id } : {}),
  } };
}

function liveTreeGuard(result, target) {
  const structured = structuredOf(result);
  if (captureFailed(result)) return { usable: false, reason: "capture_failed", elements: [] };
  if (responseFlaggedUnhealthy(result)) return { usable: false, reason: "capture_unhealthy", elements: [] };
  if (!Array.isArray(structured.elements)) return { usable: false, reason: "tree_missing", elements: [] };
  const cached = structured.cached === true || structured.from_cache === true || structured.cache_hit === true
    || structured.fresh === false || /^(cache|cached)$/i.test(String(structured.source || structured.tree_source || ""));
  if (structured.query || structured.query_local || cached) {
    return { usable: false, reason: structured.query || structured.query_local ? "filtered_tree" : "cached_tree", elements: [] };
  }
  if (structured._capture_target_match === false || nestedTargetMismatch(structured, target)) {
    return { usable: false, reason: "foreign_target", elements: [] };
  }
  const evidence = cancellationEvidence(structured.elements);
  if (evidence.unavailable.length) {
    return { usable: false, reason: "cancellation_marker_hidden_or_disabled", elements: [] };
  }
  return {
    usable: true,
    reason: "live_tree",
    elements: structured.elements,
    editor: treeHasCellEditor(structured.elements),
    cancellation: { kind: evidence.kind, markers: evidence.markers },
    complete: completeFreshTree(result, 400, 20, true),
  };
}

function liveGuardBlocked(code, message, reason) {
  const result = runtimeError(code, message, "not_sent");
  result.structuredContent.guard_reason = reason;
  return result;
}

function annotateOverlayUnverified(result) {
  if (!result || typeof result !== "object") return result;
  const structured = { ...structuredOf(result), overlay_unverified: true, delivery_mode: structuredOf(result).delivery_mode || "foreground" };
  const content = Array.isArray(result.content) ? result.content.map((item) => ({ ...item })) : [];
  const textItem = content.find((item) => item && item.type === "text");
  const extra = "overlay_unverified. Do not click this menu again; use keys or stop.";
  if (textItem) textItem.text = `${String(textItem.text || "").trim()}. ${extra}`;
  else content.unshift({ type: "text", text: extra });
  return { ...result, content, structuredContent: structured };
}


// Compatibility export: uncertain delivery must never authorize a second paste.
function needsPasteFallback() { return false; }

// Caller-selected delivery (schema delivery_mode): still a single attempt; the
// foreground choice only prepares the target window before that attempt.
function callerDeliveryOpts(args) {
  return args && String(args.delivery_mode || "").toLowerCase() === "foreground"
    ? { foreground: true, routeReason: "caller_requested_foreground" }
    : {};
}

function actionSummary(result, action, app) {
  const structured = structuredOf(result);
  const verified = structured.verified;
  const effect = structured.effect;
  const delivery = structured.path || structured.delivery_mode;
  const bits = [
    `${result && result.isError ? "error" : "result"} action=${action} app=${app}`,
    verified === true ? "driver_verified=true (not goal confirmation)" : verified === false ? "verified=false" : null,
    effect ? `effect=${effect}` : null,
    delivery ? `path=${delivery}` : null,
    "Goal unconfirmed; verify the intended result. Do not automatically replay this action.",
  ].filter(Boolean);
  const raw = textFromResult(result).trim();
  if (raw && !/^✅/.test(raw)) bits.push(raw.slice(0, 400));
  return bits.join(". ");
}

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";

// What the caller is told when the protocol channel delivered the action.
// Deliberately explicit about the element name, because that is the whole benefit:
// the action was addressed by control, not by a screen coordinate.
function protocolSummary(action, result) {
  const label = result.node && result.node.label ? `"${result.node.label}"` : "control";
  if (action === "type_text") {
    return `typed into ${label} over the protocol channel (${result.engine || "chromium"}); no screenshot involved`;
  }
  return `clicked ${label} over the protocol channel (${result.engine || "chromium"}); no screenshot involved`;
}

// The refusal is the whole value of the hit test: if it is not spelled out, the
// caller reads "not delivered" as "try again" and clicks into the same mask.
function refusedSummary(action, result) {
  const label = result.node && result.node.label ? `"${result.node.label}"` : "the target";
  const head = result.code === "target_unpositioned"
    ? `could not click ${label}: it has no position on screen`
    : `refused to click ${label}: something else would receive the click`;
  const why = result.reason ? ` (${result.reason})` : "";
  const advice = result.advice ? ` ${result.advice}` : "";
  return `${head}${why}. Nothing was sent.${advice}`;
}

const KEY_ALIASES = {
  control: "ctrl",
  control_l: "ctrl",
  control_r: "ctrl",
  ctrl: "ctrl",
  ctrl_l: "ctrl",
  ctrl_r: "ctrl",
  shift: "shift",
  shift_l: "shift",
  shift_r: "shift",
  alt: "alt",
  alt_l: "alt",
  alt_r: "alt",
  option: "alt",
  super: IS_MAC ? "command" : "win",
  super_l: IS_MAC ? "command" : "win",
  super_r: IS_MAC ? "command" : "win",
  meta: IS_MAC ? "command" : "win",
  meta_l: IS_MAC ? "command" : "win",
  command: IS_MAC ? "command" : "ctrl",
  cmd: IS_MAC ? "command" : "ctrl",
  win: IS_MAC ? "command" : "win",
  windows: IS_MAC ? "command" : "win",
  return: "return",
  enter: "return",
  escape: "escape",
  esc: "escape",
  tab: "tab",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  menu: "menu",
  apps: "menu",
  application: "menu",
  context_menu: "menu",
  contextmenu: "menu",
  end: "end",
  home: "home",
  f10: "f10",
  down: "down",
  up: "up",
  left: "left",
  right: "right",
  page_down: "pagedown",
  page_up: "pageup",
  pagedown: "pagedown",
  pageup: "pageup",
};

function parseKeyChord(raw) {
  const parts = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .split("+")
    .filter(Boolean)
    .map((part) => KEY_ALIASES[part] || part.replace(/^kp_/, ""));
  if (!parts.length) return null;
  if (parts.length === 1) return { kind: "press_key", key: parts[0] };
  return { kind: "hotkey", keys: parts };
}

function isPasteChord(key) {
  const parsed = parseKeyChord(key);
  if (!parsed || parsed.kind !== "hotkey") return false;
  const keys = parsed.keys;
  return keys.length === 2 && keys.includes("v") && keys.some((item) => item === "ctrl" || item === "command");
}

const EDITOR_SINGLE_KEYS = new Set(["return", "tab", "space"]);
const FOCUS_PRESERVING_KEYS = new Set(["delete", "backspace"]);

function keyNeedsEditorFocus(parsed) {
  if (!parsed) return false;
  if (parsed.kind === "hotkey") {
    const keys = parsed.keys;
    if (keys.some((key) => FOCUS_PRESERVING_KEYS.has(key))) return false;
    if (keys.includes("escape") || keys.includes("alt")) return false;
    return keys.includes("ctrl") || keys.includes("win") || keys.includes("command");
  }
  return EDITOR_SINGLE_KEYS.has(parsed.key);
}

function writeClipboardText(text) {
  try {
    const { clipboard } = require("electron");
    clipboard.writeText(String(text ?? ""));
    return "electron";
  } catch {
    return null;
  }
}

function sendUiaFocus(env, hwnd) {
  const script = path.join(__dirname, "scripts", "windows-uia-focus.ps1");
  if (!IS_WIN || !fs.existsSync(script) || !hwnd) return false;
  try {
    const result = spawnSync(
      resolvePowerShell({ env, powershellPath: env && env.powershellPath, powershellExe: env && env.powershellExe }),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Hwnd", String(Number(hwnd))],
      { env, encoding: "utf8", timeout: FOCUS_TIMEOUT_MS, windowsHide: true, maxBuffer: 1_000_000 },
    );
    return result.status === 0;
  } catch {
    return false;
  }
}


// Read-only keyboard focus probe (GetGUIThreadInfo) for targets without a
// ValuePattern. Reports where focus sits; never moves focus or sends input.
function readFocusState(env, hwnd, pid) {
  if (!IS_WIN || !hwnd) return null;
  const script = path.join(__dirname, "scripts", "windows-focus-state.ps1");
  if (!fs.existsSync(script)) return null;
  try {
    const result = spawnSync(
      resolvePowerShell({ env, powershellPath: env && env.powershellPath, powershellExe: env && env.powershellExe }),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
        "-Hwnd", String(Number(hwnd)), "-TargetPid", String(Number(pid || 0))],
      { env, encoding: "utf8", timeout: FOCUS_TIMEOUT_MS, windowsHide: true, maxBuffer: 64_000 },
    );
    if (result.error || result.status !== 0) return null;
    const parsed = JSON.parse(String(result.stdout || "").trim());
    return parsed && typeof parsed === "object" && parsed.ok === true ? parsed : null;
  } catch {
    return null;
  }
}

// Only identity returned for the resolved HWND/PID, never a caller alias or title.
function windowIdentity(record) {
  return Object.fromEntries(["app_name", "process_name", "executable_path", "window_class", "class_name"]
    .filter((key) => record[key] != null).map((key) => [key, record[key]]));
}

function isOfficeTarget(target) {
  const executable = target.process_name || target.executable_path;
  const name = String(executable || target.app_name || "").trim().split(/[\\/]/).pop().replace(/\.exe$/i, "");
  if (name) return /^(winword|excel|powerpnt|wps|et|wpp|(?:microsoft )?(?:word|excel|powerpoint)|wps (?:office|writer|spreadsheets|presentation))$/i.test(name);
  return /^(OpusApp|XLMAIN|PPTFrameClass|kwps\.KwpsMainWindow|ket\.KetMainWindow|kwpp\.KwppMainWindow)$/i
    .test(String(target.window_class || target.class_name || ""));
}

function officeKeyChord(parsed) {
  if (!parsed) return null;
  if (parsed.kind === "press_key") {
    return ["f2", "f5", "f9", "f12", "delete", "backspace", "space"].includes(parsed.key) ? { key: parsed.key } : null;
  }
  const keys = parsed.keys || [];
  const key = keys.filter((item) => !["ctrl", "shift", "alt"].includes(item));
  // Exact sets only: unknown or repeated modifiers must never be discarded.
  if (key.length !== 1 || new Set(keys).size !== keys.length) return null;
  const control = keys.includes("ctrl"), shift = keys.includes("shift"), alt = keys.includes("alt");
  const allowed = control && !shift && !alt
    ? ["n", "o", "s", "g", "f", "a", "z", "y", "b", "i", "u", "home", "end", "return", "m", "d", "w", "1"].includes(key[0])
    : control && shift && !alt ? ["n", "l", "s", "home", "end", "left", "right", "up", "down"].includes(key[0])
    : control && alt && !shift ? ["1", "2", "3"].includes(key[0])
    : alt && !control && !shift ? key[0] === "f4"
    : shift && !control && !alt && ["f5", "home", "end", "left", "right", "up", "down", "pageup", "pagedown", "tab"].includes(key[0]);
  return allowed ? { key: key[0], control, shift, alt } : null;
}

// Deliberately narrow: never discard modifiers to turn a hotkey into a menu key.
function nativeKeyChord(parsed, office = false) {
  if (!parsed) return null;
  if (office) return officeKeyChord(parsed);
  if (parsed.kind === "press_key") {
    return OVERLAY_KEYS.has(parsed.key) || ["space", "backspace"].includes(parsed.key)
      ? { key: parsed.key, shift: false } : null;
  }
  const keys = parsed.keys || [];
  if (keys.length === 2 && keys.includes("ctrl") && keys.includes("v")) return { key: "v", control: true, shift: false };
  if (keys.length !== 2 || !keys.includes("shift")) return null;
  const key = keys.find((item) => item !== "shift");
  return key === "f10" || key === "tab" ? { key, shift: true } : null;
}

function sendWindowsKey(env, hwnd, pid, parsed, office = false) {
  const failure = (code, diagnostic = "") => ({
    ok: false, code, sent: null, expected: null, foreground_hwnd: 0, focus_hwnd: 0,
    target_hwnd: hwnd, target_pid: pid, last_error: 0, diagnostic: String(diagnostic).slice(0, 800),
  });
  const chord = nativeKeyChord(parsed, office);
  if (!IS_WIN || !chord) return { ...failure("unsupported_key_chord"), sent: 0, expected: 0 };
  const script = path.join(__dirname, "scripts", "windows-send-key.ps1");
  if (!fs.existsSync(script) || !hwnd || !pid) return { ...failure("invalid_native_target"), sent: 0, expected: 0 };
  const extra = ["-Hwnd", String(Number(hwnd)), "-TargetPid", String(Number(pid)), "-Key", chord.key];
  if (chord.shift) extra.push("-Shift");
  if (chord.control) extra.push("-Control");
  if (chord.alt) extra.push("-Alt");
  if (office) extra.push("-Office");
  // Loading a precompiled assembly costs ~107ms where compiling the inline source
  // costs ~263ms. envFor only stats a file; it never spawns, and returns nothing
  // when the assembly is missing so the script compiles inline as before.
  const nativeEnv = envFor(script);
  const childEnv = Object.keys(nativeEnv).length ? { ...env, ...nativeEnv } : env;
  try {
    const result = spawnSync(
      resolvePowerShell({ env, powershellPath: env && env.powershellPath, powershellExe: env && env.powershellExe }),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...extra],
      { env: childEnv, encoding: "utf8", timeout: FOCUS_TIMEOUT_MS, windowsHide: true, maxBuffer: 64_000 },
    );
    const diagnostic = String(result.stderr || result.error?.message || "").slice(0, 800);
    let transport;
    try { transport = JSON.parse(String(result.stdout || "").trim()); }
    catch { return failure("invalid_native_result", diagnostic); }
    if (!transport || typeof transport.ok !== "boolean" || typeof transport.code !== "string"
      || !Number.isInteger(transport.sent) || !Number.isInteger(transport.expected)
      || transport.sent < 0 || transport.expected < transport.sent
      || !["foreground_hwnd", "focus_hwnd", "target_hwnd", "target_pid", "last_error"].every((key) => Number.isFinite(transport[key]))) {
      return failure("invalid_native_result", diagnostic);
    }
    const accepted = result.status === 0 && !result.error && transport.ok
      && transport.expected === 2 * (1 + Number(!!chord.shift) + Number(!!chord.control) + Number(!!chord.alt)) && transport.sent === transport.expected
      && Number(transport.target_hwnd) === Number(hwnd) && Number(transport.target_pid) === Number(pid);
    return { ...transport, ok: accepted, code: accepted || !transport.ok ? transport.code : "native_process_failed", diagnostic };
  } catch (error) {
    return failure("native_process_failed", error.message);
  }
}

function win32KeyResult(app, parsed, transport) {
  const key = parsed.kind === "hotkey" ? parsed.keys.join("+") : parsed.key;
  const focusDiagnostic = !transport.ok && Number(transport.foreground_hwnd) > 0
    ? ` foreground_hwnd=${transport.foreground_hwnd} foreground_pid=${transport.foreground_pid ?? "unknown"} foreground_class=${JSON.stringify(transport.foreground_class || "")} target_hwnd=${transport.target_hwnd} activation_attempted=${transport.activation_attempted ?? "unknown"} activation_returned=${transport.activation_returned ?? "unknown"} activation_wait_ms=${transport.activation_wait_ms ?? "unknown"}. Inspect the blocking window before another input.` : "";
  return {
    ...(transport.ok ? {} : { isError: true }),
    content: [{ type: "text", text: transport.ok
      ? `ok action=press_key app=${app}. transport_sent=true effect=unverifiable path=win32-hwnd key=${key}. Input accepted once; key effect not verified.`
      : `Windows key transport failed: ${transport.code} sent=${transport.sent}/${transport.expected}.${focusDiagnostic} No retry.${transport.diagnostic ? ` ${transport.diagnostic}` : ""}` }],
    structuredContent: { ...transport, transport_sent: Number.isInteger(transport.sent) ? transport.sent > 0 : null, effect: "unverifiable", path: "win32-hwnd" },
  };
}

function pickWindow(windows, windowId) {
  const list = Array.isArray(windows) ? windows : [];
  if (windowId) {
    const hit = list.find((item) => Number(item.window_id) === Number(windowId));
    if (hit) return hit;
  }
  const usable = list.filter((item) => item.is_on_screen !== false && item.minimized !== true);
  const pool = usable.length ? usable : list;
  return pool.slice().sort((a, b) => Number(b.z_index || 0) - Number(a.z_index || 0))[0] || null;
}

class ComputerUseRuntime {
  constructor() {
    this.cursorTheme = new CursorTheme();
    this.cursorTheme.setPalette({ fill: process.env.PI_AGENT_CURSOR_FILL, stroke: process.env.PI_AGENT_CURSOR_STROKE });
    this.cursorStyleError = "";
    this.child = null;
    this.buf = "";
    this.nextId = 1;
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.status = "stopped";
    this.lastError = "";
    this.stderrTail = "";
    this.stoppedByUser = false;
    this.lastFrame = null;
    this.banner = new ControlBanner();
    this._controlDepth = 0;
    // The lease that backs _controlDepth: who holds desktop input, since when,
    // and when it was last renewed. _controlDepth stays the nesting counter the
    // capture gate reads; the lease is the ownership record the panel and the
    // turn-end handler read.
    this._lease = null;
    this._leaseSeq = 0;
    this._leaseTimer = null;
    this._lastToolAt = 0;
    this._inflight = 0;
    this._draining = null;
    this.lastTeardown = null;
    // The host turn currently driving us, from the tool-call context. Ending this
    // turn is what lowers the frame; nothing else has to guess.
    this._turn = null;
    this._handoverActive = false;
    this.lastHandover = null;
    this.info = { version: null, exe: null };
    this._starting = null;
    this.tempDir = null;
    this.targets = new Map();
    this._nativeMenuContext = null;
    this._bannerHideTimer = null;
    this.settings = {};
    // The hand-over frame is the host's "an agent is driving" accent, the same
    // family as the browser AI tab, so it follows the user's appearance instead
    // of pinning one colour. The host delivers it twice: in this process's env
    // (the value at spawn) and then live over `appearance:changed`. Both land
    // here so nothing else has to know which one happened first.
    this.agentAccent = String(process.env.PI_AGENT_ACCENT_STRONG || "").trim() || null;
    this._imageVersion = 0;
    this._treeVersion = 0;
    this._observationId = 0;
    // Timestamp of our most recent injected action; the human-input guard compares
    // the OS idle timer against it.
    this._lastActionAt = 0;
    this._lastUserInputAt = 0;
    this.lastInterrupt = null;
    this._idleProbe = undefined;
    // Everything the panel and the desktop pill need to answer "what is it doing
    // right now": one current entry plus a short ring of finished steps.
    this.activity = { current: null, steps: [], seq: 0 };
  }

  callTool(name, args, options = {}) {
    const observe = options.observe === true;
    if (options.settings) this.settings = options.settings;
    // Remember which host turn is driving us before anything can raise the frame:
    // the turn-end event names itself, and that name is the only way to tell
    // "this hand-over is over" from "a different conversation just ended".
    if (options.turn) this.noteTurn(options.turn);
    const run = async () => {
      // Every tool call renews the lease clock, so the safety-net sweep cannot
      // mistake an active session for an abandoned one. It only fires when
      // nothing is in flight, which keeps a slow RPC (up to RPC_TIMEOUT_MS) out
      // of its reach.
      this._lastToolAt = Date.now();
      this._inflight += 1;
      const nextArgs = args && typeof args === "object" ? { ...args } : {};
      const action = CONTROL_TOOLS.has(name) && name !== "get_app_state";
      const waiting = name === "get_app_state" && nextArgs.wait_for !== undefined;
      const controlling = (CONTROL_TOOLS.has(name) || name === "list_apps" || name === "list_windows") && !waiting;
      let began = false;
      let mapped;
      let operationEpoch;
      const waitStartedAt = Date.now();
      const activity = this._beginActivity(name, nextArgs, waiting);
      try {
        const validation = name === "get_app_state" && validateStateArgs(nextArgs);
        if (validation) return normalizeActionResult(runtimeError("validation_error", validation, "not_sent"), name);
        // Escape arrives as a file now, so a press recorded by a frame this process
        // did not start still stops this process's work. Checked before every control
        // action: the press and the next action are the only ordering that is safe,
        // because an action already in flight cannot be un-sent.
        if (name !== "get_app_state" && this.banner && typeof this.banner.takeEscape === "function") {
          const pressedAt = this.banner.takeEscape();
          if (pressedAt && !this.stoppedByUser) this.stop("stopped by Esc", { source: "escape" });
        }
        if (this.stoppedByUser) {
          const stopped = this._interruptedResult();
          if (waiting) stopped.structuredContent.wait = { status: "cancelled", predicate: { ...nextArgs.wait_for }, attempts: 0, elapsed_ms: 0, evidence: [] };
          return normalizeActionResult(stopped, name);
        }
        if (waiting) {
          nextArgs._waitStartedAt = waitStartedAt;
          nextArgs._waitDeadline = waitStartedAt + Math.max(1, nextArgs.wait_timeout_ms ?? 10000);
          const startup = { active: true, deadline: Math.min(nextArgs._waitDeadline, waitStartedAt + START_TIMEOUT_MS) };
          await this._waitStep(() => this.ensureRunning(), startup);
        } else await this.ensureRunning();
        // Name the tool that holds the desktop: the panel shows the lease owner, and
        // "tool" tells the user nothing about what is being done to their screen.
        if (controlling) { this.beginControl(name); began = true; }
        if (action) this._lastActionAt = Date.now();
        const beforeSig = action && observe && nextArgs.app ? this._treeSignatureFor(nextArgs.app) : null;
        operationEpoch = this._sessionEpoch || 0;
        mapped = await this._dispatch(name, nextArgs, observe);
        if (beforeSig) nextArgs._treeBeforeSig = beforeSig;
      } catch (error) {
        mapped = runtimeError(error.code || "runtime_error", error.message || String(error), ["stale_tree", "capture_coordinate_mapping_unavailable"].includes(error.code) ? "not_sent" : "unknown");
        if (waiting) mapped.structuredContent.wait = {
          status: this.stoppedByUser || error.code === "stopped_by_user" ? "cancelled" : error.code === "wait_timeout" ? "timeout" : "error",
          predicate: { ...nextArgs.wait_for }, attempts: 0, elapsed_ms: Date.now() - waitStartedAt, reason: "startup_failed", evidence: [],
        };
      } finally {
        this._lastToolAt = Date.now();
        if (action) this._invalidateTrees();
      }
      // Normalise and observe while the hand-over is still held. The post-action
      // observation is part of this control call, not something that happens after
      // it, and the protocol channel is only reachable while a control call is on
      // the stack (_protocolScreenshot declines with no_handover otherwise). Running
      // it after endControl sent every click back to the driver's PrintWindow and
      // reported capture=blank reason=window_occluded(cef) for an app that renders
      // fine. Measured on 网易云 in a fresh session: all eight get_app_state calls,
      // which keep the depth for their whole body, returned via=protocol with a
      // correct frame, while the two post-click observations carried
      // protocol=declined(no_handover: depth=0) and came back white.
      try {
        mapped = normalizeActionResult(mapped, name);
        if (action) {
          mapped = this._recordActionObservation(nextArgs.app || nextArgs.name, mapped);
          if (observe && nextArgs.app && !this.stoppedByUser && operationEpoch === (this._sessionEpoch || 0)
            && !structuredOf(mapped).cancellation?.post_observed) {
            mapped = await this._observeAction(nextArgs, mapped);
            if (nextArgs._treeBeforeSig) mapped = this._applyTreeDiff(nextArgs._treeBeforeSig, mapped);
          }
        }
        this._rememberFrame(nextArgs.app || nextArgs.name, mapped);
        return mapped;
      } finally {
        // The call is still in flight until the observation finishes: releasing the
        // hand-over earlier would let a turn boundary that arrived mid-call tear the
        // frame down between an action and the frame that proves what it did.
        this._inflight = Math.max(0, this._inflight - 1);
        this._lastToolAt = Date.now();
        if (began) this.endControl();
        this._endActivity(activity, mapped);
        // A turn boundary that arrived mid-call is honoured now, when nothing else
        // is using the hand-over.
        if (this._inflight === 0 && this._pendingHandoverRelease) {
          const pending = this._pendingHandoverRelease;
          this._pendingHandoverRelease = null;
          this.releaseHandover(pending);
        }
      }
    };
    const pending = this.queue.then(run, run);
    this.queue = pending.catch(() => {});
    return pending;
  }

  async _observeAction(args, actionResult) {
    if (structuredOf(actionResult).code === "target_window_closed") return actionResult;
    const context = { active: true, deadline: Date.now() + 10000 };
    const epoch = this._sessionEpoch || 0;
    const sourceTarget = this.targets.get(normalize(args.app)) || structuredOf(actionResult);
    const target = { pid: Number(sourceTarget.pid), window_id: Number(args.window_id || sourceTarget.window_id) };
    const actionDelivery = structuredOf(actionResult).action_result?.delivery;
    const canVerifyClosure = actionDelivery !== "not_sent" && Number.isSafeInteger(target.pid) && target.pid > 0
      && Number.isSafeInteger(target.window_id) && target.window_id > 0;
    try {
      const observation = await this._waitStep(() => this._getAppState({
        app: args.app, window_id: target.window_id, refresh: true,
        include_tree: true, include_screenshot: true, _waitContext: context,
      }), context);
      const state = { pid: target.pid, window_id: target.window_id, ...structuredOf(observation) };
      const current = this.targets.get(normalize(args.app));
      const superseded = this.stoppedByUser || epoch !== (this._sessionEpoch || 0)
        || !current || state.observation_id !== current.observation_id
        || (state.snapshot_actionable === true && current.snapshot_actionable !== true);
      if (superseded) { state.tree_actionable = false; state.snapshot_actionable = false; }
      const failed = captureFailed(observation) || state.tree_unavailable === true || superseded;
      let mapped = { ...actionResult,
        content: [...(actionResult.content || []).filter((item) => item.type === "text"),
          ...(observation.content || []).map(item => superseded && item.type === "text"
            ? { ...item, text: String(item.text || "").replace(/(tree|snapshot)_actionable=true/g, "$1_actionable=false") } : item)],
        structuredContent: { ...structuredOf(actionResult), ...observationFields(state), ...stalenessFields(state),
          snapshot_id: state.snapshot_id ?? null, elements: state.elements || [], tree_markdown: state.tree_markdown ?? null,
          observation: state, ...(failed ? { observation_error: "post_action_capture_failed" } : {}) },
      };
      const elements = state.elements;
      const incompleteEmptyTree = Array.isArray(elements) && elements.length === 0
        && !completeFreshTree(observation, 400, 20, true);
      const closureCandidate = captureFailed(observation) || state.tree_unavailable === true
        || responseFlaggedUnhealthy(observation) || state._capture_target_match === false
        || !Array.isArray(elements) || incompleteEmptyTree;
      if (closureCandidate && canVerifyClosure && !this.stoppedByUser && epoch === (this._sessionEpoch || 0)) {
        const detail = textFromResult(observation).trim() || state.degraded_reason || state.error || state.code || "capture returned no usable accessibility tree";
        mapped = await this._verifyWindowAbsent(target, mapped, epoch, `Post-action observation failed: ${detail}`);
      }
      return mapped;
    } catch (error) {
      // A superseding capture owns its cache; a late failure must not revoke it.
      let mapped = { ...actionResult,
        content: [...(actionResult.content || []), { type: "text", text: `Post-action observation failed: ${error.message}. Action was not replayed.` }],
        structuredContent: { ...structuredOf(actionResult), observation_error: error.code || "capture_failed" },
      };
      if (canVerifyClosure && !this.stoppedByUser && epoch === (this._sessionEpoch || 0)) {
        mapped = await this._verifyWindowAbsent(target, mapped, epoch, `Post-action observation failed: ${error.message}`);
      }
      return mapped;
    } finally {
      context.active = false;
    }
  }

  async _dispatch(name, args, observe) {
    if (CONTROL_TOOLS.has(name) && name !== "get_app_state" && args.element_index != null && args.element_index !== "") {
      if (this._userInputSinceAction()) return this._noteUserInput(args.app);
      await this._resolveTarget(args.app, args.window_id);
      this._elementFields(args.app, args.element_index);
      const cached = this.targets.get(normalize(args.app));
      if (!cached.elements.some((el) => Number(el.element_index) === Number(args.element_index))) {
        return runtimeError("stale_tree", "stale_tree: element index missing; refresh get_app_state with include_tree=true.", "not_sent");
      }
    }
    if (name === "list_apps") return this._listApps(args);
    if (name === "list_windows") return this._listWindows(args);
    if (name === "launch_app") return this._launchApp(args);
    if (name === "get_app_state") return this._getAppState(args);
    if (name === "paste_text") return this._pasteText(args, observe);
    if (name === "press_key" && isPasteChord(args.key)) {
      return this._pasteText({ ...args, text: null, pasteOnly: true }, observe);
    }
    if (name === "click") return this._click(args, observe);
    if (name === "scroll") return this._scroll(args, observe);
    if (name === "drag") return this._drag(args, observe);
    if (name === "type_text") return this._typeText(args, observe);
    if (name === "press_key") return this._pressKey(args, observe);
    if (name === "set_value") return this._setValue(args, observe);
    return this._cua(name, args);
  }

  async _cua(name, args, timeout = RPC_TIMEOUT_MS) {
    // The token already binds its snapshot and index. Recent drivers reject
    // the plugin's legacy addressing fields instead of ignoring them.
    if (args?.element_token) {
      const { element_index, snapshot_id, ...driverArgs } = args;
      args = driverArgs;
    }
    // Newer drivers default to markdown-only trees. The runtime needs the
    // structured rows and their exact snapshot tokens, not parsed display text.
    if (name === "get_window_state" && args?.include_accessibility_tree !== false && this._structuredTreeFormat !== false) {
      args = { ...args, tree_format: "elements" };
    }
    let result = await this._rpcUnlocked("tools/call", { name, arguments: args || {} }, timeout);
    // Older drivers may reject the added optional field. Only an explicit
    // schema refusal permits this read-only compatibility retry.
    if (args?.tree_format && result?.isError && !structuredOf(result).snapshot_id
      && /(?:unknown|unexpected|unrecognized|additional).{0,120}tree_format|tree_format.{0,120}(?:unknown|unexpected|unrecognized|not allowed)/is.test(textFromResult(result))) {
      this._structuredTreeFormat = false;
      const { tree_format, ...legacyArgs } = args;
      args = legacyArgs;
      result = await this._rpcUnlocked("tools/call", { name, arguments: args }, timeout);
    }
    // The driver ends its MCP session after an idle period and refuses every
    // tool until start_session is called explicitly. The refused call was not
    // delivered (delivery=not_sent, retry_safe=true), so reopen once and retry;
    // stale AX tokens from the ended session are invalidated, not reused.
    if (name !== "start_session" && refusalCode(result) === "session_ended" && !this.stoppedByUser) {
      this._invalidateTrees();
      this._nativeMenuContext = null;
      await this._rpcUnlocked("tools/call", { name: "start_session", arguments: {} }, timeout);
      await this._applyCursorTheme().catch((error) => { this.cursorStyleError = error.message; });
      this.targets.clear();
      if (["click", "drag", "scroll", "type_text", "set_value", "press_key", "hotkey"].includes(name)) {
        return runtimeError("observation_required", "Driver session recovered; call get_app_state before input. The refused action was not replayed.", "not_sent");
      }
      result = await this._rpcUnlocked("tools/call", { name, arguments: args || {} }, timeout);
      if (refusalCode(result) !== "session_ended") {
        result = { ...result, structuredContent: { ...structuredOf(result), session_recovered: true } };
      }
    }
    return result;
  }

  async _cuaAction(name, args, observe, opts = {}) {
    this._nativeMenuContext = null;
    // Select delivery before the only attempt. Errors and occlusion are not proof
    // that the first action was not delivered.
    if (this.stoppedByUser) return runtimeError("stopped_by_user", "Computer Use stopped; no action sent", "not_sent");
    const actionEpoch = this._sessionEpoch || 0;
    const foreground = opts.overlay === true || opts.foreground === true;
    // A target that once failed in background mode is promoted for the rest of
    // the session, but the promotion has to be decided *before* delivery: a
    // post-hoc retry could double an action whose first attempt did land.
    const promoted = !foreground && this._needsForeground(args);
    const deliveryMode = foreground || promoted ? "foreground" : "background";
    if (foreground || promoted) await this._cua("bring_to_front", { pid: args.pid, window_id: args.window_id }).catch(() => {});
    if (this.stoppedByUser) return runtimeError("stopped_by_user", "Computer Use stopped; no action sent", "not_sent");
    if (actionEpoch !== (this._sessionEpoch || 0)) return runtimeError("session_changed", "Control session changed before delivery; no action sent", "not_sent");
    let result;
    try {
      result = await this._cua(name, { ...args, delivery_mode: deliveryMode });
    } catch (error) {
      result = runtimeError("action_delivery_unknown", error.message);
    } finally {
      this._invalidateTrees();
    }
    result = result || runtimeError("action_delivery_unknown", "Empty action result");
    // Learn that this target cannot be reached in the background. We must NOT
    // retry here: an error proves nothing about delivery, and replaying a click
    // could double it. The upgrade happens before the next delivery instead.
    if (!foreground && result.isError && isBackgroundUnavailable(result)) {
      this._noteNeedsForeground(args);
    }
    if (name === "click" && captureFailed(result)) result = await this._verifyClickWindow(args, result, actionEpoch);
    result = { ...result, structuredContent: { ...structuredOf(result), verify_needed: true,
      delivery_mode: deliveryMode, delivery_path: `cua-${deliveryMode}`,
    route_reason: opts.routeReason
      || (foreground ? "caller_requested_foreground" : promoted ? "promoted_after_background_failure" : opts.overlay ? "existing_overlay" : "default_delivery") } };
    if (opts.overlay && isUnverifiedAction(result)) result = annotateOverlayUnverified(result);
    if (observe) return result;
    return { ...result, content: [{ type: "text", text: actionSummary(result, name, this._labelForPid(args.pid) || "") },
      ...(result.content || []).filter((item) => item.type === "image")] };
  }

  _needsForeground(args) {
    if (!this._foregroundTargets) return false;
    const key = this._targetKey(args);
    return Boolean(key && this._foregroundTargets.has(key));
  }

  _noteNeedsForeground(args) {
    const key = this._targetKey(args);
    if (!key) return;
    if (!this._foregroundTargets) this._foregroundTargets = new Set();
    this._foregroundTargets.add(key);
  }

  // Identify the window, not the call: one failure to reach a pid/window pair in
  // background mode applies to every later action on that same pair.
  _targetKey(args) {
    if (!args) return "";
    const pid = Number(args.pid);
    const windowId = Number(args.window_id);
    if (Number.isSafeInteger(pid) && pid > 0) {
      return Number.isSafeInteger(windowId) && windowId > 0 ? `${pid}:${windowId}` : `${pid}:`;
    }
    const app = normalize(args.app);
    return app ? `app:${app}` : "";
  }

  async _verifyClickWindow(args, result, actionEpoch) {
    const diagnostic = (result.content || []).filter(item => item.type === "text").map(item => item.text || "").join("\n");
    const pre = /^foreground_unavailable: Windows did not activate exact target HWND (0x[\da-f]+|\d+) \(actual foreground HWND (?:0x[\da-f]+|\d+)\); no mouse input was sent\.(?:\s|$)/i.exec(diagnostic);
    if (pre && Number(pre[1]) === Number(args.window_id)) {
      return { ...result, structuredContent: { ...structuredOf(result), delivery: "not_sent", sent: 0, transport_sent: false } };
    }
    const post = /^foreground_unavailable: exact target HWND (0x[\da-f]+|\d+) or a verified same-process post-action window was not foreground after the click \(actual foreground HWND (?:0x[\da-f]+|\d+)\)\.(?:\s|$)/i.exec(diagnostic);
    if (!post || Number(post[1]) !== Number(args.window_id)) return result;
    return this._verifyWindowAbsent({ pid: Number(args.pid), window_id: Number(args.window_id) }, result, actionEpoch, diagnostic);
  }

  async _verifyWindowAbsent(target, result, actionEpoch, diagnostic) {
    const pid = Number(target?.pid);
    const windowId = Number(target?.window_id);
    const inconclusive = (reason) => ({ ...result, structuredContent: { ...structuredOf(result),
      window_verification: { status: "inconclusive", source: "list_windows", pid, window_id: windowId, reason } } });
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowId) || windowId <= 0) {
      return inconclusive("invalid_target");
    }
    if (this.stoppedByUser) return inconclusive("stopped");
    if (actionEpoch !== (this._sessionEpoch || 0)) return inconclusive("session_changed");
    const context = { active: true, deadline: Date.now() + 5000 };
    try {
      const listed = await this._waitStep(() => this._cua("list_windows", {}, Math.max(1, context.deadline - Date.now())), context);
      if (this.stoppedByUser) return inconclusive("stopped");
      if (actionEpoch !== (this._sessionEpoch || 0)) return inconclusive("session_changed");
      const structured = structuredOf(listed);
      const windows = structured.windows;
      const records = [listed, structured];
      const flagged = (value) => value != null && value !== false && value !== 0 && value !== "" && value !== "false";
      const filtered = records.some(record =>
        ["query", "query_local", "filtered", "is_filtered", "filter", "filters"].some(key => flagged(record[key])));
      const incomplete = records.some(record =>
        ["truncated", "is_truncated", "windows_truncated", "incomplete", "is_incomplete", "windows_incomplete", "has_more"].some(key => flagged(record[key]))
        || ["complete", "is_complete", "windows_complete"].some(key => record[key] === false || record[key] === "false")
        || /^(truncated|incomplete|partial)$/i.test(String(record.status || record.list_status || "")));
      if (captureFailed(listed)) return inconclusive("enumeration_error");
      if (filtered) return inconclusive("filtered");
      if (incomplete) return inconclusive("incomplete");
      if (responseFlaggedUnhealthy(listed)) return inconclusive("enumeration_error");
      if (!Array.isArray(windows)) return inconclusive("malformed");
      if (!windows.length) return inconclusive("empty");
      if (!windows.every(win => win && Number.isSafeInteger(Number(win.pid)) && Number(win.pid) > 0
        && Number.isSafeInteger(Number(win.window_id)) && Number(win.window_id) > 0)) return inconclusive("malformed");
      const matchingHwnd = windows.filter(win => Number(win.window_id) === windowId);
      if (matchingHwnd.some(win => Number(win.pid) === pid)) return inconclusive("target_present");
      if (matchingHwnd.length) return inconclusive("hwnd_reused");
      for (const [key, cached] of this.targets) {
        if (Number(cached.pid) === pid && Number(cached.window_id) === windowId) this.targets.delete(key);
      }
      this._nativeMenuContext = null;
      const windowVerification = { status: "absent", source: "list_windows", pid, window_id: windowId };
      const original = structuredOf(result);
      const cleaned = { ...original };
      const staleFields = new Set(["observation", "observation_error", "observation_id", "snapshot_id", "elements",
        "elements_complete", "tree_markdown", "tree_stale", "image_stale", "image_version", "tree_version",
        "image_captured_at", "tree_captured_at", "tree_error", "tree_unavailable", "degraded", "degraded_reason",
        "_capture_target_match"]);
      for (const key of Object.keys(cleaned)) {
        if (staleFields.has(key) || /^screenshot(?:_|$)/i.test(key)) delete cleaned[key];
      }
      let closed = { ...result, isError: false, ok: true,
        content: [{ type: "text", text: `target_window_closed pid=${pid} window_id=${windowId}; target absent from independent list_windows. Warning: ${diagnostic}` }],
        structuredContent: { ...cleaned, ok: true, success: true, error: null, error_code: null, status: "target_window_closed",
          code: "target_window_closed", ui_change: "changed", pid, window_id: windowId,
          window_verification: windowVerification, warning: { code: original.code, message: diagnostic },
          tree_actionable: false, snapshot_actionable: false,
          observation: { ...windowVerification, status: "target_window_closed", tree_actionable: false, snapshot_actionable: false } } };
      if (original.action_result?.action) closed = normalizeActionResult(closed, original.action_result.action);
      return closed;
    } catch (error) {
      const reason = error?.code === "wait_timeout" || error?.message === "runtime timeout: tools/call" ? "timeout"
        : error?.code === "session_changed" ? "session_changed"
          : error?.code === "stopped_by_user" ? "stopped" : "enumeration_error";
      return inconclusive(reason);
    } finally {
      context.active = false;
    }
  }

  _labelForPid(pid) {
    for (const [key, target] of this.targets) {
      if (Number(target.pid) === Number(pid)) return target.app || key;
    }
    return "";
  }

  async _listWindowsRaw() {
    const result = await this._cua("list_windows", {});
    const windows = structuredOf(result).windows || [];
    return filterRecords(windows, this.settings);
  }

  async _listApps(args) {
    const query = normalize(String(args.query || "").trim());
    const matches = app => !query || [app.name, app.launch_path, app.path, app.title]
      .some(value => value && normalize(value).includes(query));
    if (args.include_installed === true || args.include_installed === "true") {
      const result = await this._cua("list_apps", {});
      const installed = filterRecords(this._mergeInstalledCatalog(filterRecords(structuredOf(result).apps || [], this.settings)), this.settings);
      // Keep the launch identities we actually exposed. The registry catalog
      // does not contain all packaged/localized names from the driver list.
      this._listedLaunchApps = installed;
      const apps = installed.filter(matches);
      const lines = [`${apps.length} app(s) (installed+running)`];
      for (const app of apps) {
        lines.push(`- ${app.name} pid=${app.pid || 0} running=${app.running} ${app.launch_path || ""}`.trim());
      }
      return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { apps } };
    }
    const windows = await this._listWindowsRaw();
    const seen = new Map();
    for (const win of windows) {
      const key = `${win.pid}:${normalize(win.app_name)}`;
      if (!seen.has(key)) {
        seen.set(key, {
          name: win.app_name,
          pid: win.pid,
          running: true,
          window_id: win.window_id,
          title: win.title,
        });
      }
    }
    const apps = [...seen.values()].filter(matches);
    const lines = [`${apps.length} running app(s). Pass include_installed=true for installed-not-running.`];
    for (const app of apps) {
      lines.push(`- ${app.name} pid=${app.pid} window_id=${app.window_id} ${app.title || ""}`.trim());
    }
    return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { apps } };
  }

  // The driver's installed list is UWP-heavy: on this machine it returned 146
  // entries and not one of them was 网易云音乐, so an agent asking for a desktop
  // app concluded "not installed" and went off to parse the registry and start
  // menu shortcuts by itself (75s in the first end-to-end run). The catalog
  // already knows those apps, so merge it in read-only. peekCatalog never
  // spawns, which keeps list_apps cheap.
  _mergeInstalledCatalog(apps) {
    const entries = peekCatalog();
    if (!entries.length) return apps;
    const known = new Set();
    for (const app of apps) {
      const full = normalize(app.launch_path || app.path || "");
      if (full) known.add(full);
      const name = normalize(app.name || "");
      if (name) known.add(name);
    }
    const merged = [...apps];
    for (const entry of entries) {
      const full = normalize(entry.path || "");
      // Uninstallers and updaters share a display name with the real app and
      // would out-rank it in a name match, so they never enter the list.
      if (!full || !entry.exe || /unins|setup|update|crash|helper|report/i.test(entry.exe)) continue;
      if (known.has(full)) continue;
      const named = Array.isArray(entry.names) ? entry.names.map((item) => String(item || "").trim()).find(Boolean) : "";
      const label = named || displayStem(entry.path);
      if (!label) continue;
      known.add(full);
      known.add(normalize(label));
      merged.push({ name: label, pid: 0, running: false, launch_path: entry.path, source: "catalog" });
    }
    return merged;
  }

  async _listWindows(args) {
    let windows = await this._listWindowsRaw();
    if (args.app) windows = this._matchingWindows(args.app, windows);
    if (args.on_screen_only === true || args.on_screen_only === "true") {
      windows = windows.filter((item) => item.is_on_screen !== false && item.minimized !== true);
    }
    const lines = [`${windows.length} window(s)`];
    for (const win of windows) {
      const tag = win.is_on_screen === false || win.minimized ? " [off-screen]" : "";
      lines.push(`- ${win.app_name} pid=${win.pid} window_id=${win.window_id} "${win.title || ""}"${tag}`);
    }
    return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { windows } };
  }

  // Discovery and action resolution must interpret an app label identically.
  // Only use a cached PID after its HWND and executable identity still agree.
  _matchingWindows(app, windows) {
    const direct = windows.filter(item => namesMatch(app, item));
    const cached = this.targets.get(normalize(app));
    const identity = record => normalize(record.executable_path || record.process_name || record.app_name);
    const anchor = cached && identity(cached) && windows.find(item =>
      Number(item.pid) === Number(cached.pid) && Number(item.window_id) === Number(cached.window_id)
      && identity(item) === identity(cached));
    if (anchor) return windows.filter(item => direct.includes(item) || Number(item.pid) === Number(anchor.pid));
    if (direct.length) return direct;
    const hint = this.resolveLaunchTarget(app);
    if (!hint || /^shell:/i.test(hint.path)) return [];
    const stem = normalize(displayStem(hint.path));
    const exe = normalize(hint.exe);
    return windows.filter(item => {
      const hay = normalize(`${item.app_name || ""} ${item.exe || ""} ${item.name || ""}`);
      return (stem && hay.includes(stem)) || (exe && hay.includes(exe));
    });
  }

  // The driver launches executables without arguments, so a Chromium-family app
  // started through it can never expose a CDP port, and the protocol route stays
  // unreachable for the rest of the session (observed: 网易云 launched bare, so
  // every click fell back to pixels). Starting the exe ourselves is the only way
  // to add the flag. Anything that is not Chromium-family, already running, or
  // unresolvable to a concrete path falls straight through to the driver.
  async _launchWithDebugPort(exePath, label, fromCatalog = false) {
    if (!exePath || !routeProtocol.enabled()) return null;
    const { debugArgs } = require("./chromium-app");
    const debug = debugArgs(exePath, routeProtocol.DEFAULT_PORT);
    if (!debug.ok) return null;
    // A second instance of a single-instance app just exits, and waiting for
    // windows that will never appear would cost the caller the full settle
    // window. When it is already up, keep the driver's behaviour.
    try {
      const stem = path.basename(exePath).toLowerCase();
      const running = await this._listWindowsRaw();
      if (running.some((win) => String(win.app_name || "").toLowerCase() === stem)) return null;
    } catch {
      /* if liveness cannot be determined, try the launch anyway */
    }
    let pid = null;
    try {
      const child = spawn(exePath, [debug.arg], {
        // Some shells refuse a launch from an unrelated cwd (relative asset
        // lookups, plugin dirs resolved against the exe).
        cwd: path.dirname(exePath) || undefined,
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      pid = child.pid ?? null;
      child.on("error", () => { pid = null; });
      child.unref();
    } catch {
      return null;
    }
    if (!pid) return null;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      let windows = [];
      try { windows = await this._listWindowsRaw(); } catch { continue; }
      const mine = windows.filter((win) => Number(win.pid) === Number(pid));
      if (!mine.length) continue;
      const first = mine[0];
      const name = label || path.basename(exePath);
      this._rememberTarget(name, {
        app: name,
        ...windowIdentity(first),
        pid: first.pid ?? pid,
        window_id: first.window_id,
      });
      const lines = [
        `launched ${path.basename(exePath)} with ${debug.arg} (pid ${pid}); the protocol channel can attach.`,
        ...mine.map((win) => `- ${win.app_name} pid=${win.pid} window_id=${win.window_id} "${win.title || ""}"`),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          pid,
          windows: mine,
          // Whether the path came from the installed-app catalog is a fact the
          // caller knows and this function does not: launch_app resolved it from a
          // name, while the restart path read it off a running process. Hardcoding
          // false here made a catalog hit report itself as a miss, which is the
          // same class of lie that made an unnamed blank frame cost a debugging
          // round.
          launch: { resolved_path: exePath, catalog: Boolean(fromCatalog), pid, windows: mine, debug_port: debug.arg },
        },
      };
    }
    return null;
  }
  async _launchApp(args) {
    const payload = {};
    // Resolve the human name against the installed-app catalog first. Passing a
    // bare name to the driver only works when the driver happens to know it, and
    // that is exactly what failed before ("找不到网易云").
    const resolved = !args.launch_path && !args.path && args.name
      ? this.resolveLaunchTarget(args.name, { build: true })
      : null;
    if (args.launch_path) payload.launch_path = args.launch_path;
    else if (args.path) payload.path = args.path;
    else if (resolved) payload.launch_path = resolved.path;
    else if (args.name) payload.name = args.name;
    else return { isError: true, content: [{ type: "text", text: "name, path, or launch_path is required" }] };
    const launchPath = payload.launch_path || payload.path || null;
    const packaged = typeof launchPath === "string" && /^shell:appsfolder[\\/]([^\\/]+![^\\/]+)$/i.exec(launchPath);
    // ShellExecute of a shell:AppsFolder path can return pid=0. The driver's
    // activation-manager path returns the packaged process/window identity.
    if (packaged) {
      delete payload.launch_path;
      delete payload.path;
      payload.aumid = packaged[1];
    }
    const debugLaunch = await this._launchWithDebugPort(payload.launch_path || payload.path || null, args.name || payload.name, Boolean(resolved));
    if (debugLaunch) return debugLaunch;
    const result = await this._cua("launch_app", payload);
    const structured = structuredOf(result);
    const pid = structured.pid;
    const windows = structured.windows || [];
    const label = args.name || args.path || args.launch_path || payload.path || String(pid);
    if (pid && windows[0]) {
      this._rememberTarget(label, {
        app: label,
        ...windowIdentity(windows[0]),
        pid,
        window_id: windows[0].window_id,
      });
    }
    if (!result || !result.isError) {
      const note = resolved
        ? `launched ${resolved.launch_name || args.name} via catalog entry ${resolved.path}`
        : `launched ${label}`;
      const text = textFromResult(result);
      return {
        ...result,
        content: [...(Array.isArray(result?.content) ? result.content : []), { type: "text", text: note }],
        structuredContent: { ...structured, launch: { resolved_path: launchPath, catalog: Boolean(resolved), pid: pid ?? null, windows }, text },
      };
    }
    return result;
  }

  // and hand over a concrete executable path instead.
  //
  // build=false by default: routing an action must never trigger the 25s registry
  // scan. Only launch_app, where the user really is asking to start something,
  // pays for a build.
  resolveLaunchTarget(name, { build = false } = {}) {
    const query = String(name || "").trim();
    if (!query) return null;
    const listed = filterRecords(this._listedLaunchApps || [], this.settings)
      .filter(app => normalize(app.name) === normalize(query) && (app.launch_path || app.path));
    const paths = [...new Set(listed.map(app => app.launch_path || app.path))];
    if (paths.length === 1) return { path: paths[0], launch_name: listed[0].name, names: [listed[0].name] };
    // A duplicate display name is not authority to choose one arbitrary app.
    if (paths.length > 1) return null;
    try {
      const matches = matchCatalog(query, this._catalog({ build }));
      return matches.length ? matches[0] : null;
    } catch {
      return null;
    }
  }

  _catalog({ build = false } = {}) {
    const now = Date.now();
    if (this._catalogCache && this._catalogCache.length && now - this._catalogAt < 60_000) {
      return this._catalogCache;
    }
    // An empty result is not cached: `[]` is truthy, and pinning it would hide a
    // catalog the launch path builds moments later. The contract that matters here
    // is the other one -- a lookup must never start a scan. The comment below this
    // function and its test in foreground-promotion.test.js exist precisely to keep
    // the 25s registry walk off this path, so an empty peek stays empty and the
    // caller decides.
    const entries = build ? loadCatalog() : peekCatalog();
    this._catalogCache = entries;
    this._catalogAt = now;
    return entries;
  }

  async _resolveTarget(app, windowId, context = null) {
    const epoch = this._sessionEpoch || 0;
    const checkResolution = () => {
      if (this.stoppedByUser || epoch !== (this._sessionEpoch || 0) || (context && (!context.active || Date.now() >= context.deadline))) {
        const error = new Error("Target resolution cancelled or expired; no cached target changed");
        error.code = this.stoppedByUser ? "stopped_by_user" : context ? "wait_timeout" : "session_changed";
        throw error;
      }
    };
    checkResolution();
    const blocked = gateRecord({ name: app, pid: 0 }, this.settings);
    if (blocked && blocked.startsWith("blocked app")) {
      throw new Error(blocked);
    }
    const cached = this.targets.get(normalize(app));
    // A cached pid/window/bounds pair is only reusable while nobody else has
    // touched the machine; after human input the window may have moved.
    if (cached && !this._userInputSinceAction() && (!windowId || Number(cached.window_id) === Number(windowId))) {
      const gate = gateRecord({ name: app, pid: cached.pid }, this.settings);
      if (gate) throw new Error(gate);
      return { ...cached, window_id: windowId || cached.window_id };
    }
    const windows = await this._listWindowsRaw();
    checkResolution();
    const matches = this._matchingWindows(app, windows);
    const picked = windowId ? matches.find((item) => Number(item.window_id) === Number(windowId)) : pickWindow(matches);
    if (!picked) {
      const hint = this.resolveLaunchTarget(app);
      const extra = hint
        ? ` The catalog knows "${hint.launch_name || app}" -> ${hint.path}; it may not be running yet. Call launch_app with name="${hint.launch_name || app}".`
        : " Call launch_app or list_windows.";
      throw new Error(`no window for app=${app}.${extra}`);
    }
    const gate = gateRecord({ name: picked.app_name, pid: picked.pid }, this.settings);
    if (gate) throw new Error(gate);
    const target = {
      app: picked.app_name || app,
      ...windowIdentity(picked),
      pid: picked.pid,
      window_id: picked.window_id,
      window_bounds: picked.bounds || picked.window_bounds,
    };
    this._rememberTarget(app, target);
    return target;
  }

  _rememberTarget(app, target) {
    const key = normalize(app);
    let prev = this.targets.get(key) || {};
    if ((target.pid != null && prev.pid != null && Number(target.pid) !== Number(prev.pid))
      || (target.window_id != null && prev.window_id != null && Number(target.window_id) !== Number(prev.window_id))) {
      prev = { tree_actionable: false, snapshot_actionable: false, elements: [], snapshot_id: null };
      this._nativeMenuContext = null;
    }
    this.targets.set(key, { ...prev, ...target, app: target.app || prev.app || app });
  }

  _invalidateTrees(app) {
    this._observationRevision = (this._observationRevision || 0) + 1;
    for (const [key, target] of this.targets) {
      if (!app || key === normalize(app)) {
        target.tree_actionable = false; target.snapshot_actionable = false; target._elementState = "stale";
      }
    }
  }

  _recordActionObservation(app, result) {
    const cached = this.targets.get(normalize(app));
    if (!cached) return result;
    const s = structuredOf(result);
    const image = imageFromResult(result);
    const tree = !captureFailed(result) && Array.isArray(s.elements) && s.snapshot_id && !s.query_local;
    const at = new Date().toISOString();
    if (image || tree) cached.observation_id = this._observationId = (this._observationId || 0) + 1;
    if (image) {
      cached.capture_source = "driver";
      cached._driverImage = null;
      cached.image_version = this._imageVersion = (this._imageVersion || 0) + 1;
      cached.image_captured_at = at;
      // Remembered so a later pixel click can leave image space before it is
      // hit-tested; the frames it is compared against are native pixels.
      const shot = imageSize(image);
      if (shot.width) cached.screenshot_width = shot.width;
      if (shot.height) cached.screenshot_height = shot.height;
    }
    if (tree) {
      cached.tree_version = this._treeVersion = (this._treeVersion || 0) + 1;
      cached.tree_captured_at = at;
      cached.snapshot_id = s.snapshot_id;
      cached.elements = localizeElements(s.elements, originFromBounds(s.window_bounds || cached.window_bounds));
    }
    // Even an action's attached observation is not permission to reuse AX indices.
    cached.tree_actionable = false;
    cached.snapshot_actionable = false;
    return { ...result, content: [...(result.content || []), { type: "text", text: observationText(cached) }],
      structuredContent: { ...s, ...observationFields(cached) } };
  }

  _elementFields(app, elementIndex) {
    if (elementIndex == null || elementIndex === "") return {};
    const cached = this.targets.get(normalize(app)) || {};
    const fail = (reason) => {
      const error = new Error(`stale_tree: ${reason}; call get_app_state with refresh=true and include_tree=true, or observe the current popup/screenshot before choosing a target.`);
      error.code = "stale_tree";
      throw error;
    };
    if (!validElementIndex(elementIndex)) fail("element_index must be a nonnegative integer");
    if (cached.tree_actionable !== true && cached.snapshot_actionable !== true) {
      fail(`tree ${cached._elementState || (!Array.isArray(cached.elements) ? "missing" : "stale or untrusted")}`);
    }
    const index = Number(elementIndex);
    if (cached._ambiguousIndices?.includes(index)) fail("element index ambiguous in the captured tree");
    const matches = (cached.elements || []).filter((item) => item && validElementIndex(item.element_index) && Number(item.element_index) === index);
    if (matches.length !== 1) fail("element index missing or ambiguous in the current snapshot");
    const el = matches[0];
    if (!elementAvailable(el, el.element_token != null || cached.tree_actionable !== true)) fail("element disabled, hidden, offscreen, or availability unknown");
    const out = { element_index: index };
    if (el.element_token != null) {
      if (typeof cached.snapshot_id !== "string" || !cached.snapshot_id
        || el.element_token !== `${cached.snapshot_id}:${index}`) fail("element token does not match the current snapshot");
      out.element_token = el.element_token;
    } else if (cached.tree_actionable !== true) fail("partial snapshot requires an exact element token");
    if (cached.snapshot_id) out.snapshot_id = cached.snapshot_id;
    return out;
  }

  // An element_index only means something together with the snapshot it came
  // from, but making the caller re-observe by hand costs a full round-trip every
  // time it is stale (40-90s in the first end-to-end run). Refresh once here and
  // replay the lookup; an index that is genuinely gone still fails identically.
  async _resolveElementFields(app, windowId, elementIndex) {
    if (elementIndex == null || elementIndex === "") return {};
    try {
      return this._elementFields(app, elementIndex);
    } catch (error) {
      if (error?.code !== "stale_tree") throw error;
    }
    try {
      await this._getAppState({
        app,
        window_id: windowId,
        include_screenshot: false,
        include_tree: true,
        refresh: true,
      });
    } catch {
      // Keep the original failure: it is the honest answer.
    }
    return this._elementFields(app, elementIndex);
  }

  async _ensureEditableFields(app, windowId, elementIndex, force) {
    const existing = this._elementFields(app, elementIndex);
    if (existing.element_index != null) return existing;
    let cached = this.targets.get(normalize(app)) || {};
    if (isOfficeTarget(cached)) return {}; // Preserve document/owned-panel focus; never pick Microsoft Search.
    if (force || cached.tree_actionable !== true || !Array.isArray(cached.elements) || !cached.elements.length) {
      try {
        await this._getAppState({
          app,
          window_id: windowId,
          include_screenshot: false,
          include_tree: true,
        });
      } catch {
        /* keep whatever snapshot we already have */
      }
      cached = this.targets.get(normalize(app)) || {};
    }
    const picked = cached.tree_actionable === true ? pickEditableElement(cached.elements) : null;
    if (!picked) return {};
    return this._elementFields(app, picked.element_index);
  }

  _menuContextFor(target) {
    const context = this._nativeMenuContext;
    if (context && (context.pid !== Number(target.pid) || context.window_id !== Number(target.window_id)
      || Date.now() >= context.expiresAt)) this._nativeMenuContext = null;
    return this._nativeMenuContext;
  }

  _waitStep(work, context) {
    const epoch = this._sessionEpoch || 0;
    return new Promise((resolve, reject) => {
      let done = false;
      let timer;
      const finish = (error, value) => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (error) reject(error); else resolve(value);
      };
      const check = () => {
        const replaced = epoch !== (this._sessionEpoch || 0);
        if (this.stoppedByUser || replaced || !context.active || Date.now() >= context.deadline) {
          context.active = false;
          const error = new Error(this.stoppedByUser ? "Wait cancelled by user" : replaced ? "Wait session changed" : "Wait deadline reached");
          error.code = this.stoppedByUser ? "stopped_by_user" : replaced ? "session_changed" : "wait_timeout";
          finish(error);
        } else timer = setTimeout(check, Math.min(50, Math.max(1, context.deadline - Date.now())));
      };
      // Even a mocked/stalled RPC is bounded; late resolutions cannot cache state.
      Promise.resolve().then(() => {
        if (!done && context.active && !this.stoppedByUser && epoch === (this._sessionEpoch || 0)) return work();
      }).then((value) => {
        if (done) return;
        if (this.stoppedByUser || epoch !== (this._sessionEpoch || 0) || !context.active || Date.now() >= context.deadline) check();
        else finish(null, value);
      }, (error) => finish(error));
      check();
    });
  }

  async _waitForState(args) {
    const start = args._waitStartedAt ?? Date.now();
    const timeout = args.wait_timeout_ms ?? 10000;
    const interval = args.poll_interval_ms ?? 500;
    const context = { active: true, deadline: args._waitDeadline ?? start + Math.max(1, timeout) };
    const wantScreenshot = args.include_screenshot !== false && args.include_screenshot !== "false";
    const wantTree = args.include_tree !== false && args.include_tree !== "false";
    const maxElements = Number(args.max_tree_nodes) || 400;
    const maxDepth = Number(args.max_tree_depth) || 20;
    let attempts = 0;
    let last;
    let checked = { matched: false, reason: "no_observation", evidence: [] };
    let status = "timeout";
    const capture = async (screenshot) => {
      attempts += 1;
      let result;
      try {
        result = await this._waitStep(() => this._getAppState({ ...args, wait_for: undefined,
          query: undefined, refresh: true, include_tree: true, include_screenshot: screenshot, _waitContext: context }), context);
      } catch (error) {
        if (this.stoppedByUser || !context.active || error.code === "wait_timeout" || error.code === "stopped_by_user") throw error;
        result = runtimeError("capture_failed", "Wait capture failed; predicate not evaluated");
      }
      last = result;
      checked = evaluateWait(result, args.wait_for, maxElements, maxDepth);
    };
    try {
      for (;;) {
        await capture(false);
        if (checked.matched) {
          if (wantScreenshot) await capture(true); // Re-evaluate the final frame, never attach a mismatching frame to success.
          if (checked.matched) { status = "matched"; break; }
        }
        const remaining = context.deadline - Date.now();
        if (remaining <= interval + 1) {
          if (wantScreenshot && remaining > 1) {
            await capture(true);
            if (checked.matched) { status = "matched"; break; }
          }
          await this._waitStep(() => sleep(Math.max(1, context.deadline - Date.now())), context);
          break;
        }
        await this._waitStep(() => sleep(Math.min(interval, remaining)), context);
      }
    } catch (error) {
      if (this.stoppedByUser || error.code === "stopped_by_user") status = "cancelled";
      else if (error.code !== "wait_timeout") checked = { matched: false, reason: "capture_failed", evidence: [] };
      else if (checked.matched) checked = { matched: false, reason: "final_observation_deadline", evidence: [] };
    } finally {
      context.active = false;
    }
    if (status !== "matched") this._invalidateTrees(args.app);
    last = last || runtimeError(status === "cancelled" ? "stopped_by_user" : "wait_timeout", "No completed wait observation");
    const s = { ...structuredOf(last) };
    if (status !== "matched") { s.tree_actionable = false; s.snapshot_actionable = false; }
    const wait = { status, predicate: { ...args.wait_for }, attempts, elapsed_ms: Date.now() - start,
      reason: checked.reason, evidence: status === "matched" ? checked.evidence : [] };
    const content = [];
    if (wantTree) content.push(...(last.content || []).filter((item) => item.type === "text").map((item) => status === "matched"
      ? item : { ...item, text: String(item.text || "").replace(/(tree|snapshot)_actionable=true/g, "$1_actionable=false") }));
    else { delete s.elements; delete s.tree_markdown; content.push({ type: "text", text: observationText(s) }); }
    if (wantScreenshot) {
      const image = imageFromResult(last);
      if (image) content.push(image);
      else content.push({ type: "text", text: "screenshot unavailable within wait deadline" });
    }
    content.unshift({ type: "text", text: `wait=${status} attempts=${attempts} elapsed_ms=${wait.elapsed_ms}; accessibility predicate only (no OCR/canvas inference)` });
    return { ...last, ...(status === "cancelled" ? { isError: true } : {}), content, structuredContent: { ...s, wait } };
  }

  async _getAppState(args) {
    const validation = validateStateArgs(args);
    if (validation) return runtimeError("validation_error", validation, "not_sent");
    const includeScreenshot = args.include_screenshot !== false && args.include_screenshot !== "false";
    const includeTree = args.include_tree !== false && args.include_tree !== "false";
    if (!includeScreenshot && !includeTree) return runtimeError("validation_error", "include_screenshot and include_tree cannot both be false", "not_sent");
    if (args.wait_for !== undefined) return this._waitForState(args);
    const context = args._waitContext;
    const epoch = this._sessionEpoch || 0;
    let revision = this._observationRevision || 0;
    const checkWait = () => {
      if (this.stoppedByUser || epoch !== (this._sessionEpoch || 0)) {
        const error = new Error("Observation belongs to a stopped or replaced driver session");
        error.code = this.stoppedByUser ? "stopped_by_user" : "session_changed";
        throw error;
      }
      if (revision !== (this._observationRevision || 0)) {
        const error = new Error("Observation superseded by another capture or action");
        error.code = "observation_superseded";
        throw error;
      }
      if (context && (this.stoppedByUser || !context.active || Date.now() > context.deadline)) {
        const error = new Error("Wait stopped or deadline reached");
        error.code = this.stoppedByUser ? "stopped_by_user" : "wait_timeout";
        throw error;
      }
    };
    checkWait();
    // Observation is always allowed, but it must not reuse a tree a human
    // invalidated between two tool calls.
    const userTouched = this._userInputSinceAction();
    if (userTouched && !args.refresh) {
      this._invalidateTrees();
      args.refresh = true;
    }
    if (args.refresh) this._invalidateTrees(args.app);
    revision = this._observationRevision || 0;
    const target = await this._resolveTarget(args.app, args.window_id, context);
    checkWait();
    const activation = args.activate ? await this._activateTarget(target) : null;
    checkWait();
    if (activation?.isError) return activation;
    this._rememberTarget(args.app, target);
    this._menuContextFor(target);
    const prev = this.targets.get(normalize(args.app)) || {};
    const query = args.query != null && args.query !== "" ? String(args.query) : "";
    const budget = queryBudget(args);
    const source = prev._querySource;
    const localQuery = Boolean(query && !args.activate && !args.refresh && !includeScreenshot && includeTree
      && prev.snapshot_actionable === true && source
      && (source.complete || (source.maxNodes >= budget.scanNodes && source.maxDepth >= budget.scanDepth)));
    if (localQuery) {
      const view = queryView(source, query, budget.limit);
      const elements = view.elements;
      this._observationRevision = (this._observationRevision || 0) + 1;
      this._rememberTarget(args.app, { ...prev, elements, tree_actionable: false });
      const filtered = this.targets.get(normalize(args.app));
      return { content: [{ type: "text", text: `${observationText(filtered)} snapshot_id=${prev.snapshot_id} query=${query} (local) screenshot omitted\n${view.summary}\n${trimTreeText(compactElements(elements))}` }],
        structuredContent: { ...observationFields(filtered), ...view.fields, snapshot_id: prev.snapshot_id, elements, elements_complete: false, query, query_local: true } };
    }
    // Every actual query refresh requests a full tree, then filters locally. A
    // new screenshot must never inherit actionable tokens from an older tree.
    this._invalidateTrees(args.app);
    revision = this._observationRevision || 0;
    const payload = { pid: target.pid, window_id: target.window_id, include_screenshot: includeScreenshot,
      include_accessibility_tree: includeTree, max_depth: Number(args.max_tree_depth) || 20,
      max_elements: query ? budget.scanNodes : Number(args.max_tree_nodes) || 400, max_dimension: MAX_IMAGE_DIMENSION };
    const nativeCapture = includeScreenshot && IS_WIN ? await captureWindow(target, {
      spawn, powershell: resolvePowerShell({}), env: this._childEnv(), checkCurrent: checkWait,
      timeoutMs: context ? Math.max(1, Math.min(5000, context.deadline - Date.now())) : 5000,
    }) : null;
    checkWait();
    if (nativeCapture && ["target_mismatch", "window_minimized", "window_hidden", "capture_geometry_changed"].includes(nativeCapture.error)) {
      return runtimeError(nativeCapture.error, "Window capture refused; refresh the target window before continuing.", "not_sent");
    }
    // Keep the driver's frame to establish its coordinate mapping for subsequent
    // input. WGC supplies the displayed image; it never requires foreground.
    const captureForeground = nativeCapture?.ok ? null : await this._ensureCaptureForeground(target, includeScreenshot);
    checkWait();
    let result;
    let treeError = null;
    const captureContext = context || { active: true, deadline: Date.now() + RPC_TIMEOUT_MS + 10000 };
    try {
      result = await this._waitStep(() => this._cua("get_window_state", payload,
        Math.min(RPC_TIMEOUT_MS, Math.max(1, captureContext.deadline - Date.now()))), captureContext);
      checkWait();
    } catch (error) {
      checkWait();
      this._nativeMenuContext = null;
      if (!nativeCapture?.ok && (!includeTree || !includeScreenshot || !uiaCaptureTimeout(error))) throw error;
      result = runtimeError(error.code || "capture_failed", error.message);
    }
    if (includeTree && includeScreenshot && uiaCaptureTimeout(result)) {
      checkWait();
      treeError = { ...structuredOf(result),
        message: (result.content || []).filter((item) => item.type === "text").map((item) => item.text).join("\n") };
      delete treeError.elements;
      delete treeError.tree_markdown;
      const fallbackContext = context || { active: true, deadline: Math.min(captureContext.deadline, Date.now() + 10000) };
      // Preserve a valid frame even when UIA timed out. If it is missing, make
      // at most one screenshot-only read; never activate or repeat the action.
      try {
        const retained = nativeCapture?.ok ? driverFrameForWgc(result, target, nativeCapture) : null;
        if (retained) result = retained;
        else {
          result = await this._waitStep(() => this._cua("get_window_state",
            { ...payload, include_accessibility_tree: false }, Math.max(1, fallbackContext.deadline - Date.now())), fallbackContext);
          if (nativeCapture?.ok) result = driverFrameForWgc(result, target, nativeCapture)
            || { content: [], structuredContent: {} };
        }
        checkWait();
      } catch (error) {
        checkWait();
        if (error.code === "wait_timeout" || error.code === "stopped_by_user" || error.code === "session_changed") throw error;
        result = runtimeError(error.code || "screenshot_capture_failed", error.message);
      }
      const screenshotState = { ...structuredOf(result), tree_unavailable: true, tree_error: treeError,
        tree_actionable: false, snapshot_actionable: false, elements_complete: false };
      delete screenshotState.elements;
      delete screenshotState.tree_markdown;
      delete screenshotState.snapshot_id;
      result = { ...result, structuredContent: screenshotState };
    }
    if (captureFailed(result) && nativeCapture?.ok) {
      treeError = treeError || { ...structuredOf(result), message: textFromResult(result) };
      result = { content: [], structuredContent: { tree_unavailable: true, tree_error: treeError,
        tree_actionable: false, snapshot_actionable: false, elements_complete: false } };
    }
    if (captureFailed(result)) {
      this._nativeMenuContext = null;
      return result ? { ...result, isError: true,
        structuredContent: { ...structuredOf(result), tree_actionable: false, snapshot_actionable: false } }
        : runtimeError("capture_failed", "Empty window state");
    }
    let structured = structuredOf(result);
    if (!nativeCapture?.ok && !treeError && !context && includeScreenshot && structured.screenshot_error) {
      // Same contract as every other raise: only while the session is handed over,
      // and only through the helper that reports whether the window actually landed.
      const raised = await this._ensureCaptureForeground(target, true);
      if (raised === false) {
        structured = { ...structured, foreground: "refused" };
      }
      checkWait();
      checkWait();
      result = await this._cua("get_window_state", payload);
      checkWait();
      structured = structuredOf(result);
      if (captureFailed(result)) { this._nativeMenuContext = null; return result ? { ...result, isError: true } : runtimeError("capture_failed", "Empty window state"); }
    }
    const captureTargetMatch = structured._capture_target_match !== false
      && (structured.pid == null || Number(structured.pid) === Number(target.pid))
      && (structured.window_id == null || Number(structured.window_id) === Number(target.window_id));
    const trustedTree = explicitSnapshotTrusted(result, target) && captureTargetMatch;
    const freshTree = includeTree && trustedTree && Array.isArray(structured.elements);
    const complete = freshTree && liveTreeGuard(result, target).usable
      && completeFreshTree(result, payload.max_elements, payload.max_depth, true);
    // A screenshot that failed is not evidence about the accessibility tree, and
    // tying the two together cost the CEF apps everything: 网易云 renders a white
    // frame, so every fresh tree came back non-actionable and element_index was
    // unusable for the one app that needed it. The tree is judged on the tree.
    const actionable = freshTree && !structured.tree_error;
    // Truncation is a size limit, not a trust problem. The driver stops at
    // max_elements and marks the tree partial, and treating that as "untrusted"
    // threw away the snapshot_id along with it -- so every element_index click on
    // 网易云 (72/192/384 nodes, always truncated) came back "stale_tree: tree
    // missing" no matter how many times the caller re-observed. Keep the snapshot
    // when the truncation is the only complaint: the element tokens are still
    // bound to it, which is what actually prevents a stale index from landing.
    const truncatedTree = includeTree && captureTargetMatch && explicitSnapshotTrusted(result, target)
      && (structured.truncated === true || structured.elements_complete === false)
      && typeof structured.snapshot_id === "string" && Boolean(structured.snapshot_id);
    const keepSnapshot = freshTree || truncatedTree;
    if (includeTree && (!complete || !treeHasMenu(structured.elements || []))) this._nativeMenuContext = null;
    const driverImage = includeScreenshot ? imageFromResult(result) : null;
    const image0 = nativeCapture?.ok ? nativeCapture.image : driverImage;
    if (nativeCapture?.ok) {
      structured = { ...structured };
      if (structured.screenshot_error) structured.driver_capture_error = structured.screenshot_error;
      for (const key of ["screenshot_error", "screenshot_png_b64", "screenshot_png_base64", "screenshot_base64", "screenshot"]) delete structured[key];
    }
    // Describe image quality without inferring a backend or occlusion from pixels.
    let captureHealth = includeScreenshot ? assessScreenshot(image0, args, target, { foreground: captureForeground === true }) : null;
    let image = image0;
    let captureRetried = false;
    let captureSource = image ? (nativeCapture?.ok ? "wgc" : "driver") : prev.capture_source || "driver";
    // Preserve the driver's existing single post-raise retry. WGC never raises
    // the window and never enters this branch.
    if (includeScreenshot && captureForeground === true && captureHealth
      && captureHealth.verdict === "blank") {
      captureRetried = true;
      await sleep(CAPTURE_SETTLE_MS);
      const retaken = await this._cua("get_window_state", payload,
        Math.min(RPC_TIMEOUT_MS, Math.max(1, captureContext.deadline - Date.now()))).catch(() => null);
      const retakenImage = retaken ? imageFromResult(retaken) : null;
      if (retakenImage) {
        const recheck = assessScreenshot(retakenImage, args, target, { foreground: true, retried: true });
        if (recheck && recheck.verdict !== "blank") { image = retakenImage; captureHealth = recheck; }
        else if (recheck) captureHealth = recheck;
      }
    }
    // CDP remains a page-only fallback for an unhealthy driver frame. It does
    // not replace a WGC window frame or prove why the driver frame was blank.
    if (captureSource !== "wgc" && includeScreenshot && captureHealth && captureHealth.verdict === "blank") {
      const viaChannel = await this._protocolScreenshot(target).catch(() => null);
      if (viaChannel && viaChannel.image) {
        image = viaChannel.image;
        captureHealth = viaChannel.health;
        captureSource = "cdp";
      }
    }
    checkWait();
    const capturedAt = new Date().toISOString();
    const origin = originFromBounds(structured.window_bounds) || originFromBounds(target.window_bounds) || originFromBounds(prev.window_bounds);
    const querySource = { elements: structured.elements || [], complete,
      maxNodes: payload.max_elements, maxDepth: payload.max_depth };
    const view = query && includeTree ? queryView(querySource, query, budget.limit) : null;
    const elements = includeTree ? (view ? view.elements : structured.elements || []) : [];
    const indices = (structured.elements || []).filter(el => el && validElementIndex(el.element_index)).map(el => Number(el.element_index));
    // When the frame came from the protocol channel, the driver's dimensions describe
    // a different image than the one being handed to the agent. Storing them would
    // make every later click convert through the wrong scale -- 1593x1128 of pixels
    // interpreted as 1279x906 -- and point somewhere the agent never aimed at. The
    // image that ships is the one whose size is authoritative.
    const shipped = imageSize(image);
    const useImageSize = captureSource !== "driver" && shipped.width > 0 && shipped.height > 0;
    const remembered = { ...target,
      element_window_bounds: structured.window_bounds || null,
      window_bounds: nativeCapture?.ok ? nativeCapture.window_bounds : structured.window_bounds || target.window_bounds || prev.window_bounds,
      _driverImage: nativeCapture?.ok && captureTargetMatch && captureHealth?.trustworthy !== false
        ? driverMapping(nativeCapture, structured, driverImage) : null,
      screenshot_width: useImageSize
        ? shipped.width
        : (structured.screenshot_width || shipped.width || prev.screenshot_width),
      screenshot_height: useImageSize
        ? shipped.height
        : (structured.screenshot_height || shipped.height || prev.screenshot_height),
      capture_source: captureSource,
      snapshot_id: keepSnapshot ? structured.snapshot_id : prev.snapshot_id,
      elements: includeTree ? localizeElements(elements, origin) : prev.elements || [],
      _querySource: includeTree
        ? (keepSnapshot ? { ...querySource, elements: localizeElements(querySource.elements, origin) } : null)
        : prev._querySource,
      _ambiguousIndices: indices.filter((index, position) => indices.indexOf(index) !== position),
      observation_id: this._observationId = (this._observationId || 0) + 1,
      image_version: image ? (this._imageVersion = (this._imageVersion || 0) + 1) : prev.image_version ?? 0,
      tree_version: freshTree ? (this._treeVersion = (this._treeVersion || 0) + 1) : prev.tree_version ?? 0,
      image_captured_at: image ? capturedAt : prev.image_captured_at ?? null,
      tree_captured_at: freshTree ? capturedAt : prev.tree_captured_at ?? null,
      tree_actionable: Boolean(actionable && complete && !query),
      snapshot_actionable: Boolean(keepSnapshot && typeof structured.snapshot_id === "string" && structured.snapshot_id),
      _everActionable: prev._everActionable === true || Boolean(actionable && complete),
      _elementState: !includeTree || !Array.isArray(structured.elements) ? "missing" : !trustedTree ? "untrusted" : complete ? "fresh" : "partial",
    };
    this._rememberTarget(args.app, remembered);
    // A fresh screenshot with an inherited tree timestamp (or vice versa) is a
    // common misread; flag each channel that was NOT refreshed this capture.
    const treeStale = includeTree && !freshTree && remembered.tree_captured_at != null;
    const imageStale = includeScreenshot && !image && remembered.image_captured_at != null;
    // Markers seen by standalone observations (no internal guard/wait context) are
    // candidates for "resident" app chrome; two distinct tree versions confirm it.
    if (!args._waitContext && includeTree && freshTree) {
      this._noteIdleMarkers(args.app, remembered.elements, remembered.tree_version);
    }
    structured = { ...structured, ...observationFields(remembered), _capture_target_match: captureTargetMatch,
      ...(activation ? { activation: activation.structuredContent.activation } : {}),
      ...(treeStale ? { tree_stale: true } : {}), ...(imageStale ? { image_stale: true } : {}),
      ...(captureSource === "cdp" ? { capture_source: "protocol" } : {}),
      ...(captureSource === "wgc" ? { capture_source: "wgc", window_bounds: remembered.window_bounds,
        screenshot_width: remembered.screenshot_width, screenshot_height: remembered.screenshot_height,
        pixel_coordinates_available: Boolean(remembered._driverImage) } : {}),
      ...(nativeCapture && !nativeCapture.ok ? { capture_fallback: { source: "wgc", reason: nativeCapture.error,
        ...(nativeCapture.diagnostic ? { diagnostic: nativeCapture.diagnostic } : {}) } } : {}),
      ...(captureHealth && captureHealth.verdict !== "ok" ? { capture: captureHealth } : {}),
      ...(query ? { query, query_local: false, ...view?.fields, elements_complete: false, tree_markdown: compactElements(elements) } : {}) };
    if (userTouched) {
      structured.user_input_detected = true;
      // A fresh tree re-arms the indices; the guard resumes on the next action.
      if (freshTree) this._lastActionAt = 0;
    }
    if (includeTree && freshTree) structured.elements = elements;
    if (!includeTree) { delete structured.elements; delete structured.tree_markdown; }
    const size = image ? imageSize(image) : { width: 0, height: 0 };
    // Withhold frames rejected by the existing conservative quality heuristic.
    // A blank verdict is not evidence that the window was occluded.
    const imageWithheld = Boolean(image && captureHealth && captureHealth.trustworthy === false);
    const meta = [`app=${target.app} snapshot_id=${remembered.snapshot_id || ""}`, observationText(remembered),
      // The build id belongs in every observation: a stale plugin process answers
      // flawlessly with the old behaviour, so "did my reload take" is otherwise
      // unknowable from the outside -- and this file never hot reloads.
      `cua=${PLUGIN_VERSION}`,
      captureSource === "cdp" ? "via=protocol" : captureSource === "wgc" ? "via=wgc" : null,
      captureSource === "wgc" && !remembered._driverImage ? "pixels=unavailable(driver coordinate frame unverified; use element_index)" : null,
      captureForeground === true ? "raised=foreground" : null,
      captureRetried ? "captures=2" : null,
      treeStale ? "tree_state=stale(earlier capture, not refreshed)" : null,
      imageStale ? "image_state=stale(earlier capture, not refreshed)" : null,
      captureNote(captureHealth),
      // Why the protocol channel did not answer. Without this the observation says
      // only "blank", which is equally consistent with "never tried".
      this._protocolDecline && captureSource === "driver"
        ? `protocol=declined(${this._protocolDecline.why}${this._protocolDecline.detail ? ": " + this._protocolDecline.detail : ""})`
        : null,
      structured.degraded ? `degraded=${structured.degraded_reason || true}` : null,
      includeTree ? `elements=${elements.length}` : "tree omitted", query ? `query=${query}` : null].filter(Boolean).join(" ");
    const text = [meta, activation ? "activation=foreground (verified before capture)" : null, view?.summary,
      includeTree ? trimTreeText(query ? compactElements(elements) : compactElements(elements) || structured.tree_markdown) : null,
      treeError ? `tree unavailable: ${treeError.message || JSON.stringify(treeError)}` : null,
      imageWithheld ? `screenshot withheld: ${captureHealth.reason} -- ${captureHealth.hint || captureHealth.detail || "not trustworthy"}` : null,
      includeScreenshot && !image ? `screenshot unavailable: ${structured.screenshot_error || "missing from driver result"}` : null].filter(Boolean).join("\n");
    const content = [{ type: "text", text }];
    if (image && !imageWithheld) content.push(image);
    return { ...result, content, structuredContent: structured };
  }

  // Serve an action over the protocol channel when it is genuinely available.
  //
  // Returns null whenever the action must stay on the existing routes, which is the
  // overwhelmingly common case: not Chromium, port shut, coordinate click, right
  // click, or the channel was switched off. A protocol failure is *also* null - the
  // action has not been delivered at that point (the channel dispatches only after
  // resolving a named control), so falling through cannot double-deliver.
  async _tryProtocol(action, args, target) {
    let decision;
    try {
      decision = await routeProtocol.plan(action, args, target);
    } catch {
      return null; // routing must never be the reason an action fails
    }
    this.lastRoute = { action, route: decision.route, reason: decision.reason || "", at: Date.now() };
    if (decision.route !== "protocol") {
      // Remember *why*, because "the channel is on" being true while actions keep
      // falling back is the kind of thing that needs evidence, not intuition.
      this.lastRouteHint = decision.reason === "port_closed"
        ? `protocol channel available for ${decision.engine} once launched with ${decision.hint}`
        : "";
      return null;
    }
    const result = await routeProtocol.perform(action, args, decision);
    if (!result.ok) {
      // A refusal backed by a hit test must not be retried on another route: the
      // pixel route would aim at the same point and hit the same blocker, so
      // falling back would turn a known-bad click into a delivered one.
      if (result.terminal) {
        this.lastRoute = { action, route: "protocol", reason: result.code || "refused", at: Date.now() };
        return {
          isError: true,
          content: [{ type: "text", text: refusedSummary(action, result) }],
          structuredContent: {
            ok: false,
            route: "protocol",
            engine: result.engine || decision.engine,
            action,
            code: result.code,
            reason: result.reason || null,
            advice: result.advice || null,
            hit_test: result.hit_test || null,
            element: result.node
              ? { name: result.node.label, role: result.node.role, ref: result.node.ref }
              : null,
            sent: 0,
          },
        };
      }
      this.lastRoute = { action, route: "fallback", reason: result.code || "protocol_failed", at: Date.now() };
      return null;
    }
    // Report the action the way the existing routes do, so the caller's contract
    // does not change depending on which route served it.
    return {
      content: [{ type: "text", text: protocolSummary(action, result) }],
      structuredContent: {
        ok: true,
        route: "protocol",
        engine: result.engine || decision.engine,
        action,
        element: result.node
          ? { name: result.node.label, role: result.node.role, ref: result.node.ref }
          : null,
        value: result.value ?? null,
        sent: 1,
      },
    };
  }

  async _verifyPixelGeometry(cached, target) {
    if (cached.capture_source !== "wgc") return;
    const epoch = this._sessionEpoch || 0;
    const windows = await this._listWindowsRaw().catch(() => []);
    const live = windows.find(w => Number(w.pid) === Number(target.pid) && Number(w.window_id) === Number(target.window_id));
    const b = live?.bounds || live?.window_bounds;
    const expected = cached._driverImage?.bounds;
    if (this.stoppedByUser || epoch !== (this._sessionEpoch || 0) || !b || !expected || live.minimized
      || Number(b.x) !== expected.x || Number(b.y) !== expected.y
      || Number(b.width ?? b.w) !== expected.width || Number(b.height ?? b.h) !== expected.height) {
      cached._driverImage = null;
      const error = new Error("Window geometry changed or could not be verified; get_app_state before pixel input.");
      error.code = "capture_coordinate_mapping_unavailable";
      throw error;
    }
  }

  async _click(args, observe) {
    const target = await this._resolveTarget(args.app, args.window_id);
    // Protocol first. It is only taken when the app is a Chromium host with an open
    // debug port and the action has no explicit coordinate, so a decline costs one
    // cheap check and the existing routes below run unchanged.
    const protocol = await this._tryProtocol("click", args, target);
    if (protocol) return protocol;
    const payload = { pid: target.pid, window_id: target.window_id };
    const cached = this.targets.get(normalize(args.app)) || {};
    const rightClick = String(args.mouse_button || "left").toLowerCase() === "right";
    const userTouched = this._userInputSinceAction();
    let hit = null;
    let via = null;
    if (args.element_index != null && args.element_index !== "") {
      if (userTouched) return this._noteUserInput(args.app);
      Object.assign(payload, await this._resolveElementFields(args.app, target.window_id, args.element_index));
      const fresh = this.targets.get(normalize(args.app)) || cached;
      hit = Array.isArray(fresh.elements)
        ? fresh.elements.find((item) => Number(item.element_index) === Number(args.element_index))
        : null;
      via = "ax";
    } else if (args.x != null && args.y != null) {
      const x = Number(args.x);
      const y = Number(args.y);
      const point = driverPoint(cached, x, y);
      if (!point) return runtimeError("capture_coordinate_mapping_unavailable",
        "Pixel coordinates cannot be mapped to the driver's capture; use a fresh element_index.", "not_sent");
      await this._verifyPixelGeometry(cached, target);
      payload.x = point.x;
      payload.y = point.y;
      // Pixel clicks stay allowed, but the cached tree is not trusted for the
      // hit test or the AX upgrade once a human has used the machine.
      const native = imageToNativePoint(cached, x, y);
      hit = !userTouched && cached.tree_actionable === true && native
        ? hitTestElement(cached.elements, native.x, native.y)
        : null;
      // A right click is semantically different from a default AX Invoke/Select;
      // preserve its explicit pixel operation instead of upgrading it to AX.
      if (!rightClick && hit && shouldUpgradePixelToAx(hit)) {
        Object.assign(payload, this._elementFields(args.app, hit.element_index));
        delete payload.x;
        delete payload.y;
        via = "ax-from-pixel";
      } else {
        via = "pixel";
      }
    } else {
      return { isError: true, content: [{ type: "text", text: "click needs element_index or x,y" }] };
    }
    if (args.click_count) payload.count = Number(args.click_count);
    // Explorer file activation is Invoke, not two posted single clicks. The
    // driver's count=2 branch bypasses Invoke and can merely select the file.
    // Restrict this equivalence to an observed invokable Explorer list item;
    // text selection, right clicks and other apps retain the requested count.
    const explorerOpen = Number(args.click_count) === 2 && !rightClick
      && (!args.mouse_button || String(args.mouse_button).toLowerCase() === "left")
      && /^(?:.*[\\/])?explorer(?:\.exe)?$/i.test(String(target.process_name || target.executable_path || target.app_name || ""))
      && /^listitem$/i.test(String(hit?.role || ""))
      && hit?.actions?.some(action => String(action).toLowerCase() === "invoke")
      && payload.element_token;
    if (explorerOpen) payload.count = 1;
    if (args.mouse_button) payload.button = args.mouse_button;
    const overlay = clickTargetsOverlay(hit, cached.elements, args.mouse_button);
    const requested = callerDeliveryOpts(args);
    const result = await this._cuaAction("click", payload, observe, {
      overlay,
      foreground: rightClick || requested.foreground === true,
      routeReason: rightClick ? "right_click_foreground" : explorerOpen ? "explorer_item_invoke" : overlay ? "existing_overlay"
        : requested.routeReason || "default_delivery",
    });
    // The accessibility tree told us nothing about where the press landed, so ask
    // the page. On a rendered window the tree is empty or partial, and a correct
    // click describes itself as "hit=none (pixel)" -- which is why a live session
    // read a landing that was on target as a landing that missed, and spent its
    // turns nudging coordinates instead of trying a different gesture.
    //
    // Only when the tree came up empty: when an AX element did answer, that answer
    // names something the caller can act on by index and is strictly more useful.
    // Native targets never reach this: hitAt returns null without a Chromium host.
    let hitDesc = null;
    // Read the remembered path; never look one up here. A lookup is a driver round-trip
    // inside a click that has already been delivered, and its failure would land on the
    // click's own result -- turning "sent" into "unknown" over a question that has
    // nothing to do with delivery. The capture that produced this observation already
    // resolved the path once and recorded it; if nothing has, the page simply goes
    // unasked and the existing description stands.
    const delivered = structuredOf(result).delivery;
    const knownPath = this._knownExecutable(cached);
    if (!hit && via === "pixel" && delivered !== "not_sent" && knownPath) {
      const at = imageToNativePoint(cached, Number(args.x), Number(args.y));
      if (at) {
        const found = await routeProtocol
          .hitAt({ ...cached, executable_path: knownPath }, at, {})
          .catch(() => null);
        if (found) hitDesc = describeDomHit(found);
      }
    }
    const annotated = annotateHit(result, hit, via);
    if (!hitDesc) return annotated;
    // Same line, same place, one source further down the ladder: the description
    // the caller reads does not change shape depending on who answered.
    const out = { ...annotated, content: (annotated.content || []).map((item) => ({ ...item })) };
    const text = out.content.find((item) => item && item.type === "text");
    if (text) text.text = `${String(text.text || "").replace(/hit=none \(pixel\)/, hitDesc)}`;
    else out.content.unshift({ type: "text", text: hitDesc });
    return out;
  }

  async _scroll(args, observe) {
    const target = await this._resolveTarget(args.app, args.window_id);
    const payload = {
      pid: target.pid,
      window_id: target.window_id,
      direction: String(args.direction || "down"),
      by: "page",
      amount: Math.max(1, Number(args.pages) || 1),
    };
    Object.assign(payload, this._elementFields(args.app, args.element_index));
    return this._cuaAction("scroll", payload, observe);
  }

  async _drag(args, observe) {
    const target = await this._resolveTarget(args.app, args.window_id);
    const cached = this.targets.get(normalize(args.app)) || {};
    const from = driverPoint(cached, args.from_x, args.from_y);
    const to = driverPoint(cached, args.to_x, args.to_y);
    if (!from || !to) return runtimeError("capture_coordinate_mapping_unavailable",
      "Drag coordinates cannot be mapped to the driver's capture; refresh the window state.", "not_sent");
    await this._verifyPixelGeometry(cached, target);
    return this._cuaAction("drag", {
      pid: target.pid,
      window_id: target.window_id,
      from_x: from.x,
      from_y: from.y,
      to_x: to.x,
      to_y: to.y,
    }, observe, callerDeliveryOpts(args));
  }
  async _typeText(args, observe) {
    const target = await this._resolveTarget(args.app, args.window_id);
    // Same rule as click: the channel may only take this when the control can be
    // addressed by name, and a decline leaves the verified path untouched.
    const protocol = await this._tryProtocol("type_text", args, target);
    if (protocol) return protocol;
    const extra = await this._ensureEditableFields(args.app, target.window_id, args.element_index, false);
    const payload = { pid: target.pid, window_id: target.window_id, text: String(args.text ?? ""), ...extra };
    let result = await this._cuaAction("type_text", payload, observe, callerDeliveryOpts(args));
    // AX-less targets (games, custom-drawn canvases) have no ValuePattern read-back;
    // a cheap GetGUIThreadInfo probe at least reports where keyboard focus sits.
    if (IS_WIN && isUnverifiedAction(result)) {
      const focus = readFocusState(this._childEnv(), target.window_id, target.pid);
      if (focus) {
        const note = `focus_state: target_window_foreground=${focus.target_foreground} target_thread_focus=${focus.target_thread_focus}`;
        const content = (result.content || []).map((item) => item && item.type === "text"
          ? { ...item, text: `${item.text} ${note}.` } : item);
        result = { ...result, content, structuredContent: { ...structuredOf(result), focus_state: focus } };
      }
    }
    return result;
  }

  _elementIsEditable(app, elementIndex) {
    if (elementIndex == null || elementIndex === "") return true;
    const cached = this.targets.get(normalize(app)) || {};
    const el = Array.isArray(cached.elements)
      ? cached.elements.find((item) => Number(item.element_index) === Number(elementIndex))
      : null;
    if (!el) return true;
    const role = String(el.role || "").toLowerCase();
    if (SKIP_EDIT_ROLES.has(role)) return false;
    return EDIT_ROLES.has(role);
  }

  _noteIdleMarkers(app, elements, treeVersion) {
    const key = normalize(app || "");
    if (!key || treeVersion == null) return;
    const evidence = cancellationEvidence(elements);
    if (!evidence.markers.length) return;
    const store = this._residentMarkers || (this._residentMarkers = new Map());
    let appMap = store.get(key);
    if (!appMap) { appMap = new Map(); store.set(key, appMap); }
    for (const marker of evidence.markers) {
      const sig = markerSignature(marker);
      const entry = appMap.get(sig) || { count: 0, lastVersion: null };
      if (entry.lastVersion !== treeVersion) { entry.count += 1; entry.lastVersion = treeVersion; }
      appMap.set(sig, entry);
    }
  }

  _markerResidency(app, markers) {
    const store = this._residentMarkers;
    const appMap = store && store.get(normalize(app || ""));
    return (markers || []).map((marker) => {
      const entry = appMap && appMap.get(markerSignature(marker));
      return Boolean(entry && entry.count >= 2);
    });
  }

  _treeSignatureFor(app) {
    const cached = this.targets.get(normalize(app)) || {};
    return cached.tree_actionable === true ? treeSignature(cached.elements) : null;
  }

  // Transport acceptance is not a UI change; but when both the pre-action cached
  // tree and the post-action observation are complete, their signature diff is
  // real evidence either way.
  _applyTreeDiff(beforeSig, mapped) {
    const s = structuredOf(mapped);
    const ar = s.action_result;
    if (!ar || ar.ui_change !== "unknown") return mapped;
    const observation = s.observation;
    if (!observation || !Array.isArray(observation.elements)) return mapped;
    if (!completeFreshTree({ structuredContent: observation }, 400, 20, true)) return mapped;
    const afterSig = treeSignature(observation.elements);
    const changed = afterSig.count !== beforeSig.count || afterSig.hash !== beforeSig.hash;
    return { ...mapped, structuredContent: { ...s, action_result: { ...ar,
      ui_change: changed ? "changed" : "unchanged",
      evidence: [...(ar.evidence || []), { kind: "tree_diff", before_count: beforeSig.count, after_count: afterSig.count }] } } };
  }

  async _postCancellation(args, target, parsed, transport, before, observe, actionEpoch, actionDeadline) {
    let result = win32KeyResult(args.app, parsed, transport);
    const context = { active: true, deadline: Math.min(Date.now() + 10000, actionDeadline || Infinity) };
    let after = { kind: "none", markers: [] };
    let status = "unverified";
    let reason = "post_capture_failed";
    let observation = null;
    try {
      if (this.stoppedByUser || actionEpoch !== (this._sessionEpoch || 0)) {
        reason = this.stoppedByUser ? "stopped_before_reobservation" : "session_changed_before_reobservation";
      } else {
        observation = await this._waitStep(() => this._getAppState({
          app: args.app, window_id: target.window_id, refresh: true,
          include_screenshot: observe === true, include_tree: true, _waitContext: context,
        }), context);
        if (this.stoppedByUser || actionEpoch !== (this._sessionEpoch || 0)) {
          observation = null;
          const error = new Error("Cancellation observation belongs to a replaced or stopped session");
          error.code = this.stoppedByUser ? "stopped_by_user" : "session_changed";
          throw error;
        }
        const guard = liveTreeGuard(observation, target);
        if (!guard.usable) {
          reason = guard.reason;
        } else {
          after = guard.cancellation;
          if (after.markers.length) {
            const residency = this._markerResidency(args.app, after.markers);
            after = { ...after, markers: after.markers.map((marker, i) => ({ ...marker, resident: residency[i] })) };
            // Some apps (Feishu Bitable) keep editor containers in the tree even
            // when nothing is being edited. A marker already seen across two idle
            // observations cannot prove editing is still active.
            if (residency.every(Boolean)) {
              status = "unverified";
              reason = "resident_marker_persistent";
            } else {
              status = "still_present";
              reason = "relevant_editor_or_popup_still_visible";
            }
          } else if (!before.markers.length) {
            reason = "no_positive_before_evidence";
          } else if (guard.complete) {
            status = "closed";
            reason = "all_relevant_markers_absent_in_complete_tree";
          } else {
            reason = "partial_tree_marker_absence_unverified";
          }
        }
      }
    } catch (error) {
      reason = error.code || "post_capture_failed";
    } finally {
      context.active = false;
      if (actionEpoch === (this._sessionEpoch || 0)) this._invalidateTrees(args.app);
    }
    const cancellation = { before, after, status, reason, post_observed: true };
    const positive = before.markers.length
      ? ` Positive ${before.kind} cancellation evidence was observed before Escape.` : "";
    const content = (result.content || []).map((item) => item.type === "text"
      ? { ...item, text: `${item.text}${positive} cancellation_status=${status} reason=${reason}.` } : item);
    if (observe && observation) content.push(...(observation.content || []).map((item) => item.type === "text"
      ? { ...item, text: String(item.text || "").replace(/(tree|snapshot)_actionable=true/g, "$1_actionable=false") } : item));
    const observedState = observation ? structuredOf(observation) : null;
    const state = observedState ? { ...observedState, tree_actionable: false, snapshot_actionable: false } : null;
    result = { ...result, content, structuredContent: {
      ...structuredOf(result), cancellation,
      ...(before.markers.some((marker, i) => marker.kind === "cell_editor" && !this._markerResidency(args.app, before.markers)[i]) ? { cell_editing: true } : {}),
      ...(observe && state ? { ...observationFields(state), ...stalenessFields(state), observation: state } : {}),
    } };
    return result;
  }

  async _sendNativeNavigation(args, target, parsed, menuContext, office = false) {
    const actionEpoch = this._sessionEpoch || 0;
    if (this.stoppedByUser) return runtimeError("stopped_by_user", "Computer Use stopped; no key sent", "not_sent");
    // The Office helper checks same-PID owned popups before activating once.
    // Ordinary navigation keeps its existing foreground preparation contract.
    if (!office && !menuContext) {
      await this._cua("bring_to_front", { pid: target.pid, window_id: target.window_id }).catch(() => {});
    }
    if (this.stoppedByUser || actionEpoch !== (this._sessionEpoch || 0)) {
      return runtimeError(this.stoppedByUser ? "stopped_by_user" : "session_changed",
        "Control session stopped or changed before native key delivery; no key sent", "not_sent");
    }
    const transport = sendWindowsKey(this._childEnv(), target.window_id, target.pid, parsed, office && Boolean(officeKeyChord(parsed)));
    this._invalidateTrees(args.app);
    if (!transport.ok || (parsed.kind === "press_key" && parsed.key === "return")) this._nativeMenuContext = null;
    return win32KeyResult(args.app, parsed, transport);
  }

  async _pressKey(args, observe) {
    const operationEpoch = this._sessionEpoch || 0;
    const parsed = parseKeyChord(args.key);
    if (!parsed) {
      this._nativeMenuContext = null;
      return { isError: true, content: [{ type: "text", text: "key is required" }] };
    }
    const menuKey = isContextMenuKey(parsed);
    const plainEscape = parsed.kind === "press_key" && parsed.key === "escape";
    // Resolution, fresh guard, delivery and verification share a deadline below
    // the host's 110-second ceiling.
    const operationContext = IS_WIN && (menuKey || plainEscape)
      ? { active: true, deadline: Date.now() + 100000 } : null;
    const target = await this._resolveTarget(args.app, args.window_id, operationContext);
    if (this.stoppedByUser || operationEpoch !== (this._sessionEpoch || 0)) {
      return runtimeError(this.stoppedByUser ? "stopped_by_user" : "session_changed",
        "Control session stopped or changed during key target resolution; no key sent", "not_sent");
    }
    const menuContext = this._menuContextFor(target);
    const plainNavigation = parsed.kind === "press_key" && WINDOWS_NATIVE_NAV_KEYS.has(parsed.key);
    const shiftedTab = parsed.kind === "hotkey" && parsed.keys.length === 2
      && parsed.keys.includes("shift") && parsed.keys.includes("tab");

    if (IS_WIN && (plainNavigation || shiftedTab)) {
      return this._sendNativeNavigation(args, target, parsed, menuContext, isOfficeTarget(target));
    }

    if (IS_WIN && (menuKey || plainEscape)) {
      if (menuKey) this._nativeMenuContext = null;
      if (!nativeKeyChord(parsed)) {
        return win32KeyResult(args.app, parsed, sendWindowsKey(this._childEnv(), target.window_id, target.pid, parsed));
      }
      const guardEpoch = this._sessionEpoch || 0;
      // A minimized/background target makes the native helper's own activation
      // fail (foreground_mismatch, zero sent). The driver route proved able to
      // restore and foreground the window; do it before the fresh guard capture.
      // Skip while a native menu intent is open: activating the owner could
      // dismiss its popup.
      if (!menuContext && !isOfficeTarget(target)) {
        await this._cua("bring_to_front", { pid: target.pid, window_id: target.window_id }).catch(() => {});
        if (this.stoppedByUser || guardEpoch !== (this._sessionEpoch || 0)) {
          return liveGuardBlocked(this.stoppedByUser ? "stopped_by_user" : "session_changed",
            `${menuKey ? "Menu" : "Escape"} blocked because the control session stopped or changed during foreground preparation; no key sent.`, "session_not_current");
        }
      }
      let fresh;
      try {
        fresh = await this._getAppState({ app: args.app, window_id: target.window_id, refresh: true,
          include_screenshot: false, include_tree: true, _waitContext: operationContext });
      } catch (error) {
        const stopped = this.stoppedByUser || error.code === "stopped_by_user";
        const prefix = menuKey ? "menu" : "escape";
        return liveGuardBlocked(stopped ? "stopped_by_user" : error.code === "session_changed" ? "session_changed" : `${prefix}_live_capture_failed`,
          `${menuKey ? "Menu" : "Escape"} blocked because the fresh cancellation guard capture failed; no key sent.`, error.code || "capture_exception");
      }
      if (this.stoppedByUser || guardEpoch !== (this._sessionEpoch || 0)) {
        return liveGuardBlocked(this.stoppedByUser ? "stopped_by_user" : "session_changed",
          `${menuKey ? "Menu" : "Escape"} blocked because the control session stopped or changed after capture; no key sent.`, "session_not_current");
      }
      const guard = liveTreeGuard(fresh, target);
      if (!guard.usable) {
        return liveGuardBlocked(menuKey ? "menu_live_capture_untrusted" : "escape_live_capture_untrusted",
          `${menuKey ? "Menu" : "Escape"} blocked because the fresh cancellation guard was not trustworthy (${guard.reason}); no key sent.`, guard.reason);
      }
      let before = guard.cancellation;
      if (plainEscape && menuContext && before.markers.length === 0) {
        before = { kind: "context_menu", markers: [{ kind: "context_menu", role: null, name: "native menu routing intent", element_index: null }] };
      }
      const hasCancellationEvidence = before.markers.length > 0;
      if (!guard.complete && !hasCancellationEvidence) {
        return liveGuardBlocked(menuKey ? "menu_tree_incomplete" : "escape_cancellation_state_uncertain",
          `${menuKey ? "Menu" : "Escape"} blocked: partial tree had no positive editor or popup evidence; no key sent.`, "incomplete_tree_without_cancellation_evidence");
      }
      if (menuKey && !hasCancellationEvidence) {
        const transport = sendWindowsKey(this._childEnv(), target.window_id, target.pid, parsed);
        this._invalidateTrees(args.app);
        if (transport.ok) this._nativeMenuContext = {
          pid: Number(target.pid), window_id: Number(target.window_id), expiresAt: Date.now() + NATIVE_MENU_CONTEXT_MS,
        };
        return win32KeyResult(args.app, parsed, transport);
      }
      const escape = { kind: "press_key", key: "escape" };
      const transport = sendWindowsKey(this._childEnv(), target.window_id, target.pid, escape);
      this._nativeMenuContext = null;
      return this._postCancellation(args, target, escape, transport, before, observe, guardEpoch, operationContext.deadline);
    }

    if (IS_WIN && isOfficeTarget(target) && (parsed.kind === "hotkey" || officeKeyChord(parsed))) {
      if (!officeKeyChord(parsed)) {
        this._nativeMenuContext = null;
        return win32KeyResult(args.app, parsed, sendWindowsKey(this._childEnv(), target.window_id, target.pid, parsed, true));
      }
      // Preserve the current document/cell focus; never search for an Edit control.
      const result = await this._sendNativeNavigation(args, target, parsed, menuContext, true);
      this._nativeMenuContext = null;
      return result;
    }

    // The same bounded editing chords are valid outside Office. On XAML apps,
    // the driver's foreground hotkey can still take its background accelerator
    // lookup and reject Ctrl+S/Ctrl+End. Choose the native transport BEFORE the
    // single attempt, keeping the current edit/popup focus rather than searching
    // for an arbitrary Edit. Explicit background and indexed inputs stay exact.
    const requestedForeground = callerDeliveryOpts(args).foreground === true;
    const editingChord = IS_WIN && args.element_index == null && officeKeyChord(parsed);
    if (editingChord && (requestedForeground || (args.delivery_mode == null
      && this._readTargetFocus(target)?.target_foreground === true))) {
      if (requestedForeground) {
        const activation = await this._activateTarget(target);
        if (activation.isError) return activation;
      }
      if (this.stoppedByUser || operationEpoch !== (this._sessionEpoch || 0)) {
        return runtimeError(this.stoppedByUser ? "stopped_by_user" : "session_changed",
          "Control session stopped or changed before editing key delivery; no key sent", "not_sent");
      }
      // The legacy Office flag selects the helper's editing-chord allowlist;
      // target ownership/focus checks are identical for all applications.
      return this._sendNativeNavigation(args, target, parsed, menuContext, true);
    }


    // Preserve the established native handling for non-navigation keys while a
    // positively identified in-app overlay is present. Delete/backspace are not
    // enabled outside this guarded route.
    const cached = this.targets.get(normalize(args.app)) || {};
    const editing = cached.tree_actionable === true && treeHasCellEditor(cached.elements);
    const overlay = cached.tree_actionable === true && treeHasContextOverlay(cached.elements);
    if (IS_WIN && overlay && overlayKeyAction(parsed)) {
      const overlayEpoch = this._sessionEpoch || 0;
      await this._cua("bring_to_front", { pid: target.pid, window_id: target.window_id }).catch(() => {});
      if (this.stoppedByUser || overlayEpoch !== (this._sessionEpoch || 0)) {
        return runtimeError(this.stoppedByUser ? "stopped_by_user" : "session_changed",
          "Control session stopped or changed during foreground preparation; no key sent", "not_sent");
      }
      const transport = sendWindowsKey(this._childEnv(), target.window_id, target.pid, parsed);
      this._invalidateTrees(args.app);
      if (!transport.ok) this._nativeMenuContext = null;
      return win32KeyResult(args.app, parsed, transport);
    }

    // An unrelated action can dismiss a native popup; do not carry routing intent across it.
    this._nativeMenuContext = null;
    let extra = this._elementFields(args.app, args.element_index);
    const passedIndex = extra.element_index != null;
    const editableTarget = !passedIndex || this._elementIsEditable(args.app, extra.element_index);
    if (keyNeedsEditorFocus(parsed) && editableTarget && !overlay && !editing && !menuContext) {
      sendUiaFocus(this._childEnv(), target.window_id);
      extra = {};
    }
    const cuaName = parsed.kind === "hotkey" ? "hotkey" : "press_key";
    const payload = parsed.kind === "hotkey"
      ? { pid: target.pid, window_id: target.window_id, keys: parsed.keys, ...extra }
      : { pid: target.pid, window_id: target.window_id, key: parsed.key, ...extra };
    return this._cuaAction(cuaName, payload, observe, callerDeliveryOpts(args));
  }

  async _setValue(args, observe) {
    const target = await this._resolveTarget(args.app, args.window_id);
    const payload = {
      pid: target.pid,
      window_id: target.window_id,
      value: String(args.value ?? ""),
      ...this._elementFields(args.app, args.element_index),
    };
    return this._cuaAction("set_value", payload, observe);
  }

  async _pasteText(args, observe) {
    this._nativeMenuContext = null;
    const operationEpoch = this._sessionEpoch || 0;
    const cancelled = () => this.stoppedByUser || operationEpoch !== (this._sessionEpoch || 0);
    const cancellation = () => runtimeError(this.stoppedByUser ? "stopped_by_user" : "session_changed",
      "Control session stopped or changed during paste preparation; no paste sent", "not_sent");
    const target = await this._resolveTarget(args.app, args.window_id);
    if (cancelled()) return cancellation();
    // Preserve owned popup focus. Prepare foreground through the driver before
    // the single native paste, rather than relying on a background helper to
    // acquire foreground with SetForegroundWindow alone.
    if (IS_WIN && this._readTargetFocus(target)?.target_foreground === false) {
      const activation = await this._activateTarget(target);
      if (cancelled()) return cancellation();
      if (activation.isError) return activation;
    }
    if (!args.pasteOnly) {
      const value = String(args.text ?? "");
      const clip = await this._cua("clipboard_write", { text: value }).catch(() => null);
      if (cancelled()) return cancellation();
      if (!clip || clip.isError) {
        const wrote = writeClipboardText(value);
        if (!wrote) {
          return runtimeError("clipboard_write_failed", "clipboard write failed; no paste sent", "not_sent");
        }
      }
    }
    if (cancelled()) return cancellation();
    if (IS_WIN) {
      // EnsureForeground in the helper preserves an already-focused owned panel.
      const parsed = { kind: "hotkey", keys: ["ctrl", "v"] };
      const transport = sendWindowsKey(this._childEnv(), target.window_id, target.pid, parsed);
      this._invalidateTrees();
      return win32KeyResult(args.app, parsed, transport);
    }
    return this._cuaAction("hotkey", {
      pid: target.pid, window_id: target.window_id, keys: IS_MAC ? ["command", "v"] : ["ctrl", "v"],
    }, observe);
  }

  setTempDir(dir) {
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    this.tempDir = dir;
    this.cursorTheme.setDir(dir);
    setNativeCacheDir(path.join(dir, "native-cache"));
    // The frame needs a place to talk to whichever process is controlling. Same
    // directory the captures already use: it belongs to the plugin's data, so a
    // reload finds it and a session teardown can clear it.
    if (this.banner && typeof this.banner.setDir === "function") this.banner.setDir(dir);
  }

  _childEnv() {
    const env = { ...process.env };
    if (this.cursorTheme?.dir) env.CUA_DRIVER_CURSOR_THEME_DIR = this.cursorTheme.dir;
    // The curated plugin environment omits USERPROFILE. Restore its actual OS
    // value for the driver's supported persistent cursor.badges preference.
    if (IS_WIN && !env.USERPROFILE) env.USERPROFILE = require("node:os").homedir();
    if (this.tempDir) {
      env.TMP = this.tempDir;
      env.TEMP = this.tempDir;
      env.TMPDIR = this.tempDir;
    }
    // The frame reads its colour from here, so a themed app never leaves a
    // hard-coded blue frame on screen. Unset means "use the frame's own
    // default", which is what an older host that sends no accent expects.
    if (this.agentAccent) env.OCU_BANNER_ACCENT = this.agentAccent;
    return env;
  }

  async setCursorAppearance(appearance) {
    this.cursorTheme.setPalette(appearance?.agentCursor);
    const child = this.child;
    if (!child || this.status !== "running") return;
    try {
      const id = await this.cursorTheme.prepare(this.info.exe, this._childEnv());
      // A stale build must never repaint a newer choice or a replacement task.
      if (this.child !== child || this.cursorTheme.id !== id || this.stoppedByUser) return;
      this._cursorThemeId = id;
      await this._applyCursorTheme();
      this.cursorStyleError = this._cursorBadgeError || "";
    } catch (error) { this.cursorStyleError = error.message; }
  }

  async _applyCursorTheme() {
    if (!this._cursorThemeId) return;
    const result = await this._rpcUnlocked("tools/call", {
      name: "set_agent_cursor_theme", arguments: { theme_id: this._cursorThemeId },
    }, START_TIMEOUT_MS);
    if (result?.isError) throw new Error(textFromResult(result) || "Cursor theme was rejected");
  }

  async _configureCursorStyle() {
    let themeError = "";
    try { await this._applyCursorTheme(); } catch (error) { themeError = error.message; }
    // The documented driver-level preference persists across sessions.
    try {
      const result = await this._rpcUnlocked("tools/call", {
        name: "set_config", arguments: { "cursor.badges": "off" },
      }, START_TIMEOUT_MS);
      if (result?.isError) throw new Error(textFromResult(result) || "Cursor badges setting was rejected");
      this._cursorBadgeError = "";
    } catch (error) { this._cursorBadgeError = error.message; }
    const error = [themeError, this._cursorBadgeError].filter(Boolean).join("; ");
    if (error) throw new Error(error);
  }

  /** Adopt the host's accent; the next frame spawn picks it up. */
  setAgentAccent(accent) {
    const strong = accent && typeof accent.strong === "string" ? accent.strong.trim() : "";
    this.agentAccent = strong || null;
  }

  binaryPath() {
    const info = probeCua();
    if (!info.installed || !info.mcpCommand) {
      throw new Error("cua-driver not installed. Open the Computer Use panel and install the driver.");
    }
    this.info.exe = info.mcpCommand;
    this.info.version = info.version;
    this.info.mcpArgs = info.mcpArgs && info.mcpArgs.length ? info.mcpArgs : ["mcp"];
    return info;
  }

  // Snapshot must stay cheap enough for the panel to poll. Both probes are
  // injected through these hooks so tests (and future caching) can replace them
  // without touching the module-level driver discovery.
  // probeCua() spawns `cua-driver manifest`, so it must never run on the panel's
  // polling cadence. Five seconds is far below human patience for "did the driver
  // disappear?" while keeping the spawn rate negligible.
  _cachedProbe(ttlMs = 5_000) {
    const now = Date.now();
    if (this._probeCache && now - this._probeAt < ttlMs) return this._probeCache;
    const probed = this._probeDriver();
    this._probeCache = probed;
    this._probeAt = now;
    return probed;
  }

  _probeInstall() {
    return installPreview();
  }

  snapshot() {
    const probed = this._cachedProbe();
    const feed = this._feed();
    return {
      status: this.status,
      lastError: this.lastError,
      stoppedByUser: this.stoppedByUser,
      // Which route served the most recent action, and why it did not if it did not.
      // The channel being available while actions keep falling back is exactly the
      // kind of thing that needs evidence rather than intuition.
      route: this.lastRoute || null,
      routeHint: this.lastRouteHint || "",
      platform: process.platform,
      arch: process.arch,
      exe: this.info.exe || probed.path,
      version: this.info.version || probed.version,
      lastFrame: this.lastFrame,
      stderrTail: this.stderrTail,
      cursorStyleError: this.cursorStyleError,
      probe: probed,
      install: this._probeInstall(),
      interruption: this.lastInterrupt,
      lastUserInputAt: this._lastUserInputAt || null,
      userInputGuard: this._systemIdleMs() == null ? "unavailable" : "active",
      // Who holds desktop input, since when, and how close it is to expiring. The
      // panel needs this to say "controlled" truthfully: the frame being up is the
      // claim, and the idle clock is the evidence for or against it.
      lease: this._lease ? {
        owner: this._lease.owner,
        heldMs: Math.max(0, Date.now() - this._lease.acquiredAt),
        idleMs: this.leaseIdleMs(),
        ttlMs: LEASE_TTL_MS,
      } : null,
      overlay: this.banner ? (this.banner.active ? "up" : "down") : "absent",
      teardown: this.lastTeardown,
      // The turn the frame is scoped to, and the last hand-over that ended. The
      // panel can now answer "is this controlled right now" from the same facts
      // the runtime acts on instead of inferring it from status.
      turn: this._turn ? { sessionId: this._turn.sessionId, turnId: this._turn.turnId } : null,
      handover: this.lastHandover,
      activity: {
        current: feed.current ? { ...feed.current } : null,
        steps: feed.steps.map((step) => ({ ...step })),
      },
      caption: this._bannerText(),
      target: this.lastFrame ? {
        app: this.lastFrame.app || "",
        pid: this.lastFrame.pid ?? null,
        windowId: this.lastFrame.window_id ?? null,
        at: this.lastFrame.at || null,
      } : null,
    };
  }

  // Panel polling runs every few hundred milliseconds; shipping a whole
  // screenshot data URL on each tick would cost megabytes per second for a
  // thumbnail nobody re-renders that often.
  compactSnapshot() {
    const snap = this.snapshot();
    return {
      ...snap,
      lastFrame: snap.lastFrame ? { ...snap.lastFrame, imageDataUrl: null } : null,
    };
  }

  async ensureRunning() {
    if (this.status === "running" && this.child) return;
    if (this.stoppedByUser) {
      const error = new Error(INTERRUPT_DIRECTIVE);
      error.code = "stopped_by_user";
      throw error;
    }
    await this.start();
  }

  // Compile the native helper assemblies once, off the action path. A failed or
  // slow warm-up costs nothing: every script still compiles inline when needed.
  //
  // This cannot be a detached child process: inside Electron process.execPath is
  // the AsterDesk binary, and ELECTRON_RUN_AS_NODE does not apply to this build
  // (measured: the helper never ran). Compiling here through an async PowerShell
  // spawn costs no main-thread time and needs no extra runtime.
  warmNative() {
    if (this._warmed || !IS_WIN) return;
    this._warmed = true;
    const powershell = resolvePowerShell({});
    for (const name of Object.keys(UNITS)) {
      const script = path.join(__dirname, "scripts", name);
      Promise.resolve()
        .then(() => compileAsync(script, { powershell }))
        .catch(() => false);
    }
  }

  start() {
    // Clearing the interrupt has to precede the already-running check. An aborted
    // turn leaves stoppedByUser set while the driver child stays alive, so the early
    // return below would skip the reset and every later call would answer
    // INTERRUPT_DIRECTIVE forever -- the panel's Start included. Starting is an
    // explicit act by the user; it re-authorises the desktop whatever stopped it.
    this.stoppedByUser = false;
    if (this.status === "running" && this.child) return Promise.resolve();
    if (this._starting) return this._starting;
    this.status = "starting";
    this.lastError = "";
    const starting = this._startChild().finally(() => {
      if (this._starting === starting) this._starting = null;
    });
    this._starting = starting;
    return starting;
  }

  async _startChild() {
    this._killChild();
    const info = this.binaryPath();
    this._cursorThemeId = null;
    try {
      do {
        this._cursorThemeId = await this.cursorTheme.prepare(info.mcpCommand, this._childEnv());
      } while (this._cursorThemeId !== this.cursorTheme.id && !this.stoppedByUser && this.status === "starting");
      this.cursorStyleError = "";
    } catch (error) { this.cursorStyleError = error.message; }
    if (this.stoppedByUser || this.status !== "starting") throw new Error("Driver startup was cancelled");
    const child = spawn(info.mcpCommand, info.mcpArgs, {
      cwd: path.dirname(info.mcpCommand),
      env: this._childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.buf = "";
    this.nextId = this.nextId || 1;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (this.child === child) this._onStdout(chunk); });
    child.stderr.on("data", (chunk) => {
      if (this.child !== child) return;
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4000);
    });
    const onDead = (why) => {
      if (this.child !== child) return;
      this._sessionEpoch = (this._sessionEpoch || 0) + 1;
      this.targets.clear();
      this._nativeMenuContext = null;
      this._failAll(new Error(why));
      this.child = null;
      // A driver failure invalidates input state, not the host task. Keep its
      // indicator and independent heartbeat up while the agent decides how to
      // recover or report the error. Unattributed callers retain crash teardown.
      this._controlDepth = 0;
      this.releaseInputLease();
      if (!this._taskHandoverActive()) {
        this._handoverActive = false;
        this._clearLeaseSweep();
        this._stopFrame();
        void this.drainOverlayTeardown();
      }
      if (this.status !== "stopped") {
        this.status = "error";
        this.lastError = why;
      }
    };
    child.on("error", (err) => onDead(`runtime spawn failed: ${err.message}`));
    child.on("exit", (code, signal) => {
      onDead(`runtime exited (${signal || code})`);
    });
    try {
      const init = await this._rpcUnlocked(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cn.star.computer-use", version: PLUGIN_VERSION },
        },
        START_TIMEOUT_MS,
      );
      if (this.child !== child || this.stoppedByUser) throw new Error("Driver startup was cancelled or replaced");
      this._write({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.status = "running";
      if (init?.serverInfo?.version) this.info.version = init.serverInfo.version;
      try {
        await this._configureCursorStyle();
      } catch (error) { this.cursorStyleError = error.message; }
      await this._cua("set_config", { key: "max_image_dimension", value: MAX_IMAGE_DIMENSION }).catch(() => {});
      // Opening the CDP channel is a start-of-session concern: the decision needs
      // the machine as it is before the first action, and doing it mid-action would
      // mean killing an app the caller is working with.
      await this._ensureProtocolChannels().catch(() => {});
    } catch (err) {
      if (this.child === child) {
        this._killChild();
        this.status = this.stoppedByUser ? "stopped" : "error";
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      throw err;
    }
  }

  // A CDP port only exists if the app was started with the flag, so an app that is
  // already running can never be reached on the fast route. Reconciling that once
  // at runtime start is worth more than doing it per launch_app call, because the
  // app an agent wants is usually already up. Anyone who may lose work is skipped:
  // restartPolicy says "restart" only for apps with nothing to save (a music
  // player), while editors, browsers and Electron hosts answer "ask" and are left
  // alone with the existing hint.
  async _ensureProtocolChannels() {
    if (!routeProtocol.enabled() || this._channelPassDone) return;
    this._channelPassDone = true;
    let windows = [];
    try { windows = await this._listWindowsRaw(); } catch { return; }
    const byExe = new Map();
    for (const win of windows) {
      const exe = routeProtocol.exeOf(win);
      if (!exe) continue;
      const key = exe.toLowerCase();
      if (!byExe.has(key)) byExe.set(key, { exe, pids: new Set(), title: win.title || "" });
      const entry = byExe.get(key);
      if (win.pid != null) entry.pids.add(Number(win.pid));
      if (!entry.title) entry.title = win.title || "";
    }
    for (const entry of byExe.values()) {
      try { await this._promoteProtocolChannel(entry); } catch { /* one app never blocks the rest */ }
    }
  }

  async _promoteProtocolChannel({ exe, pids, title }) {
    const { debugArgs, restartPolicy } = require("./chromium-app");
    const debug = debugArgs(exe, routeProtocol.DEFAULT_PORT);
    if (!debug.ok) return;
    const policy = restartPolicy(exe);
    if (policy.action !== "restart") return;
    // Never stop the host driving us, the driver itself, or the shell.
    const stem = path.basename(exe).toLowerCase();
    if (["asterdesk.exe", "cua-driver.exe", "explorer.exe", "cmd.exe", "powershell.exe"].includes(stem)) return;
    const selfDir = process.execPath ? path.dirname(process.execPath).toLowerCase() : "";
    if (selfDir && exe.toLowerCase().startsWith(selfDir)) return;
    // Already answering on the port: nothing to restart.
    const decision = await routeProtocol.plan("click", {}, { executable_path: exe, window_title: title });
    if (decision.reason !== "port_closed") return;
    const targets = [...pids].filter((pid) => Number.isInteger(pid) && pid > 0);
    if (!targets.length) return;
    for (const pid of targets) {
      try { spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }); } catch { /* already gone */ }
    }
    // Give the single-instance lock time to clear, or the relaunch becomes a new
    // process that immediately forwards to the dying one and shows no window.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    routeProtocol._resetPortCache();
    const relaunched = await this._launchWithDebugPort(exe, path.basename(exe, path.extname(exe)));
    // Killing an app and failing to bring it back is far worse than staying on the
    // slow route. If the debug launch produced no window, put the app back the way
    // the driver would have.
    if (!relaunched) {
      try { await this._cua("launch_app", { launch_path: exe }); } catch { /* best effort */ }
    }
  }

  // Why a stop happened decides what it means. ESC and the panel's emergency stop
  // are the user taking the desktop back, so a queued call must not resume on its
  // own. An agent that stops itself, or a plugin being unloaded, is not a user
  // interruption -- telling the model "the user pressed Esc" when nobody did would
  // make it report something false about the person it is working for.
  stop(reason, { source } = {}) {
    this._handoverActive = false;
    this._controlDepth = 0;
    this._inflight = 0;
    this.releaseInputLease();
    this._clearLeaseSweep();
    if (this._bannerHideTimer) {
      clearTimeout(this._bannerHideTimer);
      this._bannerHideTimer = null;
    }
    const text = reason || "stopped";
    const origin = source || (/esc/i.test(text) ? "escape" : /lease/i.test(text) ? "lease" : "panel");
    const userStop = origin === "escape" || origin === "panel";
    // A lease expiry returns the desktop without cancelling anything, so it is not
    // an interruption either -- it is recorded in lastHandover by releaseHandover.
    if (origin !== "lease") {
      this.lastInterrupt = { at: new Date().toISOString(), source: origin, reason: text };
    }
    if (userStop) this.stoppedByUser = true;
    this._starting = null;
    this.status = "stopped";
    this.lastError = reason || "";
    this._failAll(new Error(reason || "Computer Use stopped"));
    this._failAll(new Error(reason || "Computer Use stopped"));
    this._stopFrame();
    // Removing the frame is a claim about the screen, so it gets verified instead
    // of assumed: Codex tracks overlay destruction the same way and reports
    // "overlay closed before ..." whenever the layer outlives its use.
    void this.drainOverlayTeardown();
    this._killChild();
  }

  // Resolves once the overlay process is verifiably gone (or the deadline passes)
  // and records the outcome in lastTeardown so the panel and the tests can read
  // it. Never rejects, never blocks stop().

  // Stopping a frame is the event a drain has to be able to tell apart from a
  // repeated request: each stop takes a new sequence number, and a drain records
  // which one it covered. Without this a second stop during an in-flight drain is
  // either double-counted or silently left unverified.
  _stopFrame() {
    this._frameSeq = (this._frameSeq || 0) + 1;
    if (this.banner) this.banner.stop();
  }

  drainOverlayTeardown(timeoutMs = BANNER_TEARDOWN_MS) {
    // A repeat request for the same frame is answered with the drain already in
    // flight -- re-running it would double-count. A request that arrives after a
    // *new* frame was stopped is a different frame, and that one has to be verified
    // on its own: returning the earlier promise would report "drained" about a
    // layer that is no longer the one on screen. The frame sequence number is what
    // tells the two apart.
    const seq = this._frameSeq || 0;
    if (this._draining && seq === this._drainCovered) return this._draining;
    const previous = this._draining;
    this._drainCovered = seq;
    // run() is wrapped so a synchronous throw cannot escape stop(): the contract is
    // that this never rejects, and that must hold for the sync case too.
    const run = () => (this.banner && typeof this.banner.drain === "function"
      ? Promise.resolve().then(() => this.banner.drain(timeoutMs))
      : Promise.resolve({ drained: true, reason: "no_overlay" }));
    const settled = (previous ? previous.catch(() => null) : Promise.resolve())
      .then(run)
      .catch((error) => ({ drained: false, reason: `error: ${error && error.message ? error.message : String(error)}` }))
      .then((result) => {
        this.lastTeardown = { at: new Date().toISOString(), ...result };
        return this.lastTeardown;
      });
    this._draining = settled;
    // Only clear the slot this promise owns: a later chained drain may already have
    // replaced it, and nulling that would hide an unverified frame.
    settled.then(() => { if (this._draining === settled) { this._draining = null; this._drainCovered = 0; } });
    return settled;
  }
  // Electron exposes the OS idle timer in the process the plugin runs in; when it
  // is missing the guard reports itself unavailable instead of spawning a probe.
  _systemIdleMs() {
    if (process.platform !== "win32") return null;
    if (this._idleProbe === undefined || this._idleProbe === null) {
      try {
        const { powerMonitor } = require("electron");
        this._idleProbe = powerMonitor && typeof powerMonitor.getSystemIdleTime === "function" ? powerMonitor : false;
      } catch {
        this._idleProbe = false;
      }
    }
    if (!this._idleProbe) return null;
    try {
      const seconds = this._idleProbe.getSystemIdleTime();
      return Number.isFinite(seconds) ? seconds * 1000 : null;
    } catch {
      return null;
    }
  }

  // True when the newest input on the machine landed after our last action and
  // outside the grace window that covers our own injected input.
  _userInputSinceAction() {
    if (!this._lastActionAt) return false;
    const idle = this._systemIdleMs();
    if (idle == null) return false;
    const sinceAction = Date.now() - this._lastActionAt;
    if (sinceAction <= USER_INPUT_GRACE_MS) return false;
    return idle < sinceAction - USER_INPUT_GRACE_MS;
  }

  _noteUserInput(app) {
    this._lastUserInputAt = Date.now();
    this._invalidateTrees();
    this._lastActionAt = 0;
    const result = runtimeError("stale_tree", USER_INPUT_NOTICE, "not_sent");
    result.structuredContent.user_input_detected = true;
    result.structuredContent.app = app || null;
    return result;
  }

  _interruptedResult() {
    const result = runtimeError("stopped_by_user", INTERRUPT_DIRECTIVE, "not_sent");
    result.structuredContent.interruption = this.lastInterrupt;
    result.structuredContent.do_not_retry = true;
    result.structuredContent.retry_safe = false;
    return result;
  }

  // Compatibility path for driver capture only; WGC does not need activation.
  _readTargetFocus(target) {
    return readFocusState(this._childEnv(), target.window_id, target.pid);
  }

  async _activateTarget(target) {
    const epoch = this._sessionEpoch || 0;
    const current = () => !this.stoppedByUser && epoch === (this._sessionEpoch || 0);
    if (!current()) return runtimeError("session_changed", "Control stopped or changed; no activation sent", "not_sent");
    let focus = this._readTargetFocus(target);
    let attempted = false;
    let driver;
    if (focus?.target_foreground !== true) {
      attempted = true;
      try { driver = await this._cua("bring_to_front", { pid: target.pid, window_id: target.window_id }); }
      catch { /* Verify actual foreground below, without replaying input. */ }
      if (!current()) return runtimeError("session_changed", "Control stopped or changed during activation; no input sent", "not_sent");
      focus = this._readTargetFocus(target);
    }
    const s = structuredOf(driver);
    const verified = focus?.target_foreground === true
      || (!focus && !driver?.isError && Number(s.now_fg_hwnd) === Number(target.window_id));
    const activation = { status: verified ? "foreground" : "unavailable", attempted,
      target_hwnd: target.window_id, foreground_hwnd: focus?.foreground_hwnd ?? s.now_fg_hwnd ?? null };
    if (!verified) {
      const result = runtimeError("foreground_unavailable", "Target activation could not be verified; no input sent. Inspect the blocking window before continuing.", "not_sent");
      result.structuredContent.activation = activation;
      return result;
    }
    return { content: [], structuredContent: { activation } };
  }

  // Preserve the existing hand-over gate for any foreground change.
  async _ensureCaptureForeground(target, includeScreenshot) {
    if (!includeScreenshot) return null;
    if (this.stoppedByUser) return null;
    if (!(Number(this._controlDepth) > 0)) return null;
    const pid = Number(target && target.pid);
    const windowId = target && target.window_id;
    if (!Number.isFinite(pid) || windowId == null) return null;
    try {
      const result = await this._cua("bring_to_front", { pid, window_id: windowId });
      const structured = structuredOf(result);
      if (structured.landed_on_target === false) return false;
      // Retain the driver's existing settle delay without assuming its backend.
      await sleep(CAPTURE_SETTLE_MS);
      return true;
    } catch {
      return null;
    }
  }

  // A screenshot over the protocol channel. Only for Chromium-family targets with a
  // reachable page; returns null for everything else so the caller keeps whatever
  // the driver produced rather than branching on engine names at the call site.
  async _protocolScreenshot(target) {
    // Every way out of this function records why. An earlier version returned a bare
    // null and that cost a real-machine debugging round: the observation line said
    // "blank" with no indication that the channel had been declined at all, so
    // "the fallback did not fire" and "the fallback fired and the page was blank"
    // were indistinguishable from outside. A refusal is a fact about the run and
    // belongs in the record.
    const decline = (why, detail) => {
      this._protocolDecline = { at: new Date().toISOString(), why, ...(detail ? { detail } : {}) };
      return null;
    };
    if (!routeProtocol.enabled()) return decline("channel_disabled");
    // Reaching into another process's page is a larger privilege than copying its
    // window bitmap, so it takes the same authorisation the raise takes: a control
    // call is on the stack. Before that point the driver frame -- blank or not -- is
    // the only thing we are entitled to look at, and the caller still gets its
    // "blank" verdict.
    //
    // This is the same predicate _ensureCaptureForeground uses, which is the point:
    // one question (is the desktop ours right now?) asked in one place, not a
    // second, subtly different one invented for this function.
    if (!(Number(this._controlDepth) > 0)) {
      return decline("no_handover", `depth=${this._controlDepth}`);
    }
    // The path is asked for, not guessed: the driver reports the executable for a
    // pid on demand. Resolving it from a name would mean consulting the app catalog,
    // which is a launch-time index of installed apps -- the wrong source for a window
    // that is already on screen, and empty in a plugin process besides.
    let exePath = "";
    try {
      exePath = await this._executablePathFor(target);
    } catch {
      exePath = "";
    }
    if (!exePath) {
      return decline("no_executable_path", `app=${target && target.app} pid=${(target && target.pid) || "?"}`);
    }
    // Ask for the frame in the space the driver will be handed coordinates in. The
    // page is 1062x752 CSS at dpr 1.5 and the click space is 1279x906 physical, so an
    // unscaled CDP frame (1593x1128) is a different grid -- substituting it moved
    // every point by the ratio. Requesting window_bounds.width makes screenshot_width
    // equal window_bounds.width by construction, and imageToNativePoint's existing
    // scaling then has nothing left to correct.
    const bounds = target && (target.window_bounds || target.bounds);
    const wantWidth = bounds ? Number(bounds.width ?? bounds.w) : NaN;
    const withPath = {
      ...target,
      executable_path: exePath,
      target_width: Number.isFinite(wantWidth) && wantWidth > 0 ? Math.round(wantWidth) : 0,
    };
    // Record the path beside the observation rather than inside it. The observation's
    // shape is a contract that every capture test and several callers depend on, so it is
    // not the place to park a fact about the process; but answering "what did my press
    // land on" needs exactly this path, and must not spend a second driver round-trip to
    // get it.
    this._rememberExecutable(target, exePath);
    let shot = null;
    try {
      shot = await routeProtocol.capture(withPath);
    } catch (error) {
      return decline("capture_threw", error && error.message ? error.message : String(error));
    }
    if (!shot || !shot.data) return decline("channel_declined", `exe=${routeProtocol.exeOf(withPath)}`);
    const health = assessScreenshot({ data: shot.data, mimeType: "image/png" }, { app: target.app }, target, {});
    if (!health) return decline("no_verdict");
    if (health.verdict === "blank") return decline("page_blank", `size=${shot.width}x${shot.height}`);
    this._protocolDecline = null;
    // The frame has to travel as a content block, not as a bare base64 string.
    //
    // Returning shot.data directly put a string where every consumer expects
    // { type: "image", mimeType, data }: presentResult looked for image blocks in
    // content, found none, and appended "[screenshot not attached]" -- so the
    // channel answered, the observation said via=protocol, and the agent still got
    // no picture. A live session read that as "the screenshot is broken" and went
    // off to capture the screen with its own script. imageSize() had the same
    // trouble with a string (it reads .data), which silently disabled the
    // coordinate fix below: shipped was always 0x0, so useImageSize stayed false
    // and every click kept converting through the driver's dimensions instead of
    // the frame the agent was actually looking at.
    const image = { type: "image", mimeType: "image/png", data: String(shot.data) };
    return { image, health: { ...health, source: "cdp" } };
  }
  // The executable path for a window that is already running. Asked of the driver,
  // which owns the process: it reports this for a pid on demand. Resolving it from
  // the app name instead means consulting the app catalog, and that catalog is a
  // launch-time index of what is installed -- the wrong source for a process that is
  // already on screen, and not even readable from a plugin process. The name lookup
  // stays where it belongs, in launch_app.
  // The executable for a window, remembered from the capture that resolved it. Kept beside
  // the observation rather than in it: the observation's shape is a contract, and a path
  // describes the running process rather than what was seen. Answering "what did my press
  // land on" needs it, and must not spend a second driver round-trip to get it.
  _rememberExecutable(target, exePath) {
    const key = executableKey(target);
    if (!key || !exePath) return;
    if (!this._exePaths) this._exePaths = new Map();
    this._exePaths.set(key, exePath);
  }

  _knownExecutable(target) {
    const key = executableKey(target);
    if (!key || !this._exePaths) return "";
    return this._exePaths.get(key) || "";
  }
  async _executablePathFor(target) {
    if (!target) return "";
    const direct = [target.executable_path, target.exe_path, target.process_path]
      .find((value) => typeof value === "string" && /[\\/]/.test(value));
    if (direct) return direct;
    const pid = Number(target.pid);
    if (!Number.isFinite(pid) || pid <= 0) return "";
    let info = null;
    try {
      info = await this._cua("debug_window_info", { pid });
    } catch {
      return "";
    }
    // The driver reports exe_path and nothing else. Verified against the installed
    // 0.37.0 by calling debug_window_info on a live window: structuredContent carries
    // exe_path (D:\<app>\cloudmusic.exe), exe_basename, pid and windows[], and no
    // executable_path / process_path / exe / path at all. The earlier list of five
    // names was a guess, and guessing here is what hides the case that matters: if
    // the real field ever goes missing, that is a fact worth reporting, not something
    // to paper over by trying near-miss spellings.
    const record = structuredOf(info) || {};
    const value = record.exe_path;
    return typeof value === "string" && /[\\/]/.test(value) ? value : "";
  }

  beginControl(owner) {
    this._handoverActive = true;
    this._controlDepth += 1;
    this._lastToolAt = Date.now();
    this.acquireInputLease(owner);
    if (this._bannerHideTimer) {
      clearTimeout(this._bannerHideTimer);
      this._bannerHideTimer = null;
    }
    this.ensureBanner(this._bannerText());
    // Armed after the frame is up: the sweep's whole job is to notice a frame
    // that is still standing with nobody using it.
    this._armLeaseSweep();
  }
  endControl() {
    this._lastToolAt = Date.now();
    this._controlDepth = Math.max(0, this._controlDepth - 1);
    // The blue frame is a session-level signal, not a per-action flash. Stopping
    // it after each action makes thinking and tool switches look like task
    // completion. Only release the per-call input lease here, not the hand-over.
    if (this._controlDepth === 0) this.releaseInputLease();
  }

  // ---- input lease -------------------------------------------------------
  // Codex's model: desktop input is held under a lease that records the holder
  // and is released explicitly, and releasing twice is a reportable error rather
  // than a silent no-op ("window input lease was already released"). The report
  // is what makes a leaked release visible instead of invisible.

  acquireInputLease(owner) {
    const now = Date.now();
    const held = this._lease;
    if (held) {
      held.renewedAt = now;
      if (owner) held.owner = owner;
      this._armLeaseSweep();
      return held;
    }
    this._lease = {
      token: ++this._leaseSeq,
      owner: owner || "tool",
      acquiredAt: now,
      renewedAt: now,
    };
    this._armLeaseSweep();
    return this._lease;
  }

  releaseInputLease(token) {
    const held = this._lease;
    if (!held) return { released: false, reason: "already_released" };
    if (token != null && held.token !== token) return { released: false, reason: "token_mismatch" };
    this._lease = null;
    return { released: true, held_ms: Math.max(0, Date.now() - held.acquiredAt) };
  }

  // Keep a known task's indicator alive even if the helper exits between calls.
  // Only unattributed callers use the inactivity fallback.
  _armLeaseSweep() {
    if (this._leaseTimer || !this.banner || !this.banner.active) return;
    this._leaseTimer = setInterval(() => this._checkLease(), LEASE_SWEEP_MS);
    if (this._leaseTimer.unref) this._leaseTimer.unref();
  }

  _clearLeaseSweep() {
    if (!this._leaseTimer) return;
    clearInterval(this._leaseTimer);
    this._leaseTimer = null;
  }

  leaseIdleMs(now = Date.now()) {
    const seen = Math.max(this._lastToolAt || 0, this._lease ? this._lease.renewedAt : 0);
    if (!seen) return 0;
    return Math.max(0, now - seen);
  }

  _checkLease() {
    if (this._taskHandoverActive()) {
      // Escape recorded by an adopted helper must also interrupt during thinking.
      if (this.banner?.takeEscape?.()) {
        this.stop("stopped by Esc", { source: "escape" });
        return;
      }
      if (!this.banner?.active) this.ensureBanner(this._bannerText());
      return;
    }
    const frameUp = Boolean(this.banner && this.banner.active);
    if (!frameUp) {
      this._clearLeaseSweep();
      return;
    }
    if (this.stoppedByUser) {
      this._clearLeaseSweep();
      return;
    }
    // An action in flight is not an idle session: one RPC may legitimately take
    // RPC_TIMEOUT_MS, so expiring here would kill real work.
    if (this._inflight > 0) return;
    const idle = this.leaseIdleMs();
    if (idle < LEASE_TTL_MS) return;
    this.releaseHandover("lease expired");
  }

  // ---- turn scope --------------------------------------------------------

  _taskHandoverActive() {
    return Boolean(this._handoverActive && this._turn?.sessionId && this._turn?.turnId
      && !this.stoppedByUser && this.status !== "stopped");
  }

  noteTurn(turn) {
    const sessionId = turn && turn.sessionId ? String(turn.sessionId) : null;
    const turnId = turn && turn.turnId ? String(turn.turnId) : null;
    if (!sessionId && !turnId) return;
    const held = this._turn;
    if (held && held.sessionId === sessionId && held.turnId === turnId) return;
    // A new turn while the frame is still up means the previous turn ended without
    // us hearing about it (delivery is best-effort). Take the frame down rather
    // than attribute it to work that is no longer running.
    const endedTurn = Boolean(held && held.turnId !== turnId);
    this._turn = { sessionId, turnId, startedAt: Date.now() };
    // Not while a call is in flight. noteTurn runs synchronously ahead of the queued
    // action, so tearing the hand-over down here would zero _controlDepth under a
    // call that is still using it -- its remaining captures would stop raising the
    // target and come back as the blank PrintWindow surface this whole path exists
    // to avoid. The in-flight call finishes under the old authorisation, and the
    // frame comes down when the queue drains.
    if (endedTurn) {
      if (this._inflight > 0) this._pendingHandoverRelease = "turn replaced";
      else this.releaseHandover("turn replaced");
    }
  }

  // The host's own answer to "did the work stop": session:turnEnded carries
  // {sessionId, turnId, reason}. This is the signal the frame follows.
  handleTurnEnded(payload) {
    if (!payload || typeof payload !== "object") return null;
    const sessionId = payload.sessionId ? String(payload.sessionId) : null;
    const turnId = payload.turnId ? String(payload.turnId) : null;
    const held = this._turn;
    // No turn of ours was ever recorded: there is no frame to lower and nothing to
    // attribute. Ignoring this keeps a plugin that merely happens to be loaded from
    // reporting hand-overs it never made.
    if (!held) return null;
    // Both ids must match. An absent id on either side is unattributable, not a
    // wildcard: treating it as "skip this guard" lets a payload with no turnId lower
    // a frame belonging to another session, and lets a turn we cannot name lower
    // whatever turn is current -- the two cases these guards exist to prevent.
    if (sessionId !== held.sessionId) return null;
    if (turnId !== held.turnId) return null;
    const reason = payload.reason ? String(payload.reason) : "completed";
    const result = this.releaseHandover(`turn ${reason}`);
    if (reason === "aborted") {
      // The host cancelled this turn, so the agent is already standing down. Record
      // it as an interruption so a queued call cannot restart the work by itself.
      this.lastInterrupt = { at: new Date().toISOString(), source: "session", reason: `turn ${reason}` };
      this.stoppedByUser = true;
    }
    return result;
  }

  // One teardown for every way a hand-over ends: the frame goes down, the lease is
  // released, and the removal is verified. Cancellation (Esc / aborted turn) is a
  // separate decision owned by stop() and handleTurnEnded(); this only returns the
  // desktop.
  releaseHandover(reason) {
    this._handoverActive = false;
    const idle = this.leaseIdleMs();
    const held = this._lease;
    const wasUp = Boolean(this.banner && this.banner.active);
    this._controlDepth = 0;
    this.releaseInputLease();
    this._clearLeaseSweep();
    // The helper may already have exited after Esc. Clear its durable signal
    // even when no visible frame or input lease remains to tear down.
    this.banner?.clearEscape?.();
    // Deliberately not lastInterrupt: the panel reads that as "已中断", and a
    // finished hand-over is not an interruption.
    //
    // Only a real hand-over is recorded. Calling this again when nothing was held --
    // a second release in the same turn boundary -- would overwrite the record of
    // who held the desktop with a phantom "nobody had it", which is precisely the
    // question the panel is asking this field.
    if (!held && !wasUp) return this.lastHandover;
    this.lastHandover = {
      at: new Date().toISOString(),
      reason: String(reason || "released"),
      idle_ms: idle,
      owner: held ? held.owner : null,
      frame_was_up: wasUp,
    };
    if (wasUp) {
      this._stopFrame();
      void this.drainOverlayTeardown();
    }
    // The driver owns the cursor overlay: a full-screen WS_EX_LAYERED window
    // (Cua.AgentCursorOverlay, 5120x1600) that stays up for as long as the driver
    // process lives. Taking our own frame down and leaving the driver running still
    // leaves the screen looking controlled, and that is exactly what happened: the
    // turn had ended, our banner was gone, and the overlay was still on screen
    // because its owner was still alive.
    //
    // So ending a hand-over has to end everything that became visible because of it.
    // The next turn starts a fresh driver -- start() re-spawns -- which costs one
    // launch and is the only way to be certain the overlay is gone.
    //
    // This does not touch `status`. Ending a hand-over returns the desktop; it does
    // not cancel the task. Only the driver process goes; a later task can start it.
    if (wasUp || held) {
      this._killChild();
    }
    return this.lastHandover;
  }

  ensureBanner(text) {
    if (this.status !== "running" && !this._taskHandoverActive()) return;
    this.banner.start({
      env: this._childEnv(),
      text,
      onEsc: () => {
        if (this.status === "stopped") return;
        this.stop("stopped by Esc");
      },
    });
  }

  // ---- activity feed -----------------------------------------------------
  // One entry per tool call. The desktop pill shows `current`, the panel shows
  // `current` plus the ring of finished steps.

  _activityLabel(name, args) {
    const label = describeActivity(name, args);
    if (!label) return ACTIVITY_VERBS[name] || name;
    // click/drag/set_value carry only an element index; the cached tree usually
    // knows a human label for it, which is far more useful on the pill.
    if (/#\d+$/.test(label) && args && args.app && args.element_index != null) {
      const cached = this.targets.get(normalize(args.app));
      const element = Array.isArray(cached?.elements)
        ? cached.elements.find((item) => Number(item?.index) === Number(args.element_index))
        : null;
      const human = clipText(element?.label || element?.name || element?.title, 16);
      if (human) return clipText(`${ACTIVITY_VERBS[name] || name} ${human}`, 22);
    }
    return label;
  }

  _feed() {
    if (!this.activity || typeof this.activity !== "object") {
      this.activity = { current: null, steps: [], seq: 0 };
    }
    if (!Array.isArray(this.activity.steps)) this.activity.steps = [];
    if (!Number.isFinite(this.activity.seq)) this.activity.seq = 0;
    return this.activity;
  }

  _beginActivity(name, args, waiting) {
    if (!CONTROL_TOOLS.has(name)) return null;
    const feed = this._feed();
    const label = waiting
      ? clipText(`\u7b49\u5f85 ${describeActivity("get_app_state", args).replace(/^\u89c2\u5bdf\s*/, "")}`, 22)
      : this._activityLabel(name, args);
    const entry = {
      id: ++feed.seq,
      name,
      label: label || name,
      waiting: Boolean(waiting),
      startedAt: Date.now(),
      done: false,
    };
    feed.current = entry;
    this._syncBanner();
    return entry;
  }

  _endActivity(entry, result) {
    if (!entry || entry.done) return;
    entry.done = true;
    const feed = this._feed();
    const structured = result && typeof result === "object" ? structuredOf(result) : {};
    // A code can describe a successful outcome (e.g. target_window_closed).
    // Share the result failure predicate instead of treating every code as an error.
    const problem = captureFailed(result)
      ? structured?.error?.code || structured?.error_code || structured?.code || "error"
      : null;
    const step = {
      id: entry.id,
      name: entry.name,
      label: entry.label,
      waiting: entry.waiting,
      startedAt: entry.startedAt,
      ms: Math.max(0, Date.now() - entry.startedAt),
      ok: !problem,
      error: problem ? clipText(structured?.error?.message || structured?.message || problem, 160) : null,
    };
    feed.steps.unshift(step);
    if (feed.steps.length > ACTIVITY_LIMIT) feed.steps.length = ACTIVITY_LIMIT;
    if (feed.current && feed.current.id === entry.id) feed.current = null;
    this._syncBanner();
  }

  // The pill mirrors `current`; when nothing is in flight it falls back to the
  // neutral caption instead of disappearing, so the frame never reads as idle.
  _bannerText() {
    const feed = this._feed();
    if (feed.current) return `AsterDesk \u6b63\u5728${feed.current.label}${CAPTION_TAIL}`;
    if (this.stoppedByUser) return `AsterDesk ${CAPTION_INTERRUPTED}`;
    const latest = feed.steps[0];
    if (latest && !latest.ok && !this._controlDepth) return `AsterDesk ${CAPTION_ERROR}${CAPTION_TAIL}`;
    return BANNER_TEXT;
  }

  _syncBanner() {
    if (!this.banner || !this.banner.active) return;
    const text = this._bannerText();
    if (text && text !== this.banner.text) this.banner.setText(text);
  }

  _killChild() {
    this._sessionEpoch = (this._sessionEpoch || 0) + 1;
    this.targets.clear();
    this._nativeMenuContext = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  _failAll(err) {
    for (const [, rec] of this.pending) {
      clearTimeout(rec.timer);
      rec.reject(err);
    }
    this.pending.clear();
  }

  _write(obj) {
    const child = this.child;
    if (!child) throw new Error("runtime is not running");
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _onStdout(chunk) {
    this.buf += chunk;
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i < 0) return;
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const rec = this.pending.get(msg.id);
      if (!rec) continue;
      this.pending.delete(msg.id);
      clearTimeout(rec.timer);
      if (msg.error) {
        rec.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        rec.resolve(msg.result);
      }
    }
  }

  _rpcUnlocked(method, params, timeoutMs) {
    const child = this.child;
    if (!child) return Promise.reject(new Error("runtime is not running"));
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params: params || {} })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`runtime timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(payload, (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  _rememberFrame(app, result) {
    if (!result || typeof result !== "object") return;
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .filter((item) => item && item.type === "text" && item.text)
      .map((item) => item.text)
      .join("\n");
    const image = imageFromResult(result);
    const s = structuredOf(result);
    const cached = this.targets.get(normalize(app)) || {};
    const sameTarget = this.lastFrame && this.lastFrame.app === app
      && this.lastFrame.pid === cached.pid && this.lastFrame.window_id === cached.window_id;
    this.lastFrame = {
      ...observationFields(cached), ...observationFields(s.observation_id != null ? s : cached),
      at: Date.now(),
      app: app ? String(app) : "",
      text,
      imageDataUrl: image
        ? `data:${image.mimeType || "image/png"};base64,${image.data}`
        : sameTarget ? this.lastFrame.imageDataUrl : null,
    };
  }

  doctor() {
    return Promise.resolve(cuaDoctor(this.info.exe));
  }
}

// Keep image bytes on the bounded host images channel, never duplicated in JSON.
function publicDiagnostics(value) {
  if (Array.isArray(value)) return value.map(publicDiagnostics);
  if (!value || typeof value !== "object") return value;
  const rawImageKeys = new Set(["screenshot_png_b64", "screenshot_png_base64", "screenshot_base64", "screenshot"]);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !rawImageKeys.has(key))
    .map(([key, item]) => [key, publicDiagnostics(item)]));
}

function presentResult(result, opts = {}) {
  if (!result || typeof result !== "object") {
    return { ok: false, error: "empty runtime result" };
  }
  const observe = opts.observe === true;
  const action = opts.action || "";
  const app = opts.app || "";
  const content = Array.isArray(result.content) ? result.content : [];
  const rawText = content
    .filter((item) => item && item.type === "text")
    .map((item) => String(item.text || ""))
    .join("\n");
  const diagnostics = publicDiagnostics(structuredOf(result));
  const { content: rawContent, images: rawImages, structuredContent: rawStructured, ...metadata } = result;
  const publicMetadata = publicDiagnostics(metadata);

  if (!observe) {
    let text = rawText.trim() || (result.isError ? "tool error" : `ok action=${action} app=${app}`);
    if (opts.region) {
      diagnostics.region_crop = { code: "observe_required", backend: "none" };
      text = `${text}\n[region_* ignored: cropping applies to the post-action screenshot and requires observe=true]`;
    }
    return { ...publicMetadata, ok: !result.isError, ...(result.isError ? { isError: true, error: text } : {}), text,
      content: [{ type: "text", text }], images: [], structuredContent: diagnostics };
  }

  let text = trimTreeText(rawText);
  const source = imageFromResult(result) || content.find((item) => item && item.type === "image" && item.data) || null;
  const region = parseRegion(opts.region);
  const images = [];
  if (source && region) {
    const cropResult = require("./image-region").cropImageRegion(source, region, { env: opts.env });
    diagnostics.region_crop = cropResult.diagnostic;
    const cropped = cropResult.ok ? cropResult.image : null;
    const full = compressImageForAgent(source, {
      env: opts.env,
      keepOriginalChars: 0,
      forceJpeg: true,
      maxB64Chars: 100_000,
      qualities: [65, 50],
      maxEdges: [1024, 768],
    });
    const detail = cropped
      ? compressImageForAgent(cropped, {
          env: opts.env,
          qualities: [80, 65, 50],
          maxEdges: [0, 1280],
        })
      : null;
    if (full) images.push(full);
    if (detail) images.push(detail);
    const used = cropped && cropped.region ? cropped.region : region;
    text = detail
      ? `${text}\n[image ${full ? 1 : "none"} = full window; image ${full ? 2 : 1} = region ${used.x},${used.y} ${used.width}x${used.height}; crop backend=${cropResult.diagnostic.backend}. Detail coordinates require scaling to region size, then adding its x/y origin.]`
      : `${text}\n[region ${region.x},${region.y} ${region.width}x${region.height} unavailable: ${cropResult.diagnostic.code}; backend=${cropResult.diagnostic.backend}; full window only]`;
    if (cropped && !detail) diagnostics.region_crop = { ...diagnostics.region_crop, code: "crop_attachment_failed" };
    if (detail) {
      const size = imageSize(detail);
      diagnostics.region_crop.detail_mapping = { origin_x: used.x, origin_y: used.y,
        source_width: used.width, source_height: used.height, attached_width: size.width, attached_height: size.height };
      if (size.width > 0 && size.height > 0) {
        text += `\n[detail attached=${size.width}x${size.height}; source_x=${used.x}+detail_x*${used.width}/${size.width}; source_y=${used.y}+detail_y*${used.height}/${size.height}]`;
      }
    }
    if (full) {
      const original = imageSize(source);
      const attached = imageSize(full);
      if (original.width > 0 && original.height > 0 && attached.width > 0 && attached.height > 0) {
        diagnostics.region_crop.overview_mapping = { source_width: original.width, source_height: original.height,
          attached_width: attached.width, attached_height: attached.height };
        text += `\n[full overview attached=${attached.width}x${attached.height}; source coordinates=${original.width}x${original.height}; source_x=overview_x*${original.width}/${attached.width}; source_y=overview_y*${original.height}/${attached.height}. region_* and clicks use source coordinates, not displayed overview pixels.]`;
      }
    }
  } else {
    if (opts.region) {
      diagnostics.region_crop = { code: region ? "source_image_missing" : "invalid_region", backend: "none" };
      text += `\n[region unavailable: ${diagnostics.region_crop.code}]`;
    }
    const rawImages = content.filter((item) => item && item.type === "image" && item.data);
    if (!rawImages.length && source) rawImages.push(source);
    images.push(...rawImages.map((item) => compressImageForAgent(item, { env: opts.env })).filter(Boolean));
    if (!images.length && source) {
      const fallback = compressImageForAgent(source, {
        env: opts.env,
        keepOriginalChars: 0,
        forceJpeg: true,
        maxB64Chars: AGENT_MAX_B64_CHARS,
        qualities: [50, 40, 30],
        maxEdges: [768, 512],
      });
      if (fallback) images.push(fallback);
    }
  }
  if (!images.length && source) {
    text = `${text}\n[screenshot present but too large to attach; try region_* or include_tree=false]`.trim();
  } else if (!images.length && opts.screenshotExpected) {
    text = `${text}\n[screenshot not attached]`.trim();
  }
  if (images.length) {
    const orig = source ? imageSize(source) : { width: 0, height: 0 };
    const already = orig.width && new RegExp(`screenshot_width=${orig.width}\\b`).test(text);
    const bits = [];
    if (orig.width && orig.height && !already) {
      bits.push(`screenshot_width=${orig.width} screenshot_height=${orig.height}`);
    }
    const attached = imageSize(images[0]);
    if (attached.width && orig.width && (attached.width !== orig.width || attached.height !== orig.height)) {
      bits.push(`attached ${attached.width}x${attached.height}; click x,y use screenshot_width/screenshot_height`);
    }
    if (bits.length) text = `${text}\n[${bits.join("; ")}]`.trim();
  }
  const payload = {
    ...publicMetadata,
    structuredContent: diagnostics,
    ...(result.isError ? { isError: true } : {}),
    ok: !result.isError,
    text,
    content: text ? [{ type: "text", text }] : [],
    // The host uses the text/images envelope even for tree-only observations.
    // Omitting images made it JSON-serialize the full tree and duplicate text.
    images: [],
  };
  if (images.length) {
    payload.images = images.map((item) => ({
      mimeType: String(item.mimeType || "image/jpeg"),
      data: String(item.data),
    }));
  }
  if (result.isError) payload.error = text || "tool error";
  return payload;
}

module.exports = {
  ComputerUseRuntime,
  describeActivity,
  presentResult,
  compressImageForAgent,
  imageFromResult,
  imageSize,
  pickEditableElement,
  originFromBounds,
  localizeElements,
  mergeTreeCache,
  filterElements,
  hitTestElement,
  imageToNativePoint,
  shouldUpgradePixelToAx,
  describeHit,
  isTypeIndexError,
  isBackgroundUnavailable,
  needsPasteFallback,
  trimTreeText,
  isPasteChord,
  parseKeyChord,
  keyNeedsEditorFocus,
  parseRegion,
  LEASE_TTL_MS,
  LEASE_SWEEP_MS,
  BANNER_TEARDOWN_MS,
};
