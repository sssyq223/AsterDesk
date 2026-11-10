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
test("a blank frame on a composited engine says so, and says retrying is futile", () => {
  const health = assessCapture(
    { type: "image", data: white.toString("base64") },
    { engine: { chromium: true, engine: "cef" } },
  );
  assert.equal(health.verdict, "blank");
  assert.equal(health.reason, "window_occluded");
  assert.equal(health.engine, "cef");
  assert.equal(health.trustworthy, false);
  // Measured: an unoccluded capture of the same window works, so raising it
  // and retrying is a real fix, not a hope.
  assert.equal(health.retry_helps, true);
  assert.equal(health.next, "bring_to_front_then_retry");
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

test("a blank frame on an unknown engine still allows a foreground retry", () => {
  const health = assessCapture(
    { type: "image", data: white.toString("base64") },
    { engine: { chromium: null, engine: null } },
  );
  assert.equal(health.reason, "window_occluded");
  assert.equal(health.retry_helps, true);
  assert.equal(health.next, "bring_to_front_then_retry");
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
  assert.match(note, /reason=window_occluded/);
  assert.match(note, /NOT trustworthy/);
  assert.match(note, /foreground retry may help/);
  assert.match(note, /bring_to_front_then_retry/);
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
        structuredContent: { snapshot_id: "snap-1", elements: [button] },
      };
    }
    if (name === "bring_to_front") {
      return { structuredContent: { landed_on_target: options.landedOnTarget ?? true } };
    }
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

test("a blank observation surfaces the verdict in the structured payload", async () => {
  const { runtime } = fixture(white);
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  const capture = result.structuredContent.capture;
  assert.ok(capture, "blank capture must be labelled");
  assert.equal(capture.verdict, "blank");
  assert.equal(capture.trustworthy, false);
  assert.equal(capture.retry_helps, true);
  assert.equal(capture.reason, "window_occluded");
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

test("blank after a refused raise still advises raising again", async () => {
  const { runtime } = fixture(white, { controlDepth: 1, landedOnTarget: false });
  const result = await runtime.callTool("get_app_state", { app: "cloudmusic.exe", include_screenshot: true, include_tree: true }, {});
  const capture = result.structuredContent.capture;
  assert.equal(capture.reason, "window_occluded");
  assert.equal(capture.retry_helps, true);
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
  assert.match(textOf(result), /screenshot withheld: window_occluded/);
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