import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { fitWidth } = await import("../src/components/settings/useFitInputWidth.ts");

const bounds = { min: 180, max: 420 };

describe("fitted input width", () => {
  it("is the measured text plus its padding, not a fixed column", () => {
    // A fixed column left trailing space after a short address and clipped a
    // long one; the field hugs whatever it currently holds.
    assert.equal(fitWidth(333, 22, bounds), 355);
    assert.equal(fitWidth(120, 22, bounds), 180);
  });

  it("stops at the width the row can spare", () => {
    assert.equal(fitWidth(600, 22, bounds), 420);
  });

  it("rounds up so the last glyph is never cut", () => {
    assert.equal(fitWidth(157.2, 22, bounds), 180);
    assert.equal(fitWidth(200.4, 22, bounds), 223);
  });
});
