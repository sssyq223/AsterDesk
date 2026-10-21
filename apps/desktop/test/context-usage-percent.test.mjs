import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const css = readFileSync(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
const component = readFileSync(new URL("../src/components/ContextUsageInspector.tsx", import.meta.url), "utf8");

test("composer context inspector keeps the visible percentage in normal and narrow toolbars", () => {
  assert.match(component, /className="context-inspector-ring-value"/);
  assert.match(component, /\{display\.percent\}%/);
  assert.doesNotMatch(css, /\.composer-toolbar \.context-inspector-ring-value\s*\{[^}]*display:\s*none/);
  // The narrow rail is a `main-pane` container query: an open work panel
  // narrows the conversation pane while the window itself stays wide.
  assert.match(
    css,
    /@container main-pane \(max-width: 900px\)[\s\S]*?\.composer-toolbar \.context-inspector-ring-value\s*\{[\s\S]*?display: inline-flex;/,
  );
  assert.match(css, /font-variant-numeric: tabular-nums/);
});
