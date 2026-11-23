"use strict";
// A screenshot must never arrive without a verdict. These tests pin the three
// things that were previously left for the caller to guess: is the frame
// usable, why not, and would retrying help.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const { inspectPng, assessCapture, captureNote } = require("../capture-health");

// --- minimal PNG writer, so fixtures are real files-not-strings -------------
function crc32(buf) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n += 1) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makePng(width, height, pixelAt) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelAt(x, y);
      const at = y * (stride + 1) + 1 + x * 4;
      raw[at] = r; raw[at + 1] = g; raw[at + 2] = b; raw[at + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
const solid = (rgb) => makePng(240, 180, () => rgb);
const white = solid([255, 255, 255]);
const black = solid([0, 0, 0]);
// A flat-ish UI: two tones only, but genuinely painted.
const ui = makePng(240, 180, (x, y) => ((x % 24 < 12) !== (y % 24 < 12) ? [24, 26, 32] : [238, 240, 245]));

// --- decoder ---------------------------------------------------------------
test("a flat surface is blank regardless of colour", () => {
  assert.equal(inspectPng(white).blank, true);
  assert.equal(inspectPng(white).reason, "uniform_white");
  assert.equal(inspectPng(black).blank, true);
  assert.equal(inspectPng(black).reason, "uniform_black");
});

test("a painted window is not blank even when it is mostly one colour", () => {
  const seen = inspectPng(ui);
  assert.equal(seen.decoded, true);
  assert.equal(seen.blank, false);
  assert.ok(seen.spread > 3, `expected real variation, got ${seen.spread}`);
});

test("a frame that never painted is blank even when one corner did", () => {
  // What PrintWindow actually returns for a CEF window: white, plus one small
  // painted corner. This reached the agent as a valid screenshot that showed
  // nothing, because a single differing sample was read as "the frame has content".
  const corner = makePng(1279, 906, (x, y) => (
    x >= 30 && x < 102 && y >= 850 && y < 902 ? [30, 40, 60] : [255, 255, 255]
  ));
  const seen = inspectPng(corner);
  assert.ok(seen.spread > 3, "the corner makes it non-uniform, which is the trap");
  assert.equal(seen.blank, true);
  assert.equal(seen.reason, "uniform_color");
});

test("a real screenshot is not blank, however much of it shares one colour", () => {
  // The margin matters more than the threshold: the highest dominant share measured
  // across real captures was 0.915, so 0.98 has to leave genuine UI alone. A mostly
  // empty page with a header, a search box and a list is exactly that shape.
  const mostlyOneColour = makePng(1279, 906, (x, y) => (
    (y > 90 && y < 110) || (x > 200 && x < 900 && y % 60 < 6) ? [40, 44, 52] : [255, 255, 255]
  ));
  for (const image of [ui, mostlyOneColour]) {
    const seen = inspectPng(image);
    assert.equal(seen.blank, false);
    assert.ok(seen.dominant_share < 0.98, `content sat at ${seen.dominant_share}`);
  }
});

test("an unparseable payload is unknown, never blank", () => {
  const seen = inspectPng(Buffer.from("not a png at all"));
  assert.equal(seen.decoded, false);
  assert.equal(seen.blank, false);
});

// --- verdicts --------------------------------------------------------------
test("a blank frame on a composited engine does not prove occlusion", () => {
  const health = assessCapture(
    { type: "image", data: white.toString("base64") },
    { engine: { chromium: true, engine: "cef" } },
  );
  assert.equal(health.verdict, "blank");
  assert.equal(health.reason, "blank_capture");
  assert.equal(health.engine, "cef");
  assert.equal(health.trustworthy, false);
  // Measured: an unoccluded capture of the same window works, so raising it
  // and retrying is a real fix, not a hope.
  assert.equal(health.retry_helps, false);
  assert.equal(health.next, "use_tree_or_protocol");
});

test("a blank frame on an already-foreground window stops recommending retries", () => {
  const health = assessCapture(
    { type: "image", data: white.toString("base64") },
    { engine: { chromium: true, engine: "cef" }, foreground: true },
  );
  assert.equal(health.reason, "blank_while_foreground");
  assert.equal(health.retry_helps, false);
  assert.equal(health.next, "use_tree_or_protocol");
});

test("a blank frame on an unknown engine does not prescribe focus changes", () => {
  const health = assessCapture(
    { type: "image", data: white.toString("base64") },
    { engine: { chromium: null, engine: null } },
  );
  assert.equal(health.reason, "blank_capture");
  assert.equal(health.retry_helps, false);
  assert.equal(health.next, "use_tree_or_protocol");
});

test("a missing image is named, not silently absent", () => {
  const health = assessCapture(null, { engine: { chromium: true, engine: "cef" } });
  assert.equal(health.verdict, "missing");
  assert.equal(health.reason, "no_image_returned");
  assert.equal(health.trustworthy, false);
});

test("a healthy frame carries no warning line", () => {
  const health = assessCapture({ type: "image", data: ui.toString("base64") });
  assert.equal(health.verdict, "ok");
  assert.equal(captureNote(health), null);
});

test("the warning line names the reason and the next move", () => {
  const note = captureNote(assessCapture(
    { type: "image", data: white.toString("base64") },
    { engine: { chromium: true, engine: "cef" } },
  ));
  assert.match(note, /capture=blank/);
  assert.match(note, /reason=blank_capture/);
  assert.match(note, /NOT trustworthy/);
  assert.match(note, /cause unverified/);
  assert.match(note, /use_tree_or_protocol/);
});

// --- runtime wiring --------------------------------------------------------
const runtimePath = path.join(__dirname, "..", "runtime.js");
const source = fs.readFileSync(runtimePath, "utf8");
const button = { element_index: 1, element_token: "t:1", enabled: true, visible: true, role: "Button", label: "Play", frame: { x: 0, y: 0, w: 40, h: 40 } };

function fixture(screenshotPng, options = {}) {
  const calls = [];
  const sandbox = {
    module: { exports: {} }, Buffer, console, setTimeout, clearTimeout,
    process: { platform: "win32", env: {} }, __dirname: path.dirname(runtimePath),
    require(name) {
      if (name === "./powershell") return { resolvePowerShell: () => "powershell.exe" };
      if (name === "./overlay") return { ControlBanner: class {} };
      if (name === "./cua") return {};
      if (name === "./window-capture" && options.wgc) return {
        ...require("../window-capture"),
        captureWindow: async () => typeof options.wgc === "function" ? options.wgc() : options.wgc,
      };
      // This fixture is about how the *driver's* frame is labelled. The protocol
      // channel answers a different question, so it stays off unless a test asks
      // for it -- and when it is asked for, it must obey the hand-over gate.
      if (name === "./route-protocol") {
        return {
          enabled: () => options.protocol === true,
          exeOf: () => "C:\\fake\\cloudmusic.exe",
          capture: async () => {
            calls.push("protocol_capture");
            calls.push("protocol_capture");
            return options.protocolFrame
              ? { data: options.protocolFrame.toString("base64"), source: "cdp", width: null, height: null }
              : null;
          },
          // Answers "what is under this point" the way the page does. Null models a
          // non-Chromium target, where the question cannot be asked at all -- so the
          // call is only recorded when an answer actually came back.
          hitAt: async (target, point) => {
            if (options.domHit === undefined || options.domHit === null) return null;
            calls.push("protocol_hit");
            return { dpr: 1.5, css: { x: point.x / 1.5, y: point.y / 1.5 }, hit: { ...options.domHit } };
          },
        };
      }
      if (name === "node:child_process") return { spawn() {}, spawnSync() { return { status: 0, stdout: "{}" }; } };
      // Sibling plugin modules live one level up from tests/.
      if (name.startsWith("./")) return require(path.join(__dirname, "..", name));
      return require(name);
    },
  };
  vm.runInNewContext(source, sandbox, { filename: runtimePath });
  const runtime = new sandbox.module.exports.ComputerUseRuntime();
  runtime.targets.set("cloudmusic.exe", { app: "cloudmusic.exe", pid: 42, window_id: 100 });
  // The protocol layer asks for the executable rather than reading it off the cached
  // observation -- the target carries no such field, by design. Stub the same seam.
  runtime._executablePathFor = async () => "C:\\fake\\cloudmusic.exe";
  runtime.ensureRunning = async () => {};
  runtime.beginControl = () => {};
  runtime.endControl = () => {};
  // The blue frame being up is what authorises raising the target.
  runtime._controlDepth = options.controlDepth ?? 0;
  runtime._cua = async (name) => {
    calls.push(name);
    if (name === "get_window_state") {
      return {
        content: screenshotPng ? [{ type: "image", mimeType: "image/png", data: screenshotPng.toString("base64") }] : [],
        structuredContent: { pid: 42, window_id: 100, snapshot_id: "snap-1", elements: [button], ...options.driverState },
      };
    }
    if (name === "bring_to_front") {
      return { structuredContent: { landed_on_target: options.landedOnTarget ?? true } };
    }
    if (name === "list_windows") return { structuredContent: { windows: [{ app_name: "cloudmusic.exe", pid: 42, window_id: 100, bounds: options.liveBounds || options.driverState?.window_bounds }] } };
    // The driver is the source of a running process's executable path. The fixture
    // answers it the way the real one does, so the channel is not declined for a
    // reason the test never meant to exercise.
    if (name === "debug_window_info") {
      return { structuredContent: { exe_path: "C:\\fake\\cloudmusic.exe" } };
    }
    // A click the driver refused before sending anything. Supplied per test, because it is
    // the one shape where attribution must stay silent.
    if (name === "click" && options.clickResult) return options.clickResult;
    return {};
  };
  return { runtime, calls };
}

const textOf = (result) => (result.content || []).filter((i) => i.type === "text").map((i) => i.text).join("\n");

const wgcFrame = () => ({ ok: true, source: "wgc", image: { type: "image", mimeType: "image/png", data: ui.toString("base64") },
  window_bounds: { x: 20, y: 30, width: 480, height: 360 }, width: 240, height: 180 });

test("driver markdown default cannot silently disable actionable WGC trees", async () => {
  const f = fixture(white, { wgc: wgcFrame() });
  delete f.runtime._cua;
  f.runtime._rpcUnlocked = async (_method, { arguments: args }) => ({
    structuredContent: { pid: 42, window_id: 100, snapshot_id: "s00000001", elements_complete: true,
      ...(args.tree_format === "elements" ? { elements: [{ ...button, element_token: "s00000001:1" }] }
        : { tree_format: "markdown", tree_markdown: '- [1] Button "Play" [actions=[invoke]]' }) },
  });
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe" });
  assert.equal(result.structuredContent.snapshot_actionable, true);
  assert.equal(f.runtime._elementFields("cloudmusic.exe", 1).element_token, "s00000001:1");
});

test("installed app discovery filters names and paths before publishing the catalog", async () => {
  const f = fixture(null);
  f.runtime._mergeInstalledCatalog = apps => apps;
  f.runtime._cua = async () => ({ structuredContent: { apps: [
    { name: "网易云音乐", launch_path: "D:\\Music\\cloudmusic.exe", running: false },
    ...Array.from({ length: 322 }, (_, i) => ({ name: `Unrelated ${i}`, launch_path: `C:\\Apps\\${i}.exe`, running: false })),
  ] } });
  const result = await f.runtime._listApps({ include_installed: true, query: "网易云" });
  assert.equal(result.structuredContent.apps.length, 1);
  assert.equal(result.structuredContent.apps[0].name, "网易云音乐");
  assert.ok(JSON.stringify(result).length < 1000);
  assert.equal((await f.runtime._listApps({ include_installed: true, query: "cloudmusic.exe" })).structuredContent.apps.length, 1);
  assert.equal((await f.runtime._listApps({ include_installed: true })).structuredContent.apps.length, 323);
});

test("WGC serves the observation without raising the covered window or trying CDP", async () => {
  const f = fixture(white, { wgc: wgcFrame(), controlDepth: 1, protocol: true, protocolFrame: white });
  const result = await f.runtime.callTool("get_app_state", { app: "cloudmusic.exe" }, {});
  assert.equal(result.structuredContent.capture_source, "wgc");
  assert.equal(result.content.find(i => i.type === "image").data, ui.toString("base64"));
  assert.ok(!f.calls.includes("bring_to_front"));
  assert.ok(!f.calls.includes("protocol_capture"));
  assert.equal(f.runtime.targets.get("cloudmusic.exe").screenshot_width, 240);
});

test("explicit interactive observation activates before WGC and verifies foreground", async () => {
  const order = [];
  const f = fixture(white, { wgc: () => { order.push("wgc"); return wgcFrame(); } });
  let front = false;
  f.runtime._readTargetFocus = () => ({ ok: true, target_foreground: front });
  const cua = f.runtime._cua;
  f.runtime._cua = async (name, args) => {
    if (name === "bring_to_front") { order.push("activate"); front = true; }
    return cua(name, args);
  };
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe", activate: true });
  assert.equal(order.join(","), "activate,wgc");
  assert.equal(result.structuredContent.activation.status, "foreground");
});

test("activation refusal stops before capture and is not reported as success", async () => {
  const f = fixture(white, { wgc: wgcFrame() });
  f.runtime._readTargetFocus = () => ({ ok: true, target_foreground: false, foreground_hwnd: 900 });
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe", activate: true });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "foreground_unavailable");
  assert.equal(f.calls.filter(n => n === "bring_to_front").length, 1);
  assert.ok(!f.calls.includes("get_window_state"));
});

test("activation preserves a verified target-owned popup without raising the owner", async () => {
  const f = fixture(white, { wgc: wgcFrame() });
  f.runtime._readTargetFocus = () => ({ ok: true, target_foreground: true, exact_target_foreground: false });
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe", activate: true });
  assert.equal(result.structuredContent.activation.status, "foreground");
  assert.ok(!f.calls.includes("bring_to_front"));
});

test("activation cannot be combined with a read-only wait", async () => {
  const f = fixture(white);
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe", activate: true, wait_for: { kind: "text_present", text: "Play" } });
  assert.equal(result.structuredContent.code, "validation_error");
  assert.deepEqual(f.calls, []);
});

test("WGC cannot authorize a pixel click without a matching driver coordinate frame", async () => {
  const f = fixture(white, { wgc: wgcFrame() });
  await f.runtime.callTool("get_app_state", { app: "cloudmusic.exe" }, {});
  const result = await f.runtime.callTool("click", { app: "cloudmusic.exe", x: 100, y: 80 }, {});
  assert.equal(result.structuredContent.code, "capture_coordinate_mapping_unavailable");
  assert.equal(result.structuredContent.delivery, "not_sent");
  assert.ok(!f.calls.includes("click"));
});

test("a WGC result from a replaced session cannot populate the observation cache", async () => {
  let runtime;
  const f = fixture(white, { wgc: () => { runtime._sessionEpoch = 1; return wgcFrame(); } });
  runtime = f.runtime;
  await assert.rejects(runtime._getAppState({ app: "cloudmusic.exe" }), { code: "session_changed" });
  assert.equal(runtime.targets.get("cloudmusic.exe").image_version, undefined);
});

test("WGC observation maps a subsequent pixel click into the driver's smaller frame", async () => {
  const small = makePng(120, 90, () => [255, 255, 255]);
  const shot = wgcFrame();
  const f = fixture(small, { wgc: shot, driverState: { window_bounds: shot.window_bounds, screenshot_error: "blank" } });
  const result = await f.runtime.callTool("get_app_state", { app: "cloudmusic.exe" }, {});
  assert.equal(result.structuredContent.pixel_coordinates_available, true);
  assert.equal(result.structuredContent.screenshot_error, undefined);
  assert.equal(result.structuredContent.driver_capture_error, "blank");
  let delivered;
  f.runtime._cuaAction = async (name, payload) => { delivered = { name, payload }; return { content: [], structuredContent: { delivery: "sent" } }; };
  const clicked = await f.runtime.callTool("click", { app: "cloudmusic.exe", x: 100, y: 80 }, {});
  assert.equal(clicked.isError, undefined, textOf(clicked));
  assert.equal(delivered.name, "click");
  assert.equal(delivered.payload.x, 50);
  assert.equal(delivered.payload.y, 40);
});

test("WGC pixel input refuses a window moved since capture without sending input", async () => {
  const shot = wgcFrame();
  const f = fixture(white, { wgc: shot, driverState: { window_bounds: shot.window_bounds },
    liveBounds: { ...shot.window_bounds, x: shot.window_bounds.x + 1 } });
  await f.runtime.callTool("get_app_state", { app: "cloudmusic.exe" }, {});
  let delivered = false;
  f.runtime._cuaAction = async () => { delivered = true; };
  const result = await f.runtime.callTool("click", { app: "cloudmusic.exe", x: 100, y: 80 }, {});
  assert.equal(result.structuredContent.code, "capture_coordinate_mapping_unavailable");
  assert.equal(result.structuredContent.delivery, "not_sent");
  assert.equal(delivered, false);
  assert.equal(f.runtime.targets.get("cloudmusic.exe")._driverImage, null);
});

test("tree-only refresh retains WGC image identity but revokes its driver mapping", async () => {
  const shot = wgcFrame();
  const f = fixture(white, { wgc: shot, driverState: { window_bounds: shot.window_bounds } });
  await f.runtime._getAppState({ app: "cloudmusic.exe" });
  assert.ok(f.runtime.targets.get("cloudmusic.exe")._driverImage);
  await f.runtime._getAppState({ app: "cloudmusic.exe", include_screenshot: false });
  const cached = f.runtime.targets.get("cloudmusic.exe");
  assert.equal(cached.capture_source, "wgc");
  assert.equal(cached._driverImage, null);
});

test("WGC preserves an image and reports unavailable tree on driver timeout", async () => {
  const f = fixture(white, { wgc: wgcFrame() });
  f.runtime._cua = async () => { throw Object.assign(new Error("UIA timed out"), { code: "timeout" }); };
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe" });
  assert.equal(result.structuredContent.capture_source, "wgc");
  assert.equal(result.structuredContent.tree_unavailable, true);
  assert.equal(result.structuredContent.tree_actionable, false);
  assert.equal(result.structuredContent.pixel_coordinates_available, false);
  assert.equal(result.content.find(i => i.type === "image").data, ui.toString("base64"));
});

const treeTimeout = { elements: [], degraded: true, truncated: true, truncation_reason: "timeout",
  degraded_reason: "UIA timeout after 0 nodes", elements_complete: false };

test("busy click observation preserves its fresh WGC mapping across a zero-node UIA timeout", async () => {
  const shot = wgcFrame();
  shot.visible_bounds = { x: 24, y: 30, width: 472, height: 356 };
  const driverState = { window_bounds: shot.visible_bounds };
  const f = fixture(makePng(120, 90, () => [255, 255, 255]), { wgc: shot, driverState,
    clickResult: { isError: true, content: [{ type: "text", text: "UIA pixel click busy; effect unknown" }],
      structuredContent: { code: "background_unavailable", delivery: "unknown" } } });
  await f.runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_tree: false }, {});
  Object.assign(driverState, treeTimeout);
  const busy = await f.runtime.callTool("click", { app: "cloudmusic.exe", x: 100, y: 80 }, { observe: true });
  assert.equal(busy.structuredContent.action_result.delivery, "unknown");
  assert.equal(f.calls.filter(name => name === "click").length, 1, "observation never replays input");
  assert.equal(f.calls.filter(name => name === "get_window_state").length, 2, textOf(busy));
  const observation = busy.structuredContent.observation;
  assert.equal(observation.pixel_coordinates_available, true);
  assert.equal(observation.tree_unavailable, true);
  assert.equal(observation.snapshot_actionable, false);
  assert.equal(observation.tree_actionable, false);
  assert.equal(observation.snapshot_id, undefined);
  assert.equal(observation.tree_error.truncation_reason, "timeout");
  assert.throws(() => f.runtime._elementFields("cloudmusic.exe", 1), { code: "stale_tree" });
  let sent;
  f.runtime._cuaAction = async (name, payload, _observe, opts) => {
    sent = { name, payload, opts }; return { content: [], structuredContent: { delivery: "sent" } };
  };
  const foreground = await f.runtime.callTool("click", { app: "cloudmusic.exe", x: 100, y: 80, delivery_mode: "foreground" }, {});
  assert.notEqual(foreground.isError, true, textOf(foreground));
  assert.equal(sent.name, "click");
  assert.equal(sent.opts.foreground, true);
  assert.ok(Math.abs(sent.payload.x - 196 * 120 / 472) < 0.001);
  assert.ok(Math.abs(sent.payload.y - 160 * 90 / 356) < 0.001);
  assert.equal(sent.payload.element_token, undefined);
});

