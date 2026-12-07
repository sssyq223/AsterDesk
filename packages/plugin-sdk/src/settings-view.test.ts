import { describe, expect, it } from "vitest";
import { validateManifest } from "./index.js";

const fixture = () => ({
  schemaVersion: 1, id: "fixture.settings", name: "Settings", version: "1.0.0", main: "main.js",
  permissions: ["ui.view"], ui: { settingsView: "settings" },
  contributes: { views: [{ id: "settings", title: "Settings", entry: "settings.html" }] },
});

describe("optional custom settings view", () => {
  it("accepts a declared view and preserves generated-only manifests", () => {
    expect(validateManifest(fixture()).ok).toBe(true);
    expect(validateManifest({ ...fixture(), ui: {} }).ok).toBe(true);
  });
  it("rejects unknown or malformed ids and requires view permission", () => {
    for (const settingsView of ["", "missing", "../settings", 12, null]) {
      expect(validateManifest({ ...fixture(), ui: { settingsView } }).ok).toBe(false);
    }
    expect(validateManifest({ ...fixture(), permissions: [] }).ok).toBe(false);
  });
});
