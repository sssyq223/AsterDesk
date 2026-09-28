import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readMainSource } from "./helpers/source-contracts.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [helper, main] = await Promise.all([
  read("../src/lib/copy-image-to-clipboard.ts"),
  readMainSource(),
]);

test("image copy normalizes non-PNG blobs and sends a MIME-aware data URL", () => {
  assert.match(helper, /createImageBitmap\(blob\)/);
  assert.match(helper, /canvas\.toBlob\([\s\S]*"image\/png"/);
  assert.match(helper, /const base64 = btoa\(binary\)/);
  assert.match(helper, /const dataUrl = `data:\$\{mimeType\};base64,\$\{base64\}`/);
  assert.match(helper, /api\.writeClipboardImage\(dataUrl\)/);
  assert.match(helper, /new ClipboardItem\(\{ \[mimeType\]: clipboardBlob \}\)/);
  assert.match(helper, /api\.writeClipboardImage\([\s\S]*normalizedDataUrl,[\s\S]*combinedClipboardHtml/);
  assert.match(helper, /"text\/html": new Blob\(\[combinedClipboardHtml/);
});

test("native clipboard accepts the MIME-aware image data URL", () => {
  assert.match(main, /source\.startsWith\("data:image\/"\)/);
  assert.match(main, /nativeImage\.createFromDataURL\(source\)/);
  assert.match(main, /nativeImage\.createFromBuffer\(Buffer\.from\(source, "base64"\)\)/);
  assert.match(main, /clipboard\.write\(\{ image, text: input\.text \?\? "", html: input\.html \?\? "" \}\)/);
});