test("missing timeout frame gets one screenshot-only read without activation or input", async () => {
  const shot = wgcFrame();
  const f = fixture(white, { wgc: shot, driverState: { window_bounds: shot.window_bounds } });
  const base = f.runtime._cua, reads = [];
  f.runtime._cua = async (name, args) => {
    if (name !== "get_window_state") return base(name, args);
    reads.push(args);
    if (reads.length === 1) return { content: [], structuredContent: { pid: 42, window_id: 100, ...treeTimeout } };
    return base(name, args);
  };
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe" });
  assert.equal(reads.length, 2);
  assert.equal(reads[1].include_accessibility_tree, false);
  assert.equal(result.structuredContent.pixel_coordinates_available, true);
  assert.equal(result.structuredContent.snapshot_actionable, false);
  assert.deepEqual(f.calls, ["get_window_state"]);
});

for (const invalid of ["wrong_pid", "wrong_hwnd", "nested_target", "cached", "stale_image", "moved_bounds", "bad_png"]) {
  test(`UIA timeout cannot authorize pixels from ${invalid}, including its single fallback`, async () => {
    const shot = wgcFrame();
    const state = { pid: 42, window_id: 100, window_bounds: shot.window_bounds, ...treeTimeout };
    if (invalid === "wrong_pid") state.pid = 43;
    if (invalid === "wrong_hwnd") state.window_id = 101;
    if (invalid === "nested_target") state.capture_target = { pid: 43 };
    if (invalid === "cached") state.cached = true;
    if (invalid === "stale_image") state.image_stale = true;
    if (invalid === "moved_bounds") state.window_bounds = { ...shot.window_bounds, x: 21 };
    const f = fixture(invalid === "bad_png" ? Buffer.from("invalid png") : white, { wgc: shot, driverState: state });
    const result = await f.runtime._getAppState({ app: "cloudmusic.exe" });
    assert.equal(f.calls.filter(name => name === "get_window_state").length, 2);
    assert.equal(result.structuredContent.pixel_coordinates_available, false);
    assert.equal(result.structuredContent.snapshot_actionable, false);
    const click = await f.runtime.callTool("click", { app: "cloudmusic.exe", x: 100, y: 80 }, {});
    assert.equal(click.structuredContent.delivery, "not_sent");
    assert.ok(!f.calls.includes("click"));
  });
}

