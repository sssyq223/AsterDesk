import assert from "node:assert/strict";
import test from "node:test";
import { texSource, texClipboardPayload } from "../src/lib/selection-tex.ts";
import { normalizeLatexMathDelimiters } from "../src/lib/latex-math.ts";

test("TeX copy uses inline and display fences accepted by the existing parser", () => {
  assert.equal(texSource("x^2", false), "$x^2$");
  assert.equal(texSource("x^2", true), "$$\nx^2\n$$");
  assert.equal(normalizeLatexMathDelimiters(texSource("x^2", true)), "$$\nx^2\n$$");
  assert.equal(texSource("\\$5 + x", false), "$$\\$5 + x$$");
  assert.equal(texSource("a$$b", false), "$$$a$$b$$$");
  assert.equal(texSource(" x ", false), "$  x  $");
  assert.equal(texSource("\\$", false), "$$ \\$ $$");
  assert.equal(texSource("a % comment\nb + \\$5", false), "<span>$$a % comment\nb + \\$5$$</span>");
  assert.equal(texClipboardPayload(null), null);
});
