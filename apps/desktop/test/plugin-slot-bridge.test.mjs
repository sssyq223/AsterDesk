import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");

test("slot clicks bind the owner without changing palette calls or sending conversation data", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  });
  const requests = [];
  const owner = { pluginId: "example.notes", slotId: "save" };
  const slot = { id: owner.slotId, slot: "composerControl", position: "left", title: "Save", command: "notes.save" };
  globalThis.window = { piDesktop: { async invoke(channel, ...args) {
    if (channel === IPC.invoke.pluginList) {
      return { ok: true, data: { plugins: [{ id: owner.pluginId, uiSlots: [slot] }] } };
    }
    assert.equal(channel, IPC.invoke.commandPaletteExecute);
    requests.push(args);
    if (args[1]?.slotId === "stale") return { ok: false, error: { code: "NOT_FOUND", message: "unavailable" } };
    return { ok: true, data: { ok: true, commandId: args[0] } };
  } } };
  const { plugins: [plugin] } = await api.listPlugins();
  const [button] = plugin.uiSlots;
  await api.executeCommand(button.command, { pluginId: plugin.id, slotId: button.id });
  await api.executeCommand(button.command);
  await assert.rejects(api.executeCommand(button.command, { ...owner, slotId: "stale" }), { code: "NOT_FOUND" });
  assert.deepEqual(requests, [["notes.save", owner], ["notes.save"], ["notes.save", { ...owner, slotId: "stale" }]]);
});