test("session replacement during screenshot-only recovery aborts without publishing a mapping", async () => {
  const shot = wgcFrame();
  const f = fixture(white, { wgc: shot, driverState: { window_bounds: shot.window_bounds } });
  const base = f.runtime._cua;
  let reads = 0;
  f.runtime._cua = async (name, args) => {
    if (++reads === 1) throw Object.assign(new Error("UIA timeout"), { code: "timeout" });
    f.runtime._sessionEpoch = 1;
    return base(name, args);
  };
  await assert.rejects(f.runtime._getAppState({ app: "cloudmusic.exe" }), { code: "session_changed" });
  assert.equal(reads, 2);
  assert.equal(f.runtime.targets.get("cloudmusic.exe")._driverImage, undefined);
});

test("a minimized native target is refused without activation or another capture backend", async () => {
  const f = fixture(white, { wgc: { ok: false, error: "window_minimized" }, controlDepth: 1 });
  const result = await f.runtime._getAppState({ app: "cloudmusic.exe" });
  assert.equal(result.structuredContent.code, "window_minimized");
  assert.deepEqual(f.calls, []);
});

test("a blank observation surfaces the verdict in the structured payload", async () => {
  const { runtime } = fixture(white);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  const capture = result.structuredContent.capture;
  assert.ok(capture, "blank capture must be labelled");
  assert.equal(capture.verdict, "blank");
  assert.equal(capture.trustworthy, false);
  assert.equal(capture.retry_helps, false);
  assert.equal(capture.reason, "blank_capture");
  assert.equal(capture.png_reason, "uniform_white");
});
test("a blank observation also warns in the text channel", async () => {
  const { runtime } = fixture(white);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  assert.match(textOf(result), /capture=blank/);
});

