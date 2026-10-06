import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/features/chat/transcript/shared.tsx", import.meta.url), "utf8");

test("run tools use the execution/play icon while other action icons stay distinct", () => {
  assert.match(source, /case "run":\s*return <IconSquareTerminal \{\.\.\.props\} \/>/);
  assert.match(source, /case "read":\s*return <IconFileText/);
  assert.match(source, /case "fetch":\s*return <IconGlobe/);
  assert.match(source, /case "write":\s*case "edit":\s*return <IconPencil/);
  assert.doesNotMatch(source, /case "run":\s*return <IconPlay/);
});
