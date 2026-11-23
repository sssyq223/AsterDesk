"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { paletteOf, themeSource } = require("../cursor-theme");
const { ComputerUseRuntime } = require("../runtime");

test("untrusted palette values never become theme paths or source code", () => {
  for (const fill of ["../../bad", "red", "#123", "#ffffff;url(x)", {}, null]) {
    assert.deepEqual(paletteOf({ fill }), { fill: "#000000", stroke: "#FFFFFF" });
  }
  assert.deepEqual(paletteOf({ fill: "#abc123", stroke: "#fefefe" }), { fill: "#ABC123", stroke: "#FEFEFE" });
});

test("all native actions share the same text-free arrow and exact hotspot", () => {
  const bytes = themeSource({ fill: "#5EC0E8", stroke: "#000000" }, "asterdesk.test");
  const entries = new Map(); let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const length = bytes.readUInt32LE(offset + 18), nameLength = bytes.readUInt16LE(offset + 26);
    const start = offset + 30 + nameLength;
    entries.set(bytes.subarray(offset + 30, start).toString(), JSON.parse(bytes.subarray(start, start + length)));
    offset = start + length;
  }
  const semantic = entries.get("cua/theme.json"), animation = entries.get("a/pointer.json");
  assert.equal(Object.keys(semantic.actions).length, 12);
  assert.ok(Object.values(semantic.actions).every((a) => a.animation === "pointer" && a.still_frame === 0));
  assert.deepEqual(semantic.hotspot, { x: 55, y: 30 });
  assert.equal(animation.layers.length, 1);
  assert.equal(animation.layers[0].ty, 4); // vector only, no text layers
  assert.deepEqual(animation.layers[0].shapes[1].c.k, [94 / 255, 192 / 255, 232 / 255, 1]);
});

test("native style configuration selects only the plugin theme and disables badges", async () => {
  const r = new ComputerUseRuntime(), calls = [];
  r._cursorThemeId = "asterdesk.pointer.v1.FCECF5.000000";
  r._rpcUnlocked = async (_method, input) => { calls.push(input); return {}; };
  await r._configureCursorStyle();
  assert.deepEqual(calls, [
    { name: "set_agent_cursor_theme", arguments: { theme_id: r._cursorThemeId } },
    { name: "set_config", arguments: { "cursor.badges": "off" } },
  ]);
});

test("a delayed palette build cannot repaint a newer choice or a replacement child", async () => {
  const r = new ComputerUseRuntime(), builds = [], applied = [];
  r.child = {}; r.status = "running"; r.info.exe = "mock";
  r.cursorTheme.prepare = () => new Promise((resolve) => builds.push({ resolve, id: r.cursorTheme.id }));
  r._applyCursorTheme = async () => { applied.push(r._cursorThemeId); };
  const first = r.setCursorAppearance({ agentCursor: { fill: "#AABBCC", stroke: "#000000" } });
  const second = r.setCursorAppearance({ agentCursor: { fill: "#DDEEFF", stroke: "#000000" } });
  builds[1].resolve(builds[1].id); await second;
  builds[0].resolve(builds[0].id); await first;
  assert.deepEqual(applied, [builds[1].id]);
  const third = r.setCursorAppearance({ agentCursor: { fill: "#ABCDEF", stroke: "#000000" } });
  r.child = {}; builds[2].resolve(builds[2].id); await third;
  assert.equal(applied.length, 1);
});

test("unsupported driver styling is reported without starting input or killing the task", async () => {
  const r = new ComputerUseRuntime(); r.child = {}; r.status = "running"; r.info.exe = "mock";
  r.cursorTheme.prepare = async () => { throw new Error("theme compiler unavailable"); };
  await r.setCursorAppearance({ agentCursor: { fill: "#123456" } });
  assert.equal(r.cursorStyleError, "theme compiler unavailable");
  assert.equal(r.status, "running");
  assert.equal(r.stoppedByUser, false);
});

test("a successful recolor cannot hide a driver's rejected no-text setting", async () => {
  const r = new ComputerUseRuntime(); r.child = {}; r.status = "running"; r.info.exe = "mock";
  r._cursorThemeId = r.cursorTheme.id;
  r._rpcUnlocked = async (_method, input) => input.name === "set_config"
    ? { isError: true, content: [{ type: "text", text: "unsupported badges" }] } : {};
  await assert.rejects(r._configureCursorStyle(), /unsupported badges/);
  r.cursorTheme.prepare = async () => r.cursorTheme.id;
  await r.setCursorAppearance({ agentCursor: { fill: "#123456", stroke: "#FFFFFF" } });
  assert.match(r.cursorStyleError, /unsupported badges/);
});