test("a healthy observation gains no capture field and no warning", async () => {
  const { runtime } = fixture(ui);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  assert.equal(result.structuredContent.capture, undefined);
  assert.doesNotMatch(textOf(result), /capture=blank/);
});
test("no screenshot at all is named, not left absent", async () => {
  const { runtime } = fixture(null);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  const capture = result.structuredContent.capture;
  assert.ok(capture, "a requested-but-missing image must be labelled");
  assert.equal(capture.verdict, "missing");
  assert.equal(capture.reason, "no_image_returned");
  assert.equal(capture.trustworthy, false);
  // The engine is resolved from the caller's app name alone -- no probe.
  assert.equal(capture.engine, "cef");
});

// --- hand-over contract ----------------------------------------------------
// The blue frame means the user gave the desktop away, so pixels may raise the
// window. Without it, nothing is raised.
test("a screenshot while the session is handed over raises the window first", async () => {
  const { runtime, calls } = fixture(white, { controlDepth: 1 });
  await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  // The raise comes first, and the blank it produces buys exactly one re-capture:
  // a window that has just been raised has not repainted, so the first frame is
  // empty for a reason that has nothing to do with the app.
  assert.deepEqual(calls, ["bring_to_front", "get_window_state", "get_window_state"]);
});

test("a healthy first frame is not captured twice", async () => {
  const { runtime, calls } = fixture(ui, { controlDepth: 1 });
  await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  assert.deepEqual(calls, ["bring_to_front", "get_window_state"]);
});

