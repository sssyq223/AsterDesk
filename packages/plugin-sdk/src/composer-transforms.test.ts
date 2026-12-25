import { describe, expect, it } from "vitest";
import {
  PLUGIN_PERMISSIONS,
  validateContributions,
  validateManifest,
  type PluginComposerTransformContrib,
  type PluginComposerTransformInput,
  type PluginModule,
} from "./index.js";

const action: PluginComposerTransformContrib = {
  id: "Rewrite_1-a",
  title: { en: "Rewrite", "zh-CN": "\u6539\u5199" },
  undoTitle: "Undo rewrite",
};
function manifest(composerTransforms: unknown, permissions: unknown = ["composer.transform"]) {
  return validateManifest({
    schemaVersion: 1, id: "demo.rewrite", name: "Rewrite", version: "1.0.0", main: "main.js",
    permissions, contributes: { composerTransforms },
  });
}

describe("composer transforms", () => {
  it("gates nonempty declarations on their own permission", () => {
    expect(PLUGIN_PERMISSIONS).toContain("composer.transform");
    expect(manifest([], []).ok).toBe(true);
    expect(manifest([action]).manifest?.contributes?.composerTransforms).toEqual([action]);
    for (const permissions of [[], ["composer.suggest"], "composer.transform", ["composer.transform", 1]]) {
      expect(manifest([action], permissions).error).toContain("composer.transform permission");
    }
  });

  it("types both synchronous and asynchronous replacement text handlers", async () => {
    const input: PluginComposerTransformInput = { id: action.id, text: "draft", modelKey: "model" };
    const sync: PluginModule = { onComposerTransform: ({ text }) => text.toUpperCase() };
    const asyncPlugin: PluginModule = { onComposerTransform: async ({ text }) => text.toUpperCase() };
    expect(sync.onComposerTransform?.({ id: action.id, text: input.text })).toBe("DRAFT");
    expect(await asyncPlugin.onComposerTransform?.(input)).toBe("DRAFT");
  });

  it("bounds entry count, ASCII ids and UTF-8 bytes per label", () => {
    const entries = Array.from({ length: 32 }, (_, i) => ({
      id: ("a" + i).padEnd(64, "-"), title: "x".repeat(128),
      undoTitle: { en: "Undo", "zh-CN": "\u00e9".repeat(64) },
    }));
    expect(manifest(entries).ok).toBe(true);
    expect(manifest([...entries, action]).ok).toBe(false);
    expect(validateContributions({ composerTransforms: [action, action] })).toMatch(/duplicate/);
    for (const id of ["", 1, "1bad", "a.b", "\u00e9", "a".repeat(65)]) {
      expect(manifest([{ ...action, id }]).ok).toBe(false);
    }
  });

  it("rejects malformed declarations and invalid titles or undo titles", () => {
    for (const value of [null, {}, [null], [[]], [{}], [{ id: "a" }], [{ ...action, command: "run" }]]) {
      expect(manifest(value).ok).toBe(false);
    }
    for (const label of [null, 1, [], " ", "a\n", "x".repeat(129), "\u00e9".repeat(65),
      { en: "A" }, { en: " ", "zh-CN": "B" }, { en: "A", "zh-CN": "\u00e9".repeat(65) },
      { en: "A", "zh-CN": "B", fr: "C" }]) {
      expect(manifest([{ ...action, title: label }]).ok).toBe(false);
      expect(manifest([{ ...action, undoTitle: label }]).ok).toBe(false);
    }
  });
});
