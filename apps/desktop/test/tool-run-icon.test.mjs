import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolActionIcon } from "@asterdesk/chat-ui/transcript";
const source = readFileSync(new URL("../../../packages/chat-ui/src/tool-action-icon.tsx", import.meta.url), "utf8");

test("run tools use a distinct terminal glyph while other action icons stay distinct", () => {
  assert.match(source, /if \(action === "run"\) return <SquareTerminal size=\{glyphSize\}/);
  assert.match(source, /read: FileText,/);
  assert.match(source, /fetch: Globe2,/);
  assert.match(source, /write: PencilLine,\s*edit: PencilLine,/);
  assert.match(source, /const Glyph = ACTION_GLYPHS\[action\] \?\? Wrench;/);
  assert.doesNotMatch(source, /if \(action === "run"\) return <(?:IconPlay|SquarePlay)/);
  // A run must not fall through to the generic wrench, and the square-terminal
  // must not double as the process-start glyph either.
  assert.match(source, /if \(processAction === "start"\) return <SquarePlay/);
});


test("command terminal renders the shared Lucide square-terminal at the row's icon size", () => {
  const icons = readFileSync(new URL("../src/components/icons.tsx", import.meta.url), "utf8");
  assert.match(source, /import \{[\s\S]*?SquareTerminal,[\s\S]*?\} from "lucide-react";/);
  assert.match(
    source,
    /if \(action === "run"\) return <SquareTerminal size=\{glyphSize\} strokeWidth=\{1\.75\} aria-hidden style=\{glyphBox\(glyphSize\)\} \/>;/,
  );
  // The run icon is no longer a hand-drawn outline: it has to fill the same box
  // as the other Lucide action glyphs, otherwise it reads a size smaller in the
  // same column even though both are centred.
  assert.doesNotMatch(source, /function TerminalGlyph/);
  assert.match(source, /const box = `calc\(\$\{size\}px \* var\(--font-scale, 1\)\)`;/);
  const markup = renderToStaticMarkup(createElement(ToolActionIcon, { tool: { toolName: "Bash" } }));
  assert.match(markup, /<svg[^>]*\bwidth="15"[^>]*\bheight="15"/);
  assert.match(markup, /<rect[^>]*\bwidth="18"[^>]*\bheight="18"[^>]*\bx="3"[^>]*\by="3"/);
  assert.match(icons, /export const IconSquareTerminal = icon\(SquareTerminal\)/);
});
