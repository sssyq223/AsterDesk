"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");
const { ComputerUseRuntime } = require("../runtime");

async function until(read) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try { const value = read(); if (value) return value; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("fixture evidence deadline exceeded");
}

test("real WGC points reach the isolated fixture through driver pixels after resize/move/occlusion", {
  skip: process.platform !== "win32" || process.env.COMPUTER_USE_COORDINATE_TEST !== "1",
  timeout: 180000,
}, async () => {
  const root = process.env.PI_SCRATCH_DIR || os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, "ocu-coordinate-"));
  const exe = path.join(dir, "CoordinateFixture.exe");
  const build = spawnSync("powershell.exe", ["-NoProfile", "-File", path.join(__dirname, "coordinate-native-fixture.ps1"), "-AssemblyPath", exe], { windowsHide: true, encoding: "utf8", timeout: 30000 });
  assert.equal(build.status, 0, build.stderr);
  // Explicitly visible: hiding the first window excludes it from driver discovery.
  const child = spawn(exe, [dir], { windowsHide: false });
  const runtime = new ComputerUseRuntime();
  runtime.setTempDir(dir);
  const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  const call = (name, args) => runtime.callTool(name, { app: "CoordinateFixture.exe", ...args });
  let count = 0;
  try {
    let target = await until(() => read("ready.json"));
    for (const phase of ["initial", "move", "resize", "cover"]) {
      if (phase !== "initial") {
        const before = target;
        fs.writeFileSync(path.join(dir, "command"), phase);
        target = await until(() => {
          if (fs.existsSync(path.join(dir, "command"))) return null;
          const next = read("ready.json");
          return phase === "move" ? next.x !== before.x && next : phase === "resize" ? next.width !== before.width && next : next;
        });
      }
      for (const fraction of [0.25, 0.75]) {
        const state = await call("get_app_state", { window_id: target.window_id, include_tree: false, include_screenshot: true, refresh: true });
        assert.notEqual(state.isError, true, JSON.stringify(state.content?.filter(c => c.type === "text")));
        const s = state.structuredContent;
        assert.equal(s.capture_source, "wgc");
        assert.equal(s.pixel_coordinates_available, true, JSON.stringify(s));
        if (phase === "cover") {
          fs.writeFileSync(path.join(dir, "command"), "uncover");
          await until(() => !fs.existsSync(path.join(dir, "command")));
        }
        const x = s.screenshot_width * fraction, y = s.screenshot_height * fraction;
        const result = await call("click", { window_id: target.window_id, x, y, delivery_mode: "foreground" });
        if (result.isError) {
          const cached = runtime.targets.get("coordinatefixture.exe");
          console.log(JSON.stringify({ phase, target, mapping: cached?._driverImage,
            screenshot: [s.screenshot_width, s.screenshot_height], pointer: read("pointer.json"),
            received: fs.existsSync(path.join(dir, "click.json")) ? read("click.json") : null }));
        }
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.notEqual(result.structuredContent?.route, "accessibility", "pixel test must not upgrade to UIA");
        const received = await until(() => { const v = read("click.json"); return v.count > count && v; });
        count = received.count;
        assert.ok(Math.abs(received.x - target.width * fraction) <= 2, JSON.stringify({ phase, received, target }));
        assert.ok(Math.abs(received.y - target.height * fraction) <= 2, JSON.stringify({ phase, received, target }));
        console.log(JSON.stringify({ phase, dpi: target.dpi, source: [s.screenshot_width, s.screenshot_height], received, expected: [target.width * fraction, target.height * fraction] }));
      }
    }
    const state = await call("get_app_state", { window_id: target.window_id, include_tree: false, refresh: true });
    const s = state.structuredContent;
    const drag = await call("drag", { window_id: target.window_id, from_x: s.screenshot_width * .25, from_y: s.screenshot_height * .25,
      to_x: s.screenshot_width * .75, to_y: s.screenshot_height * .75, delivery_mode: "foreground" });
    assert.notEqual(drag.isError, true, JSON.stringify(drag));
    const up = await until(() => { const v = read("up.json"); return v.count > count && v; });
    count = up.count;
    assert.ok(Math.abs(up.x - target.width * .75) <= 2 && Math.abs(up.y - target.height * .75) <= 2, JSON.stringify(up));
    // Inject only UIA timeout metadata at the driver boundary. WGC, driver PNGs,
    // HWND geometry and received pixel input remain real in both recovery paths.
    for (const frame of ["retained", "missing"]) {
      const originalCua = runtime._cua;
      let reads = 0;
      runtime._cua = async function(name, args, ...rest) {
        const result = await originalCua.call(this, name, args, ...rest);
        if (name !== "get_window_state") return result;
        reads++;
        if (args.include_accessibility_tree === false) return result;
        const state = result.structuredContent;
        assert.equal(Number(state.pid), target.pid);
        assert.equal(Number(state.window_id), target.window_id);
        return { ...result, isError: false,
          content: frame === "missing" ? [] : result.content,
          structuredContent: { ...(frame === "missing" ? { pid: state.pid, window_id: state.window_id } : state),
            elements: [], degraded: true, degraded_reason: "Injected UIA timeout after 0 nodes",
            truncated: true, truncation_reason: "timeout", elements_complete: false } };
      };
      let recovered;
      try {
        recovered = await call("get_app_state", { window_id: target.window_id, include_tree: true, refresh: true });
      } finally { runtime._cua = originalCua; }
      assert.equal(recovered.structuredContent.tree_unavailable, true);
      assert.equal(recovered.structuredContent.snapshot_actionable, false);
      assert.equal(recovered.structuredContent.pixel_coordinates_available, true);
      assert.equal(reads, frame === "retained" ? 1 : 2);
      const result = await call("click", { window_id: target.window_id,
        x: recovered.structuredContent.screenshot_width * .25, y: recovered.structuredContent.screenshot_height * .25,
        delivery_mode: "foreground" });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      const received = await until(() => { const v = read("click.json"); return v.count > count && v; });
      count = received.count;
      assert.ok(Math.abs(received.x - target.width * .25) <= 2 && Math.abs(received.y - target.height * .25) <= 2, JSON.stringify(received));
      console.log(JSON.stringify({ phase: "injected_tree_timeout", frame, reads, received }));
    }
    await call("get_app_state", { window_id: target.window_id, include_tree: false, refresh: true });
    fs.writeFileSync(path.join(dir, "command"), "move");
    await until(() => read("ready.json").x !== target.x);
    const stale = await call("click", { window_id: target.window_id, x: 100, y: 100, delivery_mode: "foreground" });
    assert.equal(stale.structuredContent.code, "capture_coordinate_mapping_unavailable");
    assert.equal(stale.structuredContent.action_result.delivery, "not_sent");
    assert.equal(read("click.json").count, count);
  } catch (error) {
    console.log(JSON.stringify({ runtime_error: runtime.lastError, interrupt: runtime.lastInterrupt, driver_stderr: runtime.stderrTail }));
    throw error;
  } finally {
    runtime.stop("coordinate fixture complete", { source: "test" });
    fs.writeFileSync(path.join(dir, "command"), "close");
    await until(() => child.exitCode !== null || child.signalCode !== null).catch(() => child.kill());
    await runtime.drainOverlayTeardown();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