test("no hand-over means no focus theft", async () => {
  const { runtime, calls } = fixture(white, { controlDepth: 0 });
  await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  assert.deepEqual(calls, ["get_window_state"]);
});

test("trees do not need the window raised", async () => {
  const { runtime, calls } = fixture(white, { controlDepth: 1 });
  await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: false, include_tree: true }, {});
  assert.deepEqual(calls, ["get_window_state"]);
});

test("blank after a successful raise is named as a foreground blank", async () => {
  const { runtime } = fixture(white, { controlDepth: 1, landedOnTarget: true });
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  const capture = result.structuredContent.capture;
  assert.equal(capture.reason, "blank_while_foreground");
  assert.equal(capture.retry_helps, false);
  assert.equal(capture.next, "use_tree_or_protocol");
});

test("blank after a refused raise does not prescribe another raise", async () => {
  const { runtime } = fixture(white, { controlDepth: 1, landedOnTarget: false });
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  const capture = result.structuredContent.capture;
  assert.equal(capture.reason, "blank_capture");
  assert.equal(capture.retry_helps, false);
});

// --- protocol channel authorisation ---------------------------------------
// Reading another process's page is a larger privilege than copying its window
// bitmap. Both are gated on the same signal: the blue frame being up means the
// user handed the desktop over. A blank driver frame is not by itself permission.
test("a blank frame does not open the protocol channel without the hand-over", async () => {
  const { runtime, calls } = fixture(white, { controlDepth: 0, protocol: true, protocolFrame: ui });
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  assert.ok(!calls.includes("protocol_capture"), "the page was read without permission");
  assert.equal(result.structuredContent.capture.verdict, "blank");
});

