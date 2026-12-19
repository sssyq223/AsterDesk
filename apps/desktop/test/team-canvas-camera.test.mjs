import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { readFileSync } from "node:fs";
const exports = {};
new Function(
  "exports",
  ts.transpileModule(readFileSync(new URL("../src/components/team-canvas-camera.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
)(exports);
test("fit contains a wide five-way fork and tall multi-round flow", () => {
  const c = exports.fitCamera(1180, 1450, 360, 480);
  assert.ok(c.scale > 0);
  assert.ok(c.x >= 0 && c.y >= 0);
  assert.ok(c.x + 1180 * c.scale <= 360.01);
  assert.ok(c.y + 1450 * c.scale <= 480.01);
});
test("zoom keeps the same graph point under the cursor and bounds extreme input", () => {
  const c = { x: 40, y: 20, scale: 0.5, mode: "manual" };
  const n = exports.zoomCamera(c, 2, 100, 80);
  assert.equal((100 - c.x) / c.scale, (100 - n.x) / n.scale);
  assert.equal((80 - c.y) / c.scale, (80 - n.y) / n.scale);
  assert.equal(exports.zoomCamera(c, 1e9, 0, 0).scale, 3);
  assert.equal(exports.zoomCamera(c, 0, 0, 0).scale, 0.05);
});

test("only finite, bounded saved camera values are restored", () => {
  for (const v of [
    null,
    {},
    { x: NaN, y: 0, scale: 1, mode: "manual" },
    { x: 0, y: 0, scale: 0, mode: "fit" },
    { x: 0, y: 0, scale: 1, mode: "unknown" },
  ])
    assert.equal(exports.restoreCamera(v), undefined);
  const c = { x: -20, y: 32, scale: 0.2, mode: "manual" };
  assert.deepEqual(exports.restoreCamera(c), c);
});
