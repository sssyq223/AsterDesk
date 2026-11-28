import assert from "node:assert/strict";
import test from "node:test";
import { detachImageTokens } from "../src/features/chat/composer/image-attachments.ts";
import { readFileSync } from "node:fs";

import ts from "typescript";
const image = { id: "image", sessionId: "a", path: "/scratch/a.png", name: "a.png", kind: "image", token: "\ue001" };
const file = { id: "file", sessionId: "a", path: "/scratch/a.txt", name: "a.txt", kind: "file", token: "\ue002" };

test("restored inline images retain identity and paths while text and file chips retain order", () => {
  const result = detachImageTokens(`before ${image.token}${file.token} after`, [image, file], 9);
  assert.equal(result.text, `before ${file.token} after`);
  assert.equal(result.caret, 8);
  const { token, ...detachedImage } = image;
  assert.deepEqual(result.references, [detachedImage, file]);
  assert.equal(image.token, "\ue001");
});

test("image-only drafts keep metadata and a valid empty-text caret", () => {
  const result = detachImageTokens(image.token, [image], 1);
  assert.equal(result.text, "");
  assert.equal(result.caret, 0);
  assert.equal(result.references[0].path, image.path);
  assert.equal(result.references[0].token, undefined);
});

test("MIME image references detach without changing earlier text or repeated normalization", () => {
  const result = detachImageTokens(`abc${image.token}def${image.token}`, [{ ...image, kind: "file", mimeType: "IMAGE/PNG" }], 2);
  assert.equal(result.text, "abcdef");
  assert.equal(result.caret, 2);
  assert.deepEqual(detachImageTokens(result.text, result.references, result.caret), result);
});

test("draft images have one preview owner, not a second status preview strip", () => {
  const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");
  const status = readFileSync(new URL("../src/features/chat/composer/ComposerStatus.tsx", import.meta.url), "utf8");
  assert.equal((composer.match(/<ComposerImageAttachments\b/g) ?? []).length, 1);
  assert.doesNotMatch(status, /ComposerImagePreview|composer-image-previews|useReferencedImageDataUrl/);
});

test("composer thumbnail copy uses the loaded image before refetching its preview URL", () => {
  const attachments = readFileSync(new URL("../src/features/chat/composer/ComposerImageAttachments.tsx", import.meta.url), "utf8");
  assert.match(attachments, /copyImageElementToClipboard/);
  assert.match(attachments, /querySelector\("img"\)/);
  assert.match(attachments, /copyImageBlobToClipboard\(await response\.blob\(\)\)/);
});

test("the only attachment strip is a shell child above the editor and below the queue", () => {
  const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");
  const tree = ts.createSourceFile("Composer.tsx", composer, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const elements = [];
  const visit = (node) => {
    if (ts.isJsxSelfClosingElement(node)) elements.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const find = (name) => elements.filter((node) => node.tagName.getText(tree) === name);
  assert.equal(find("ComposerImageAttachments").length, 1);
  const [attachments] = find("ComposerImageAttachments");
  const [input] = find("ComposerInput");
  const [status] = find("ComposerStatus");
  const shell = attachments.parent;
  assert.ok(ts.isJsxElement(shell));
  assert.match(shell.openingElement.getText(tree), /className=\{`composer-shell/);
  assert.equal(input.parent, shell, "attachments must be outside contenteditable, beside ComposerInput");
  assert.ok(attachments.end < input.pos);
  assert.ok(status.end < shell.pos, "queue must precede the shell and its attachments");
  assert.match(attachments.getText(tree), /controller=\{draft.imagePreview\} onRemove=\{draft.removeImage\} disabled=\{attachmentControlsBlocked\}/);
  assert.doesNotMatch(status.getText(tree), /activeFileReferences/);
});

test("in-shell thumbnails wrap and scroll in compact viewports while dock height tracks the whole shell", () => {
  const css = readFileSync(new URL("../src/styles/composer-image-preview.css", import.meta.url), "utf8");
  const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");
  const strip = css.match(/\.composer-image-attachments\s*\{([^}]+)\}/)?.[1];
  assert.ok(strip);
  assert.match(strip, /flex-wrap:\s*wrap/);
  assert.match(strip, /padding:\s*12px 12px 6px/);
  assert.match(strip, /max-height:\s*min\(212px, 30dvh\)/);
  assert.match(strip, /overflow-y:\s*auto/);
  const dockHeight = readFileSync(new URL("../src/lib/composer-dock-height.ts", import.meta.url), "utf8");
  // The composer is the only publisher of the dock reserve, and it publishes
  // from the layout effect that runs after the draft restore and the editor
  // autosize of this same commit, so the value is this session's final height.
  assert.match(composer, /const el = dockRef\.current;[\s\S]*?const publish = \(\) => \{\s*publishComposerDockHeight\(activeSessionId, el\.getBoundingClientRect\(\)\.height\);\s*\};[\s\S]*?new ResizeObserver\(publish\)[\s\S]*?ro\.observe\(el\)/);
  // The autosize effect must run in every commit that publishes.
  assert.match(composer, /\}, \[value, variant, assistant, activeSessionId\]\);/);
  // The dock height is one document property; a shared publisher owns the write.
  assert.match(dockHeight, /setProperty\(\s*"--composer-dock-height"/);
});

test("legacy thumbnail CSS cannot match the body-portaled preview dialog", () => {
  const css = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");
  const preview = readFileSync(new URL("../src/styles/image-preview.css", import.meta.url), "utf8");
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(withoutComments, /(?:^|\})\s*\.composer-image-preview(?:\s+img)?\s*\{/);
  assert.match(css, /\.composer-image-previews\s*>\s*\.composer-image-preview\s*\{[^}]*width:\s*72px/);
  assert.match(css, /\.composer-image-previews\s*>\s*\.composer-image-preview\s+img\s*\{/);
  assert.match(preview, /\.image-preview\s*\{[^}]*position:\s*fixed;[^}]*width:\s*min\(78vw, 960px\);[^}]*height:\s*min\(78dvh, 720px\);/);
});
