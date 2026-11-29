import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const panel = readFileSync(new URL("../src/styles/work-panel.css", import.meta.url), "utf8");
const filesTab = readFileSync(
  new URL("../src/components/workpanel/FilesTab.tsx", import.meta.url),
  "utf8",
);

const rule = (selector) =>
  panel.match(new RegExp(`\\${selector}\\s*\\{[^}]*\\}`))?.[0] ?? "";

test("the markdown file preview is still rendered through the viewer class", () => {
  assert.match(filesTab, /className="file-viewer-markdown prose-chat"/);
});

test("the markdown file preview pays a gutter of its own", () => {
  const viewer = rule(".file-viewer-markdown");
  assert.ok(viewer, "`.file-viewer-markdown` needs a rule of its own");

  // Three-value shorthand: vertical, horizontal, bottom. Anything else would
  // leave one axis flush like the panel ancestors, which carry no padding.
  const padding = viewer.match(/padding:\s*([^;]+);/)?.[1]?.trim() ?? "";
  const parts = padding.split(/\s+/);
  assert.equal(parts.length, 3, `expected a three-value padding, got "${padding}"`);
  for (const part of parts) {
    assert.match(part, /^\d+px$/, `padding must be an explicit px inset, got "${part}"`);
    assert.notEqual(part, "0px", "no axis of the prose viewer may stay flush");
  }
});

test("a wide work panel does not stretch the prose to the window", () => {
  const viewer = rule(".file-viewer-markdown");
  assert.match(viewer, /max-width:\s*\d+ch;/, "the measure needs a ch cap");
  assert.match(viewer, /margin-inline:\s*auto;/, "the capped measure stays centred");
});

test("the viewer inset is not doubled by the prose margins", () => {
  assert.match(rule(".file-viewer-markdown > :first-child"), /margin-top:\s*0;/);
  assert.match(rule(".file-viewer-markdown > :last-child"), /margin-bottom:\s*0;/);
});