test("a blank frame is replaced by the page once the desktop is handed over", async () => {
  const { runtime, calls } = fixture(white, { controlDepth: 1, protocol: true, protocolFrame: ui });
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  assert.ok(calls.includes("protocol_capture"), "the channel was available and not used");
  assert.equal(result.structuredContent.capture, undefined, "a real frame carries no complaint");
  assert.match(textOf(result), /via=protocol/);
  assert.match(textOf(result), /cua=\d+\.\d+\.\d+/, "the build id must travel with the frame");
  // The channel answering is not the same as the agent being able to see. These
  // assertions were missing, and their absence is why a bare string could be pushed
  // into content: the observation said via=protocol while every frame was dropped
  // by the presentation layer on the way out.
  const images = (result.content || []).filter((i) => i.type === "image");
  assert.equal(images.length, 1, "the protocol frame must reach the agent as an image block");
  assert.equal(images[0].mimeType, "image/png");
  assert.ok(String(images[0].data || "").length > 0);
  // And the click space follows the frame that ships, not the driver's own
  // dimensions: 240x180 here, because that is what the agent is looking at.
  // Kept on the remembered target because that is where click conversion reads
  // it from -- presentResult later lifts the same numbers into the meta text.
  const remembered = runtime.targets.get("cloudmusic.exe");
  assert.equal(remembered.screenshot_width, 240);
  assert.equal(remembered.screenshot_height, 180);
  assert.equal(remembered.capture_source, "cdp");
});

