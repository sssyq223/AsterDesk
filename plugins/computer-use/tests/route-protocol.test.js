// Routing: which of the three routes serves an action.
//
// The order is a claim ("protocol is more reliable than pixels") and a claim can be
// wrong, so these tests pin the *declines* as hard as the acceptances. A decline is
// cheap; a wrong reroute silently changes what the caller asked for.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const route = require("../route-protocol");

function fakeInstall(files, exeName = "app.exe") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-route-"));
  const exe = path.join(dir, exeName);
  fs.writeFileSync(exe, "");
  for (const file of files) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
  return exe;
}

const cef = () => fakeInstall(["libcef.dll"], "cloudmusic.exe");
const native = () => fakeInstall(["user32.dll"], "notepad.exe");

test.beforeEach(() => route._resetPortCache());

test("the channel can be switched off entirely", async () => {
  const decision = await route.plan("click", { element_name: "播放" }, { executable_path: cef() }, { env: { OCU_CDP: "0" } });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "channel_disabled");
});

test("actions the channel cannot express are declined, not attempted", async () => {
  for (const action of ["scroll", "drag", "get_app_state", "list_windows", "launch_app"]) {
    const decision = await route.plan(action, {}, { executable_path: cef() }, { env: {} });
    assert.equal(decision.route, "fallback");
    assert.match(decision.reason, /not_protocol_action/);
  }
});

test("an explicit coordinate is never reinterpreted as an element", async () => {
  const decision = await route.plan("click", { x: 100, y: 200 }, { executable_path: cef() }, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "explicit_coordinates");
});

test("a right click keeps its pixel behaviour", async () => {
  const decision = await route.plan("click", { element_name: "播放", mouse_button: "right" }, { executable_path: cef() }, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "right_click");
});

test("a non-Chromium app is declined immediately, with no probing", async () => {
  const decision = await route.plan("click", { element_name: "OK" }, { executable_path: native() }, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.match(decision.reason, /not_chromium/);
  assert.equal(decision.port, undefined, "no port was even computed");
});

test("an unknown executable path is declined rather than guessed", async () => {
  const decision = await route.plan("click", { element_name: "OK" }, {}, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "unknown_executable");
});

test("a Chromium app with a closed port declines and explains how to open it", async () => {
  const decision = await route.plan("click", { element_name: "播放" }, { executable_path: cef() },
    { env: { OCU_CDP_PORT: "1" } }); // nothing listens on port 1
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "port_closed");
  assert.equal(decision.engine, "cef");
  assert.match(decision.hint, /<port>/);
  assert.equal(decision.restart, "restart", "a music player may be restarted without asking");
});

test("exeOf reads whichever field the runtime filled in", () => {
  assert.equal(route.exeOf({ executable_path: "C:\\a\\app.exe" }), "C:\\a\\app.exe");
  assert.equal(route.exeOf({ process_path: "C:\\b\\app.exe" }), "C:\\b\\app.exe");
  assert.equal(route.exeOf({ path: "C:\\c\\app.exe" }), "C:\\c\\app.exe");
  assert.equal(route.exeOf({ executable_path: "cloudmusic" }), "", "a bare process name is not a path");
  assert.equal(route.exeOf(null), "");
});

test("the port probe is cached so a closed port is not re-probed per action", async () => {
  const exe = cef();
  const first = await route.portFor(exe, { env: {}, now: 1000 });
  const second = await route.portFor(exe, { env: {}, now: 1000 + route.PROBE_CACHE_MS - 1 });
  assert.equal(first.port, route.DEFAULT_PORT);
  assert.deepEqual(second, first);

  const after = await route.portFor(exe, { env: {}, now: 1000 + route.PROBE_CACHE_MS + 1 });
  assert.equal(after.port, route.DEFAULT_PORT);
});

test("an explicit port override wins over the default", async () => {
  const result = await route.portFor(cef(), { env: { OCU_CDP_PORT: "9333" } });
  assert.deepEqual(result, { port: 9333, source: "env" });
});

