import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/features/chat/transcript/shared.tsx", import.meta.url), "utf8");

test("run tools use the rounded terminal while other action icons stay distinct", () => {
  assert.match(source, /case "run":\s*return <IconCommandTerminal \{\.\.\.props\} \/>/);
  assert.match(source, /case "read":\s*return <IconFileText/);
  assert.match(source, /case "fetch":\s*return <IconGlobe/);
  assert.match(source, /case "write":\s*case "edit":\s*return <IconPencil/);
  assert.doesNotMatch(source, /case "run":\s*return <IconPlay/);
});


test("command terminal uses rounded corners and separated prompt/cursor without changing scale", () => {
  const icons = readFileSync(new URL("../src/components/icons.tsx", import.meta.url), "utf8");
  const command = icons.slice(icons.indexOf("export function IconCommandTerminal"), icons.indexOf("export function IconCommandTerminal") + 850);
  assert.match(command, /rx="4.5"/);
  assert.match(command, /strokeLinecap="round"/);
  assert.match(command, /strokeLinejoin="round"/);
  assert.match(command, /strokeWidth=\{1.75\}/);
  assert.match(command, /d="m7.5 8.5 3 3-3 3"/);
  assert.match(command, /d="M14 15h3"/);
  assert.match(command, /withScaledIconStyle\(size, style\)/);
  assert.match(source, /const props = \{ size: 15,/);
  assert.match(icons, /export const IconSquareTerminal = icon\(SquareTerminal\)/);
});
