import { describe, expect, it } from "vitest";
import { validateManifest } from "./index.js";

function manifest(view: Record<string, unknown>) {
  return { schemaVersion: 1, id: "fixture.editor", name: "Editor", version: "1.0.0", main: "main.js",
    permissions: ["ui.view"], contributes: { views: [{ id: "editor", title: "Editor", entry: "editor.html", ...view }] } };
}

describe("view editing contributions", () => {
  it("keeps old manifests valid and accepts explicit work panel layouts", () => {
    for (const layout of [undefined, "focus", "wideSplit", "split"]) {
      expect(validateManifest(manifest({ layout, sidebarEntry: true })).ok).toBe(true);
    }
    expect(validateManifest(manifest({ placement: "sidebar", dockTarget: "editorTarget" })).ok).toBe(true);
  });
  it("rejects invalid layouts and work panel-only fields on sidebar pages", () => {
    for (const fields of [{ layout: "edit" }, { layout: 1 }, { sidebarEntry: "yes" },
      { placement: "sidebar", layout: "focus" }, { placement: "sidebar", sidebarEntry: false }]) {
      expect(validateManifest(manifest(fields)).ok).toBe(false);
    }
  });
  it("accepts only a different same-plugin local dock target on sidebar pages", () => {
    for (const fields of [{ dockTarget: "target" }, { placement: "sidebar", dockTarget: "editor" },
      ...["", "../target", "other/target", "a".repeat(65), 1].map(dockTarget => ({ placement: "sidebar", dockTarget }))]) {
      expect(validateManifest(manifest(fields)).ok).toBe(false);
    }
  });
});