test("perform never throws, even when the session cannot be opened", async () => {
  const result = await route.perform("click", { element_name: "x" }, {
    page: { webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/x" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.route, "protocol");
  assert.ok(result.code, "a failure always carries a reason the caller can log");
});

test("perform refuses an action it does not implement instead of pretending", async () => {
  const result = await route.perform("drag", {}, { page: { webSocketDebuggerUrl: "ws://127.0.0.1:1/x" } });
  assert.equal(result.ok, false);
  assert.equal(result.code, "unsupported_action");
});

test("the enabled flag treats only an explicit 0 as off", () => {
  assert.equal(route.enabled({ OCU_CDP: "0" }), false);
  assert.equal(route.enabled({ OCU_CDP: "false" }), true, "only 0 disables it");
  assert.equal(route.enabled({}), true);
});

// The happy path used to be verified only against a real running application, which
// meant a regression in it could pass the whole suite. These use an injected channel
// so the decision and the delivery are both covered.
function liveChannel(pages = [{ title: "app", url: "app://x", webSocketDebuggerUrl: "ws://127.0.0.1:9/x" }]) {
  return {
    probe: async () => ({ ok: true, version: { Browser: "CEF" } }),
    pages: async () => ({ ok: true, pages }),
    choosePage: (list) => list[0],
  };
}

test("plan offers the protocol when the port answers and a page exists", async () => {
  const decision = await route.plan(
    "click",
    { element_name: "\u64ad\u653e" },
    { executable_path: cef(), window_title: "app" },
    { channel: liveChannel() }
  );
  assert.equal(decision.route, "protocol");
  assert.equal(decision.engine, "cef");
  assert.ok(decision.page.webSocketDebuggerUrl);
});

test("plan refuses to serve an unnamed element index over the protocol", async () => {
  // An index is a position in the runtime's own observation. Without a name there is
  // nothing for the page to resolve, so this must fall back rather than guess.
  const decision = await route.plan(
    "click",
    { element_index: 3 },
    { executable_path: cef() },
    { channel: liveChannel() }
  );
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "element_has_no_name");
});

test("plan reports an open port with no page as a distinct reason", async () => {
  const decision = await route.plan(
    "click",
    { element_name: "x" },
    { executable_path: cef() },
    { channel: liveChannel([]) }
  );
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "no_page_target");
});

test("perform reports delivery only when the page resolved a control", async () => {
  const controls = {
    clickTarget: async () => ({ ok: true, code: "clicked", node: { label: "\u64ad\u653e", x: 1, y: 2 } }),
    typeIntoTarget: async () => ({ ok: true, code: "typed", value: "x" }),
  };
  const channel = {
    ...liveChannel(),
    CdpSession: { open: async () => ({ close() {} }) },
  };
  const decision = { page: { webSocketDebuggerUrl: "ws://127.0.0.1:9/x" }, engine: "cef" };
  const clicked = await route.perform("click", { element_name: "\u64ad\u653e" }, decision, { channel, controls });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.route, "protocol");
  const typed = await route.perform("type_text", { text: "x" }, decision, { channel, controls });
  assert.equal(typed.ok, true);
  assert.equal(typed.value, "x");
});

test("perform answers a missing control with a failure, never a false success", async () => {
  const controls = {
    clickTarget: async () => ({ ok: false, code: "target_not_found", candidates: ["\u64ad\u653e"] }),
  };
  const channel = { ...liveChannel(), CdpSession: { open: async () => ({ close() {} }) } };
  const decision = { page: { webSocketDebuggerUrl: "ws://127.0.0.1:9/x" } };
  const result = await route.perform("click", { element_name: "nope" }, decision, { channel, controls });
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_not_found");
  assert.deepEqual(result.candidates, ["\u64ad\u653e"]);
});

// A blocked click is the one failure that must not be retried elsewhere: falling
// back to the pixel route would aim at the same point and hit the same blocker,
// turning a refusal into a delivered click.
test("a hit-test refusal is passed through as terminal, not downgraded", async () => {
  const refusal = {
    ok: false,
    code: "click_blocked",
    reason: "occluded",
    advice: "A modal layer covers the whole window.",
    node: { label: "\u64ad\u653e" },
    hit_test: { verdict: "blocked", blocker: { coversViewport: true } },
    sent: 0,
    terminal: true,
  };
  const controls = { clickTarget: async () => refusal };
  const channel = { ...liveChannel(), CdpSession: { open: async () => ({ close() {} }) } };
  const decision = { page: { webSocketDebuggerUrl: "ws://127.0.0.1:9/x" }, engine: "cef" };
  const result = await route.perform("click", { element_name: "\u64ad\u653e" }, decision, { channel, controls });
  assert.equal(result.ok, false);
  assert.equal(result.terminal, true);
  assert.equal(result.code, "click_blocked");
  assert.equal(result.route, "protocol");
  assert.equal(result.hit_test.verdict, "blocked");
});

