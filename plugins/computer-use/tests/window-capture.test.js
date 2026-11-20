"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const zlib = require("node:zlib");
const { captureWindow, decodeCapture, driverMapping, driverPoint } = require("../window-capture");

const target = { pid: 123, window_id: 456 };
// The decoder validates the IHDR/IDAT data; PNG chunk CRCs are not used by it.
function png(width, height) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const chunk = (type, data) => { const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, Buffer.from(type), data, Buffer.alloc(4)]); };
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const raw = () => ({ ok: true, source: "wgc", ...target, bounds: { Left: 10, Top: 20, Right: 410, Bottom: 320 },
  width: 200, height: 150, png: png(200, 150) });

test("helper output must bind image dimensions and ownership to the resolved target", () => {
  assert.equal(decodeCapture(JSON.stringify(raw()), target).ok, true);
  for (const change of [{ pid: 124 }, { window_id: 457 }, { source: "screen" }]) {
    assert.equal(decodeCapture(JSON.stringify({ ...raw(), ...change }), target).error, "target_mismatch");
  }
  for (const change of [{ width: 201 }, { png: "broken" }, { height: -1 }]) {
    assert.equal(decodeCapture(JSON.stringify({ ...raw(), ...change }), target).error, "invalid_capture_image");
  }
  assert.equal(decodeCapture("not JSON", target).error, "invalid_helper_output");
});

test("native screenshot coordinates map only through the matching full-window driver frame", () => {
  const shot = decodeCapture(JSON.stringify(raw()), target);
  const state = { window_bounds: shot.window_bounds };
  const mapping = driverMapping(shot, state, { data: png(100, 75) });
  assert.deepEqual(mapping, { width: 100, height: 75, bounds: shot.window_bounds, capture_bounds: shot.window_bounds });
  const cached = { capture_source: "wgc", screenshot_width: 200, screenshot_height: 150, _driverImage: mapping };
  assert.deepEqual(driverPoint(cached, 120, 90), { x: 60, y: 45 });
  assert.equal(driverPoint(cached, 200, 90), null);
  assert.equal(driverPoint({ ...cached, _driverImage: null }, 100, 50), null);
  assert.equal(driverMapping(shot, { window_bounds: { ...state.window_bounds, x: 11 } }, { data: png(100, 75) }), null);
});

function transport() {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  let killed = 0;
  child.kill = () => { killed++; child.exitCode = -1; };
  return { child, killed: () => killed, spawn: () => child };
}

test("successful helper process returns a validated image and exact target arguments", async () => {
  const f = transport(); let argv;
  const pending = captureWindow(target, { powershell: "pwsh.exe", spawn: (exe, args, options) => {
    assert.equal(exe, "pwsh.exe"); assert.equal(options.windowsHide, true); argv = args; return f.child;
  } });
  f.child.stdout.write(JSON.stringify(raw())); f.child.exitCode = 0; f.child.emit("close", 0);
  assert.equal((await pending).ok, true);
  assert.equal(argv[argv.indexOf("-WindowId") + 1], "456");
  assert.equal(f.killed(), 0);
});

test("verified DWM borders transform screenshot points without guessing a DPI multiplier", () => {
  const shot = { window_bounds: { x: -1400, y: 120, width: 1400, height: 850 }, visible_bounds: { x: -1391, y: 120, width: 1382, height: 841 } };
  const mapping = driverMapping(shot, { window_bounds: shot.visible_bounds }, { data: png(1280, 778) });
  const cached = { capture_source: "wgc", screenshot_width: 1280, screenshot_height: 777, _driverImage: mapping };
  const point = driverPoint(cached, 640, 388.5);
  assert.equal(point.x, 640);
  assert.ok(Math.abs(point.y - 425 * 778 / 841) < 0.001);
  assert.equal(driverPoint(cached, 0, 0), null, "transparent resize border is not a driver pixel");
  assert.equal(driverMapping(shot, { window_bounds: { ...shot.visible_bounds, x: -1390 } }, { data: png(1280, 778) }), null);
  assert.equal(driverMapping(shot, { window_bounds: { x: -1400, y: 120, width: 1400 / 1.5, height: 850 / 1.5 } }, { data: png(1280, 778) }), null);
});

test("WGC hit testing refuses mixed spaces instead of invoking the wrong element", () => {
  const { imageToNativePoint } = require("../runtime");
  const cached = { capture_source: "wgc", screenshot_width: 1280, screenshot_height: 785,
    element_window_bounds: { x: 100, y: 50, width: 860, height: 527 },
    _driverImage: { width: 1280, height: 785, bounds: { x: 100, y: 50, width: 1290, height: 791 }, capture_bounds: { x: 100, y: 50, width: 1290, height: 791 } } };
  assert.equal(imageToNativePoint(cached, 460, 310), null);
  cached.element_window_bounds = cached._driverImage.bounds;
  assert.deepEqual(imageToNativePoint(cached, 460, 310), { x: 463.59375, y: 312.36942675159236 });
});

test("nonzero helper exit preserves structured failure and bounded stderr", async () => {
  const f = transport();
  const pending = captureWindow(target, { powershell: "pwsh.exe", spawn: f.spawn });
  f.child.stderr.write("x".repeat(6000) + "diagnostic-tail");
  f.child.stdout.write(JSON.stringify({ ok: false, error: "window_hidden", detail: "fixture" }));
  f.child.exitCode = 1; f.child.emit("close", 1);
  const result = await pending;
  assert.equal(result.error, "window_hidden");
  assert.ok(result.diagnostic.length <= 4096);
  assert.ok(result.diagnostic.endsWith("diagnostic-tail"));
});

test("helper timeout kills the owned process and reports a bounded fallback", async () => {
  const f = transport();
  const result = await captureWindow(target, { powershell: "pwsh.exe", spawn: f.spawn, timeoutMs: 1 });
  assert.equal(result.error, "wgc_helper_timeout"); assert.equal(f.killed(), 1);
  f.child.emit("close", 1); assert.equal(f.killed(), 1);
});

test("session cancellation rejects late helper output and kills its process", async () => {
  const f = transport(); let current = true;
  const pending = captureWindow(target, { powershell: "pwsh.exe", spawn: f.spawn,
    checkCurrent: () => { if (!current) throw Object.assign(new Error("changed"), { code: "session_changed" }); } });
  current = false;
  f.child.stdout.write(JSON.stringify(raw())); f.child.emit("close", 0);
  await assert.rejects(pending, { code: "session_changed" }); assert.equal(f.killed(), 1);
});

test("oversized output is terminated before decoding", async () => {
  const f = transport();
  const pending = captureWindow(target, { powershell: "pwsh.exe", spawn: f.spawn });
  f.child.stdout.write("x".repeat(12 * 1024 * 1024 + 1));
  assert.equal((await pending).error, "capture_output_limit"); assert.equal(f.killed(), 1);
});
