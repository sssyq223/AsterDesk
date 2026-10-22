import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// A pasted image is previewed from an in-memory blob immediately, then swapped
// for a reference pointing at the saved scratch file once the secure IPC write
// lands. That swap must not change the image's identity: a new id tears the
// thumbnail down and redecodes it from disk, which is the flicker plus the IME
// stall the user hits while typing during the paste.
//
// These assertions read the source instead of executing it: the factory lives in
// a module that reaches into sibling modules at import time, and the behaviour
// under test is exactly the shape of the call, not a computed value.

const editorSource = readFileSync(
  new URL("../src/features/chat/composer/editor.ts", import.meta.url),
  "utf8",
);
const attachmentsSource = readFileSync(
  new URL("../src/features/chat/composer/hooks/useComposerAttachments.ts", import.meta.url),
  "utf8",
);

test("a reference can adopt the identity of the one it replaces", () => {
  // Without this the optimistic chip and the persisted chip are two different
  // images to React, so the thumbnail remounts and decodes again.
  assert.match(editorSource, /id\?: string;/);
  assert.match(editorSource, /id: metadata\?\.id \?\? `composer-file-\$\{composerFileReferenceSequence\}`/);
});

test("a genuinely new reference still gets a unique identity", () => {
  // The sequence fallback has to stay, or every new paste would share an id.
  assert.match(editorSource, /composerFileReferenceSequence \+= 1;/);
  assert.match(editorSource, /composer-file-\$\{composerFileReferenceSequence\}/);
});

test("the paste swap forwards the optimistic id and blob preview", () => {
  // Guards the wiring, not just the helper: if this call site stops forwarding
  // the id, the factory above is never asked to reuse anything and the thumbnail
  // regresses to a second decode from disk.
  assert.match(attachmentsSource, /\.\.\.\(immediate \? \{ id: immediate\.reference\.id \} : \{\}\)/);
  assert.match(attachmentsSource, /previewUrl: immediate\.reference\.previewUrl/);
});

test("replacement call sites pass the previous reference as metadata", () => {
  // `createFileReference(path, name, session, reference)` is what lets an
  // existing reference keep its id; a bare three-argument call would mint a new
  // one and reintroduce the remount.
  const replacements = attachmentsSource.match(/createFileReference\([^)]*reference\)/g) ?? [];
  assert.ok(replacements.length >= 1, "expected at least one identity-preserving replacement");
});