// ---- an untrustworthy frame is not attached -------------------------------
// A blank PNG looks like a valid screenshot. Attaching one is how an agent ends
// up reasoning about white pixels and concluding the app is broken, which is what
// happened in a live session: every post-click observation was white, so the agent
// abandoned the plugin and went looking for the screen through PowerShell.
test("a blank frame is withheld instead of being handed back as an image", async () => {
  const { runtime } = fixture(white);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});

  const images = (result.content || []).filter((i) => i.type === "image");
  assert.equal(images.length, 0, "an untrustworthy frame must not be attached");
  // Withholding the pixels must not withhold the reason or the next step.
  assert.match(textOf(result), /screenshot withheld: blank_capture/);
  assert.equal(result.structuredContent.capture.verdict, "blank");
  assert.equal(result.structuredContent.capture.trustworthy, false);
  // And the tree is still delivered -- the agent has something to act on.
  assert.ok(result.structuredContent.elements, "the tree survives a withheld frame");
});

test("a trustworthy frame is still attached", async () => {
  const { runtime } = fixture(ui);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});

  const images = (result.content || []).filter((i) => i.type === "image");
  assert.equal(images.length, 1, "a real frame must reach the agent");
  assert.doesNotMatch(textOf(result), /screenshot withheld/);
  assert.equal(result.structuredContent.capture, undefined);
});

