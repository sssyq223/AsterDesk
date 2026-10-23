import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/sidebar-threads.css", import.meta.url), "utf8");
const tree = ts.createSourceFile("Sidebar.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let toggle;
function visit(node) {
  if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some((attribute) =>
    ts.isJsxAttribute(attribute) && attribute.name.getText(tree) === "className" &&
    attribute.initializer && ts.isStringLiteral(attribute.initializer) &&
    attribute.initializer.text === "sidebar-session-group-title project-toggle")) toggle = node;
  ts.forEachChild(node, visit);
}
visit(tree);

test("project title starts with its folder icon and has no disclosure arrow", () => {
  assert.ok(toggle);
  const content = toggle.getText(tree);
  assert.match(content, /<IconFolder size=\{15\} strokeWidth=\{2\} aria-hidden \/>/);
  assert.doesNotMatch(content, /IconChevronDown|sidebar-disclosure-icon/);
  assert.match(content, /IconFolder|IconStar/);
  assert.doesNotMatch(content, /sidebar-project-active-dot/);
});

test("hidden disclosure keeps collapse, reorder and keyboard semantics on the project title", () => {
  const opening = toggle.openingElement.getText(tree);
  assert.match(opening, /aria-expanded=\{!collapsedProject\}/);
  assert.match(opening, /aria-controls=\{`\$\{projectId\}-sessions`\}/);
  assert.match(opening, /onPointerDown=\{\(event\) => beginProjectReorderPress\(event, entry.key\)\}/);
  assert.match(opening, /onKeyDown=\{\(event\) => moveProjectWithKeyboard\(event, entry.key\)\}/);
  assert.match(opening, /setCollapsed\(entry.path, !collapsedProject\)/);
  assert.doesNotMatch(css, /\.project-toggle > \.sidebar-disclosure-icon/);
});
