import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolActionIcon } from "@asterdesk/chat-ui/transcript";
const source = readFileSync(new URL("../../../packages/chat-ui/src/tool-action-icon.tsx", import.meta.url), "utf8");

test("run tools use the rounded terminal while other action icons stay distinct", () => {
  assert.match(source, /if \(action === "run"\) return <TerminalGlyph size=\{glyphSize\} \/>/);
  assert.match(source, /read: FileText,/);
  assert.match(source, /fetch: Globe2,/);
  assert.match(source, /write: PencilLine,\s*edit: PencilLine,/);
  assert.match(source, /const Glyph = ACTION_GLYPHS\[action\] \?\? Wrench;/);
  assert.doesNotMatch(source, /if \(action === "run"\) return <(?:IconPlay|SquarePlay)/);
});


test("command terminal uses rounded corners and separated prompt/cursor without changing scale", () => {
  const icons = readFileSync(new URL("../src/components/icons.tsx", import.meta.url), "utf8");
  const command = source.slice(source.indexOf("function TerminalGlyph"), source.indexOf("function SiteGlyph"));
  assert.match(command, /rx="4.5"/);
  assert.match(command, /strokeLinecap="round"/);
  assert.match(command, /strokeLinejoin="round"/);
  assert.match(command, /strokeWidth=\{1.75\}/);
  assert.match(command, /d="m7.5 8.5 3 3-3 3"/);
  assert.match(command, /d="M14 15h3"/);
  assert.match(command, /style=\{glyphBox\(size\)\}/);
  assert.match(source, /const box = `calc\(\$\{size\}px \* var\(--font-scale, 1\)\)`;/);
  const markup = renderToStaticMarkup(createElement(ToolActionIcon, { tool: { toolName: "Bash" } }));
  assert.match(markup, /<svg[^>]*\bwidth="15"[^>]*\bheight="15"/);
  assert.match(icons, /export const IconSquareTerminal = icon\(SquareTerminal\)/);
});
