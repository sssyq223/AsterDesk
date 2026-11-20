"use strict";

const path = require("node:path");
const { inspectPng } = require("./capture-health");

const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;
const SCRIPT = path.join(__dirname, "scripts", "windows-wgc.ps1");
const failure = (error, detail) => ({ ok: false, source: "wgc", error, ...(detail ? { diagnostic: String(detail).slice(-4096) } : {}) });

function inspectImage(data) {
  try { return inspectPng(Buffer.from(data, "base64")); } catch { return { decoded: false }; }
}

function decodeCapture(text, target) {
  let result;
  try { result = JSON.parse(text); } catch { return failure("invalid_helper_output"); }
  if (!result || result.ok !== true) {
    return failure(typeof result?.error === "string" && /^[a-z_]{1,80}$/.test(result.error)
      ? result.error : "wgc_unavailable", result?.detail);
  }
  if (result.source !== "wgc" || result.pid !== Number(target.pid) || result.window_id !== Number(target.window_id)) {
    return failure("target_mismatch");
  }
  const b = result.bounds;
  if (!b || ![b.Left, b.Top, b.Right, b.Bottom].every(Number.isSafeInteger) ||
      b.Right <= b.Left || b.Bottom <= b.Top || (b.Right - b.Left) * (b.Bottom - b.Top) > 40_000_000) {
    return failure("invalid_capture_bounds");
  }
  if (typeof result.png !== "string" || result.png.length > MAX_OUTPUT_BYTES ||
      !Number.isInteger(result.width) || !Number.isInteger(result.height) ||
      result.width < 1 || result.height < 1 || result.width > 1280 || result.height > 1280) {
    return failure("invalid_capture_image");
  }
  const png = inspectImage(result.png);
  if (!png.decoded || png.width !== result.width || png.height !== result.height) return failure("invalid_capture_image");
  const v = result.visible_bounds;
  const visible = v && [v.Left, v.Top, v.Right, v.Bottom].every(Number.isSafeInteger)
    && v.Right > v.Left && v.Bottom > v.Top && v.Left >= b.Left && v.Top >= b.Top && v.Right <= b.Right && v.Bottom <= b.Bottom
    ? { x: v.Left, y: v.Top, width: v.Right - v.Left, height: v.Bottom - v.Top } : null;
  return { ok: true, source: "wgc", image: { type: "image", mimeType: "image/png", data: result.png },
    visible_bounds: visible,
    window_bounds: { x: b.Left, y: b.Top, width: b.Right - b.Left, height: b.Bottom - b.Top },
    width: png.width, height: png.height };
}

// A bounded, disposable helper process. No screen-copy fallback, activation, or
// retries: all images are tied to the already policy-checked HWND/PID pair.
function captureWindow(target, { spawn, powershell, env, timeoutMs = 5000, checkCurrent = () => {} }) {
  if (![target.pid, target.window_id].every(value => Number.isSafeInteger(Number(value)) && Number(value) > 0)) {
    return Promise.resolve(failure("invalid_capture_target"));
  }
  return new Promise((resolve, reject) => {
    let child, timer, guard, settled = false, output = "", bytes = 0, stderr = "";
    const finish = (result, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearInterval(guard);
      if (child && child.exitCode == null && typeof child.kill === "function") {
        try { child.kill(); } catch { /* The helper may have exited between callbacks. */ }
      }
      if (error) reject(error); else resolve(result?.ok === false && stderr ? { ...result, diagnostic: [result.diagnostic, stderr].filter(Boolean).join("\n").slice(-4096) } : result);
    };
    try {
      checkCurrent();
      child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT,
        "-WindowId", String(Number(target.window_id)), "-ProcessId", String(Number(target.pid)),
        "-TimeoutMs", String(Math.max(1, Math.min(1500, Math.floor(timeoutMs))))],
      { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      if (!child?.stdout || typeof child.once !== "function") return finish(failure("wgc_helper_unavailable"));
      child.stdout.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", data => { if (!settled) stderr = (stderr + data).slice(-4096); });
      child.stdout.on("data", (data) => {
        if (settled) return;
        bytes += Buffer.byteLength(data);
        if (bytes > MAX_OUTPUT_BYTES) finish(failure("capture_output_limit"));
        else output += data;
      });
      child.once("error", () => finish(failure("wgc_helper_unavailable")));
      child.once("close", (code) => {
        try { checkCurrent(); } catch (error) { finish(null, error); return; }
        const decoded = decodeCapture(output.trim(), target);
        finish(code === 0 || (!decoded.ok && decoded.error !== "invalid_helper_output") ? decoded : failure("wgc_helper_failed", `exit_code=${code}`));
      });
      timer = setTimeout(() => finish(failure("wgc_helper_timeout")), Math.max(1, timeoutMs));
      guard = setInterval(() => {
        try { checkCurrent(); } catch (error) { finish(null, error); }
      }, 50);
    } catch (error) {
      try { checkCurrent(); } catch (currentError) { finish(null, currentError); return; }
      finish(failure("wgc_helper_unavailable"));
    }
  });
}

function driverMapping(shot, state, image) {
  const b = state.window_bounds;
  const native = shot.window_bounds;
  const matches = bounds => bounds && b && Number(b.x) === bounds.x && Number(b.y) === bounds.y
    && Number(b.width ?? b.w) === bounds.width && Number(b.height ?? b.h) === bounds.height;
  if (!native || !(matches(native) || matches(shot.visible_bounds)) || !image?.data) return null;
  const png = inspectImage(image.data);
  if (!png.decoded) return null;
  return { width: png.width, height: png.height, capture_bounds: { ...native }, bounds: { x: Number(b.x), y: Number(b.y), width: Number(b.width ?? b.w), height: Number(b.height ?? b.h) } };
}

function driverPoint(cached, x, y) {
  if (cached.capture_source !== "wgc") return { x: Number(x), y: Number(y) };
  const mapping = cached._driverImage;
  if (!mapping || x == null || y == null || x === "" || y === "" ||
      !(cached.screenshot_width > 0 && cached.screenshot_height > 0) || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y)) ||
      Number(x) < 0 || Number(y) < 0 || Number(x) >= cached.screenshot_width || Number(y) >= cached.screenshot_height) return null;
  const source = mapping.capture_bounds, target = mapping.bounds;
  if (!source || !target) return null;
  const px = Number(x) * source.width / cached.screenshot_width + source.x - target.x;
  const py = Number(y) * source.height / cached.screenshot_height + source.y - target.y;
  if (px < 0 || py < 0 || px >= target.width || py >= target.height) return null;
  return { x: px * mapping.width / target.width, y: py * mapping.height / target.height };
}

module.exports = { captureWindow, decodeCapture, driverMapping, driverPoint };
