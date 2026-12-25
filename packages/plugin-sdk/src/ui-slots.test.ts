import { describe, expect, it } from "vitest";
import { validateManifest, validateUiSlots, type PluginManifest, type PluginUiSlot } from "./index.js";

const base = { schemaVersion: 1, id: "demo.slots", name: "Slots", version: "1.0.0", main: "main.js" };
const slot: PluginUiSlot = { id: "status", slot: "userAction", position: "left", title: "Status" };
const title = { en: "Open", "zh-CN": "Open" };
const item = { title, command: "open" };
const commands = [{ id: "open", title: "Open" }];

function reject(uiSlots: unknown, declarations: unknown = commands) {
  const manifest = { ...base, contributes: { commands: declarations, uiSlots } };
  expect(validateUiSlots(manifest)).toBe("invalid contributes.uiSlots");
  expect(validateManifest(manifest).ok).toBe(false);
}

describe("data-only UI slots", () => {
  it("preserves controls without renderer or permissions through manifest validation", () => {
    const uiSlots: PluginUiSlot[] = [
      { ...slot, order: -1000, title: "\u00e9".repeat(64) },
      { ...slot, id: "Go_1-a", slot: "assistantAction", position: "right", order: 1000, title, command: "open" },
      { ...slot, id: "menu", slot: "composerControl", items: Array(12).fill(item) },
      { ...slot, id: "badge", tone: "success" },
    ];
    const manifest: PluginManifest = { ...base, contributes: { commands, uiSlots } };
    expect(validateUiSlots(manifest)).toBeUndefined();
    expect(validateManifest(manifest).manifest?.contributes?.uiSlots).toEqual(uiSlots);
    expect(validateUiSlots(base)).toBeUndefined();
    expect(validateUiSlots({ contributes: { uiSlots: [] } })).toBeUndefined();
    const many = Array.from({ length: 32 }, (_, i) => ({ ...slot, id: `a${i}`.padEnd(64, "-") }));
    expect(validateUiSlots({ contributes: { uiSlots: many } })).toBeUndefined();
    reject([...many, slot]);
  });

  it("rejects malformed input without throwing, including malformed command declarations", () => {
    for (const value of [null, [], 1, "bad"]) {
      expect(validateUiSlots(value)).toBeTypeOf("string");
      expect(validateUiSlots({ contributes: value })).toBeTypeOf("string");
    }
    for (const value of [null, {}, "bad", [null], [1], [[]], [{}], [slot, slot]]) reject(value);
    for (const value of [null, {}, [null], [{}], [{ id: 1 }], [{ id: " " }]]) {
      reject([{ ...slot, command: "open" }], value);
    }
  });

  it("checks IDs, placements, exact fields, UTF-8 labels and integer order", () => {
    for (const patch of [
      { id: "1a" }, { id: "a.b" }, { id: "a".repeat(65) }, { slot: "toolCard" }, { position: "top" },
      { html: "<b>" }, { title: "  " }, { title: "x\n" }, { title: "x\u007f" }, { title: "\u00e9".repeat(65) },
      { title: { en: "X" } }, { title: { ...title, fr: "X" } }, { title: { ...title, en: "" } },
      { order: 1001 }, { order: -1001 }, { order: 0.5 }, { order: null }, { tone: "info" },
    ]) reject([{ ...slot, ...patch }]);
  });

  it("allows only one control kind and only declared, non-reserved commands", () => {
    for (const command of ["missing", "builtin.open", "extension:open"]) {
      const declared = command === "missing" ? commands : [{ id: command, title: "Open" }];
      reject([{ ...slot, command }], declared);
      reject([{ ...slot, items: [{ title, command }] }], declared);
    }
    for (const patch of [
      { command: "open", items: [item] }, { command: "open", tone: "error" }, { items: [item], tone: "neutral" },
      { command: null }, { items: {} }, { items: [] }, { items: Array(13).fill(item) }, { items: [null] },
      { items: [{ ...item, html: "" }] }, { items: [{ ...item, title: " " }] },
    ]) reject([{ ...slot, ...patch }]);
  });
});