// ---- what the press landed on, when the tree cannot say ------------------
// A rendered window reports an empty accessibility tree, so a pixel click that hit
// its target exactly describes itself as "hit=none (pixel)". A live session read
// that as a miss and kept nudging the coordinates; the press had been fine and the
// control wanted a different gesture. The page knows the answer, so ask it.
test("a pixel click the tree cannot describe asks the page what it hit", async () => {
  const { runtime } = fixture(ui, {
    protocol: true,
    domHit: { tag: "DIV", cls: "td td-title", text: "如约而至 VIP 许嵩", width: 353, height: 64 },
  });
  runtime.targets.set("cloudmusic.exe", {
    app: "cloudmusic.exe", pid: 42, window_id: 100,
    elements: [], tree_actionable: false,
    screenshot_width: 1279, screenshot_height: 906, native_width: 1592, native_height: 1128,
    capture_source: "cdp",
  });
  // The path is not on the observation; a capture records it beside one. Seed the same
  // store the runtime fills, so this test exercises the real lookup.
  runtime._rememberExecutable({ app: "cloudmusic.exe", pid: 42, window_id: 100 }, "C:\\fake\\cloudmusic.exe");
  const result = await runtime.callTool("click", { app: "cloudmusic.exe", x: 409, y: 376 }, {});

  const text = textOf(result);
  assert.match(text, /hit=DIV.*via=protocol/, "the page's answer must replace the pixel shrug");
  assert.match(text, /如约而至/);
  assert.doesNotMatch(text, /hit=none/);
  // Attribution only. The plugin must not suggest a gesture: one press or two is
  // application behaviour, and deciding it here would be deciding for the caller.
  assert.doesNotMatch(text, /double|count=2|try again/i);
});

test("when the tree already named the target, the page is not asked", async () => {
  const { runtime, calls } = fixture(ui, {
    protocol: true,
    domHit: { tag: "DIV", text: "should not be used", width: 10, height: 10 },
  });
  const el = { element_index: 7, role: "Button", label: "Play", frame: { x: 400, y: 370, w: 40, h: 30 } };
  runtime.targets.set("cloudmusic.exe", {
    app: "cloudmusic.exe", pid: 42, window_id: 100,
    elements: [el], tree_actionable: true,
    screenshot_width: 1279, screenshot_height: 906, native_width: 1592, native_height: 1128,
    capture_source: "cdp",
  });
  // Seed the path a real capture would have recorded, so the "don't ask" rule is
  // actually under test. Without it the branch is skipped for lack of a path, and
  // always-asking would pass this test unnoticed.
  runtime._rememberExecutable({ app: "cloudmusic.exe", pid: 42, window_id: 100 }, "C:\\fake\\cloudmusic.exe");
  const result = await runtime.callTool("click", { app: "cloudmusic.exe", x: 410, y: 380 }, {});

  assert.match(textOf(result), /hit=\[\d+\]/, "an indexed AX element is strictly more useful");
  assert.ok(!calls.includes("protocol_hit"), "the page was consulted without need");
});

test("a native target never reaches for the page", async () => {
  const { runtime, calls } = fixture(ui, { protocol: true, domHit: null });
  runtime.targets.set("cloudmusic.exe", {
    app: "cloudmusic.exe", pid: 42, window_id: 100,
    elements: [], tree_actionable: false,
    screenshot_width: 1279, screenshot_height: 906, native_width: 1592, native_height: 1128,
    capture_source: "driver",
  });
  const result = await runtime.callTool("click", { app: "cloudmusic.exe", x: 409, y: 376 }, {});

  // hitAt returns null without a Chromium host, so the existing description stands.
  assert.match(textOf(result), /hit=none \(pixel\)/);
  assert.ok(!calls.includes("protocol_hit"));
});

test("a press that was never sent is not described", async () => {
  // "What did I just press" has no answer when nothing was pressed, and the question
  // costs a driver round-trip whose failure would land on a click that already failed.
  const { runtime, calls } = fixture(ui, {
    protocol: true,
    domHit: { tag: "DIV", text: "should not be used", width: 10, height: 10 },
    clickResult: {
      isError: true,
      content: [{ type: "text", text: "foreground_unavailable: Windows did not activate exact target HWND 0x64; no mouse input was sent." }],
      structuredContent: { code: "tool_invocation_failed", delivery: "not_sent", sent: 0 },
    },
  });
  runtime.targets.set("cloudmusic.exe", {
    app: "cloudmusic.exe", pid: 42, window_id: 100,
    elements: [], tree_actionable: false,
    screenshot_width: 1279, screenshot_height: 906, native_width: 1592, native_height: 1128,
    capture_source: "cdp",
  });
  runtime._rememberExecutable({ app: "cloudmusic.exe", pid: 42, window_id: 100 }, "C:\\fake\\cloudmusic.exe");
  const result = await runtime.callTool("click", { app: "cloudmusic.exe", x: 409, y: 376 }, {});

  assert.equal(result.structuredContent.action_result.delivery, "not_sent");
  assert.ok(!calls.includes("protocol_hit"), "the page was asked about a press that never happened");
  assert.doesNotMatch(textOf(result), /via=protocol/);
});