test("a transport failure stays retryable so another route may try", async () => {
  const controls = { clickTarget: async () => ({ ok: false, code: "target_not_found" }) };
  const channel = { ...liveChannel(), CdpSession: { open: async () => ({ close() {} }) } };
  const decision = { page: { webSocketDebuggerUrl: "ws://127.0.0.1:9/x" } };
  const result = await route.perform("click", { element_name: "x" }, decision, { channel, controls });
  assert.equal(result.terminal, undefined);
});

// The frame a page produces is not in the grid the driver clicks in, and the two have
// to be reconciled or every point read off the image is off by the ratio. The arithmetic
// is pinned here because it was got wrong twice before it was measured: `scale`
// multiplies on top of the device pixel ratio, so the value is solved for, not assumed.
//
// Measured on a CEF window (1062x752 CSS, dpr 1.5), one model for all four trials:
//   scale 1.0      -> 1593x1128
//   scale 1.5      -> 2390x1692
//   scale 2.0      -> 1500x1200 (on a 500x400 clip)
//   scale 0.802888 -> 1279x906  (the click space, got exactly)
test("a frame can be asked for at the size the driver clicks in", () => {
  // output = cssWidth * dpr * scale, so the scale that lands on a wanted width is
  // want / (cssWidth * dpr).
  assert.equal(route.scaleFor(1279, 1062, 1.5).toFixed(6), "0.802888");

  // The two guesses that were made before measuring, kept as a guard: neither is 1.
  assert.notEqual(route.scaleFor(1279, 1062, 1.5), 1 / 1.5, "1/dpr yields the CSS size");
  assert.notEqual(route.scaleFor(1279, 1062, 1.5), 1279 / 1062, "want/css yields dpr times too much");

  // No usable geometry means no rescaling: the page's own frame is then correct.
  assert.equal(route.scaleFor(0, 1062, 1.5), 1);
  assert.equal(route.scaleFor(1279, 0, 1.5), 1);
  assert.equal(route.scaleFor(1279, 1062, 0), 1);
  assert.equal(route.scaleFor(1279, NaN, 1.5), 1);
});

test("a capture asked for a width asks the page for it instead of assuming one", async () => {
  const seen = [];
  const views = {
    "Page.getLayoutMetrics": { cssVisualViewport: { clientWidth: 1062, clientHeight: 752 } },
    "Runtime.evaluate": { result: { value: 1.5 } },
    "Page.captureScreenshot": { data: Buffer.from("x").toString("base64") },
  };
  const channel = {
    CdpSession: {
      open: async () => ({
        send: async (method, params) => { seen.push({ method, params }); return views[method] || {}; },
        close() {},
      }),
    },
  };

  const shot = await route.capturePage({ webSocketDebuggerUrl: "ws://127.0.0.1:9/x" }, {
    channel,
    targetWidth: 1279,
  });
  assert.ok(shot, "a frame is still returned");

  const capture = seen.find((c) => c.method === "Page.captureScreenshot");
  assert.ok(capture, "the screenshot was taken");
  assert.ok(capture.params.clip, "asking for a size means sending a clip");
  assert.equal(capture.params.clip.width, 1062, "the clip spans the page's own viewport");
  assert.equal(capture.params.clip.scale.toFixed(6), "0.802888", "scaled to land on the wanted width");

  // The size is read from the page, never configured: a different window is a different
  // ratio, and a hard-coded one would be wrong on it.
  assert.ok(seen.some((c) => c.method === "Runtime.evaluate"), "the pixel ratio is read, not assumed");
});

test("without a wanted width the page's natural frame is kept as-is", async () => {
  const seen = [];
  const channel = {
    CdpSession: {
      open: async () => ({
        send: async (method, params) => {
          seen.push({ method, params });
          return { data: Buffer.from("x").toString("base64") };
        },
        close() {},
      }),
    },
  };
  const shot = await route.capturePage({ webSocketDebuggerUrl: "ws://127.0.0.1:9/x" }, { channel });
  assert.ok(shot);
  const capture = seen.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(capture.params.clip, undefined, "no requested size, no clip");
  assert.equal(capture.params.format, "png");
  assert.ok(!seen.some((c) => c.method === "Page.getLayoutMetrics"), "no geometry is fetched for nothing");
});
