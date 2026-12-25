import { describe, expect, expectTypeOf, it } from "vitest";
import {
  validateManifest,
  type LauncherPayload,
  type PluginLauncherTriggerContrib,
  type PluginManifest,
  type PluginPanelLauncherApi,
} from "./index.js";

const base = { schemaVersion: 1, id: "demo.launch", name: "Launcher", version: "1.0.0", main: "main.js" };
const trigger: PluginLauncherTriggerContrib = {
  id: "calc", pattern: "^[0-9+\\-*/(). ]+$", title: { en: "Calculator", "zh-CN": "\u8ba1\u7b97\u5668" },
};

describe("contributes.launcherTriggers", () => {
  it("preserves panel metadata and leaves legacy manifests unchanged", () => {
    const manifest: PluginManifest = {
      ...base, permissions: ["ui.panel"],
      contributes: { launcherTriggers: [trigger, { id: "km", pattern: "^\\d+\\s*km$", flags: "iu" }] },
    };
    expect(validateManifest(manifest).manifest).toEqual(manifest);
    expect(validateManifest(base).manifest).toEqual(base);
    expect(validateManifest({ ...base, contributes: { launcherTriggers: [] } }).ok).toBe(true);
    expectTypeOf<PluginPanelLauncherApi["consumeLauncherPayload"]>().returns.toEqualTypeOf<LauncherPayload | null>();
  });

  it("requires an explicit ui.panel permission for nonempty lists", () => {
    for (const permissions of [undefined, [], ["ui.view"], "ui.panel", [42, "ui.panel"]]) {
      expect(validateManifest({ ...base, permissions, contributes: { launcherTriggers: [trigger] } }).error)
        .toContain("ui.panel");
    }
  });

  it("enforces entry, id, pattern, flags and title boundaries", () => {
    const validate = (launcherTriggers: unknown) =>
      validateManifest({ ...base, permissions: ["ui.panel"], contributes: { launcherTriggers } });
    const entries = Array.from({ length: 8 }, (_, i) => ({
      id: `a${i}${"_".repeat(62)}`, pattern: "a".repeat(200), flags: "ismu", title: "\u4e2d".repeat(120),
    }));
    expect(validate(entries).ok).toBe(true);
    for (const entriesOrInvalid of [null, {}, [null], [trigger, trigger], [...entries, trigger]]) {
      expect(validate(entriesOrInvalid).ok).toBe(false);
    }
    for (const invalid of [
      { id: "1bad" }, { id: "a.b" }, { id: "x".repeat(65) }, { flags: "g" }, { flags: "ii" },
      { flags: null }, { title: " " }, { title: "x".repeat(121) }, { title: { en: "x" } },
      { title: { en: "x", "zh-CN": " " } }, { title: null }, { pattern: 42 },
      ...[" ", "a".repeat(201), "(a+)+", "((a|aa))+", "(a{2})?", "[", "a\\", "[z-a]"].map(pattern => ({ pattern })),
    ]) {
      expect(validate([{ ...trigger, ...invalid }]).error).toContain("launcherTriggers");
    }
  });
});
