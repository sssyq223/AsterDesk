import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { viewLayoutRequest, visibleWorkPanelSender } = await import("../electron/main/plugin-view-layout.ts");

function fixture() {
  const view = { id: "editor", entry: "editor.html", layout: "focus", scope: "session" };
  const loaded = { permissions: new Set(["ui.view", "ui.panel"]), manifest: { contributes: { views: [view] } } };
  const session = { sessionId: "local", projectPath: "/project" };
  const sender = { pluginId: "acme.editor", viewId: "editor", instance: "session:local", context: { scope: "session", sessionId: "local", projectPath: "/project" }, owner: { sessionId: "local", tabId: "tab" } };
  const bridge = { plugins: { getLoaded: () => loaded }, pluginViews: { visibleViewForSender: () => sender }, pluginActiveInProject: () => true };
  return { bridge, view, loaded, session, sender };
}

test("focus editor requests carry only the host-bound ref and local session", () => {
  const { bridge, session } = fixture();
  for (const mode of ["focus", "split", "exit", "trial"]) assert.deepEqual(viewLayoutRequest(bridge, "acme.editor", 7, { mode }, session), { ref: "acme.editor/editor", sessionId: "local", mode });
  assert.deepEqual(viewLayoutRequest(bridge, "acme.editor", 7, { mode: "edit", width: 420 }, session), { ref: "acme.editor/editor", sessionId: "local", mode: "edit", width: 420 });
});

test("layout rejects unsupported modes, nonfinite widths and non-edit width", () => {
  const { bridge, session } = fixture();
  for (const input of [null, [], { mode: "wideSplit" }, { mode: "focus", width: 20 }, ...[0, -1, Infinity, NaN, "20"].map(width => ({ mode: "edit", width }))]) {
    assert.throws(() => viewLayoutRequest(bridge, "acme.editor", 7, input, session), /INVALID_ARGUMENT/);
  }
});

test("identity, current local owner, active grant and focus opt-in fail closed", () => {
  for (const change of [f => { f.view.layout = "split"; }, f => { f.loaded.permissions.clear(); }, f => { f.loaded.disposing = true; }, f => { f.sender.instance = "session:other"; }, f => { f.sender.owner.sessionId = "other"; }, f => { f.view.placement = "sidebar"; }, f => { f.bridge.pluginActiveInProject = () => false; }, f => { f.sender.pluginId = "other"; }]) {
    const f = fixture(); change(f);
    assert.throws(() => viewLayoutRequest(f.bridge, "acme.editor", 7, { mode: "focus" }, f.session), /PERMISSION_DENIED/);
  }
  const f = fixture();
  assert.throws(() => visibleWorkPanelSender(f.bridge, "acme.editor", 7, null), /PERMISSION_DENIED/);
});
