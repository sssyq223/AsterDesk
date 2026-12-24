import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { appendPromptFallbackPaths, preparePromptAttachments } = await import(
  "../electron/main/prompt-attachments.ts"
);

// Screenshots are stored content-addressed under attachments/<sha256> with no
// extension. A model whose gateway drops the inlined pixels still has to be
// able to open the user's screenshot by reference instead of guessing files.
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

function storedScreenshot() {
  const dataRoot = mkdtempSync(join(tmpdir(), "asterdesk-attachment-ref-"));
  const hash = createHash("sha256").update(PNG).digest("hex");
  mkdirSync(join(dataRoot, "attachments"), { recursive: true });
  writeFileSync(join(dataRoot, "attachments", hash), PNG);
  return { dataRoot, ref: `attachments/${hash}` };
}

test("an inlined screenshot still carries an openable reference", async () => {
  const { dataRoot, ref } = storedScreenshot();
  const prepared = await preparePromptAttachments(
    dataRoot,
    "session",
    undefined,
    [{ kind: "image", name: "shot.png", path: ref, mimeType: "image/png", size: PNG.length }],
    true,
  );
  assert.ok(prepared[0].inlineData, "vision turns keep inlining the pixels");
  const content = appendPromptFallbackPaths("输入框按桌面版的布局位置来吧", prepared);
  assert.ok(content.startsWith("输入框按桌面版的布局位置来吧"), content);
  const reference = prepared[0].fallbackPath.replace(/\\/g, "/");
  assert.ok(content.replace(/\\/g, "/").includes(reference), content);
  assert.ok(
    prepared[0].fallbackPath.endsWith(ref.replace("/", "\\")) ||
      prepared[0].fallbackPath.endsWith(ref),
    prepared[0].fallbackPath,
  );
});

test("a text-only turn keeps the named scratch copy as the reference", async () => {
  const { dataRoot, ref } = storedScreenshot();
  const prepared = await preparePromptAttachments(
    dataRoot,
    "session-text-only",
    undefined,
    [{ kind: "image", name: "shot.png", path: ref, mimeType: "image/png", size: PNG.length }],
    false,
  );
  assert.equal(prepared[0].inlineData, undefined);
  assert.ok(prepared[0].fallbackPath.endsWith(".png"), prepared[0].fallbackPath);
  const content = appendPromptFallbackPaths("看图", prepared);
  const reference = prepared[0].fallbackPath.replace(/\\/g, "/");
  assert.ok(content.replace(/\\/g, "/").includes(reference), content);
});
