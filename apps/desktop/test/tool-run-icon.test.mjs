import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolActionIcon } from "@asterdesk/chat-ui/transcript";
const source = readFileSync(new URL("../../../packages/chat-ui/src/tool-action-icon.tsx", import.meta.url), "utf8");

test("run tools use a distinct terminal glyph while other action icons stay distinct", () => {
  assert.match(source, /if \(action === "run"\) return <TerminalGlyph size=\{glyphSize\} \/>;/);
  assert.match(source, /read: FileText,/);
  assert.match(source, /fetch: Globe2,/);
  assert.match(source, /write: PencilLine,\s*edit: PencilLine,/);
  assert.match(source, /const Glyph = ACTION_GLYPHS\[action\] \?\? Wrench;/);
  assert.doesNotMatch(source, /if \(action === "run"\) return <(?:IconPlay|SquarePlay)/);
  // A run must not fall through to the generic wrench, and the terminal outline
  // must not double as the process-start glyph either.
  assert.match(source, /if \(processAction === "start"\) return <SquarePlay/);
});

test("command terminal fills its existing slot with a larger outline", () => {
  assert.match(source, /function TerminalGlyph\(\{ size \}: \{ size: number \}\)/);
  // Crop the original outline's unused padding rather than widening the slot.
  assert.match(source, /<rect x="3" y="3\.5" width="18" height="17" rx="4\.5" \/>/);
  assert.match(source, /<path d="m7\.5 8\.5 3 3-3 3" \/>/);
  assert.match(source, /<path d="M14 15h3" \/>/);
  assert.match(source, /const box = `calc\(\$\{size\}px \* var\(--font-scale, 1\)\)`;/);
  // One stroke weight with the Lucide actions beside it, so the column does not
  // mix 1.5 and 1.75 hairlines.
  assert.match(source, /strokeWidth=\{1\.75\}/);
  const markup = renderToStaticMarkup(createElement(ToolActionIcon, { tool: { toolName: "Bash" } }));
  assert.match(markup, /viewBox="1 1 22 22"/);
  assert.match(markup, /<svg[^>]*\bwidth="15"[^>]*\bheight="15"/);
  assert.match(markup, /<rect x="3" y="3\.5" width="18" height="17" rx="4\.5"/);
  assert.doesNotMatch(markup, /width="18" height="18"/);
});

test("tool glyphs leave vertical centring to their row layout", () => {
  const render = toolName => renderToStaticMarkup(createElement(ToolActionIcon, { tool: { toolName } }));
  for (const toolName of ["Bash", "Write", "Read", "Grep", "UnknownTool"]) {
    assert.doesNotMatch(render(toolName), /transform:/);
  }
});
