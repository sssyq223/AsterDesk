import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, stat, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readComposerPasteFile } from "../src/lib/composer-paste-file.ts";
import { saveComposerPasteFiles, importComposerFiles } from "../electron/main/composer-paste.ts";
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
const file = (name, type, bytes) => ({ name, type, arrayBuffer: async () => Uint8Array.from(bytes).buffer });

test("renderer rejects empty image payloads by MIME or extension but keeps valid files", async () => {
  for (const [name, mime] of [["image.png", "image/png"], ["image.PNG", ""], ["blob", "image/webp"]]) {
    await assert.rejects(readComposerPasteFile(file(name, mime, [])), /CLIPBOARD_IMAGE_EMPTY/);
  }
  assert.equal((await readComposerPasteFile(file("empty.txt", "text/plain", []))).data.byteLength, 0);
  assert.deepEqual(Buffer.from((await readComposerPasteFile(file("image.png", "image/png", image))).data), image);
});

test("main rejects an empty image before any files in the batch are persisted", async () => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "empty-paste-"));
  try {
    await assert.rejects(saveComposerPasteFiles(root, "s1", [
      { name: "good.png", mimeType: "image/png", data: image },
      { name: "empty.png", mimeType: "image/png", data: new Uint8Array() },
    ]), /CLIPBOARD_IMAGE_EMPTY/);
    assert.deepEqual(await readdir(root), []);
    const saved = await saveComposerPasteFiles(root, "s1", [{ name: "good.png", mimeType: "image/png", data: image }]);
    assert.equal(saved[0].kind, "image");
    assert.equal((await stat(saved[0].path)).size, image.length);
    assert.deepEqual(await readFile(saved[0].path), image);
    const text = await saveComposerPasteFiles(root, "s1", [{ name: "empty.txt", mimeType: "text/plain", data: new Uint8Array() }]);
    assert.equal(text[0].kind, "file");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("file-picker import refuses an empty PNG instead of creating a broken attachment", async () => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "empty-import-"));
  try {
    const empty = join(root, "empty.png");
    await writeFile(empty, "");
    await assert.rejects(importComposerFiles(root, "s1", [empty]), /CLIPBOARD_IMAGE_EMPTY/);
    assert.deepEqual(await readdir(root), ["empty.png"]);
    assert.equal((await stat(empty)).size, 0, "original file is never changed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("empty paste validation precedes attachment insertion and offers a localized recovery message", async () => {
  const source = await readFile(new URL("../src/features/chat/composer/hooks/useComposerAttachments.ts", import.meta.url), "utf8");
  const paste = source.slice(source.indexOf("const pasteClipboardFiles"), source.indexOf("const attachDroppedItems"));
  assert.ok(paste.indexOf("files.map(readComposerPasteFile)") < paste.indexOf("api.pasteFiles"));
  assert.ok(
    paste.indexOf("draft.applyEditorDraft") < paste.indexOf("api.pasteFiles"),
    "clipboard images must paint before the secure save round trip",
  );
  assert.match(paste, /pending:\/\/clipboard/);
  assert.match(paste, /URL\.createObjectURL\(file\)/);
  assert.match(source, /message.includes\("CLIPBOARD_IMAGE_EMPTY"\) \? t\("chat.imagePreview.emptyPaste"\)/);
  assert.doesNotMatch(source, /clipboard.readImage|navigator.clipboard.read/);
  for (const locale of ["zh-CN", "zh-TW", "en", "de", "es", "fr", "ko", "tr"]) {
    const catalog = await readFile(new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url), "utf8");
    assert.match(catalog, /emptyPaste: ".+"/);
  }
});
