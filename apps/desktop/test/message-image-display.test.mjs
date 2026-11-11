import { loadStyles } from "./helpers/styles.mjs";
import { readTranscriptSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [transcript, messageRow, markdown, api, main, panel, protocol, hook] = await Promise.all([
  readTranscriptSource(),
  read("../src/features/chat/transcript/MessageRow.tsx"),
  read("../src/components/Markdown.tsx"),
  read("../src/lib/api.ts"),
  readMainSource(),
  read("../../../packages/host-runtime/src/workspace-files.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/use-referenced-image-data-url.ts"),
]);
const composerPreview = await read("../src/features/chat/composer/ComposerImagePreview.tsx");
const preview = await read("../src/components/ImagePreviewDialog.tsx");
const lightbox = await read("../src/components/ImageLightbox.tsx");

test("in-chat image display has a contained renderer-to-main bridge", () => {
  assert.match(protocol, /fsReadImageDataUrl: "asterdesk\/fs\/readImageDataUrl"/);
  assert.match(api, /fsReadImageDataUrl: \(ref: string, mimeType\?: string\)/);
  assert.match(main, /IPC\.invoke\.fsReadImageDataUrl/);
  assert.match(main, /readOpenableImage\(/);
  assert.match(panel, /export async function readOpenableImage\(/);
  assert.match(panel, /isAttachmentBlobRef/);
  assert.match(panel, /ALLOWED_IMAGE_MIME/);
  assert.match(panel, /MAX_IMAGE_BYTES/);
  assert.doesNotMatch(panel, /info\.isFile\(\) \? trimmed : null/);
});

test("renderer hook loads referenced image data URLs with a scoped bounded cache", async () => {
  assert.match(hook, /useReferencedImageDataUrl\(/);
  assert.match(hook, /cachedReferencedImage/);
  assert.match(hook, /loadReferencedImage/);
  assert.match(hook, /https\?:\|data:\|blob:/);
  const cache = await read("../src/lib/referenced-image-cache.ts");
  assert.match(cache, /const MAX_BYTES = 40 \* 1024 \* 1024/);
  assert.match(cache, /const LIMIT = 50/);
  assert.match(cache, /referencedImageKey/);
  assert.match(cache, /api\.fsReadImageDataUrl/);
  assert.match(cache, /attachments\/\$\{hex\}/);

});

test("user image thumbnails open a downloadable lightbox instead of the work panel", () => {
  assert.match(transcript, /function MessageAttachmentImage\(/);
  assert.match(transcript, /useReferencedImageDataUrl\(attachment\.ref, attachment\.mimeType\)/);
  assert.match(transcript, /className="message-attachment-image-slot"/);
  assert.match(transcript, /aria-busy="true"/);
  assert.match(transcript, /className="message-attachment-image"/);
  assert.match(transcript, /<ImageLightbox/);
  assert.match(lightbox, /<ImagePreviewDialog/);
  assert.match(transcript, /collectImageGallery\(galleryId, fallback\)/);
  assert.match(transcript, /data-image-gallery=\{galleryId\}/);
  assert.match(preview, /chat\.imagePreview\.previous/);
  assert.match(preview, /chat\.imagePreview\.next/);
  assert.match(
    transcript,
    /attachment\.kind === "image" \?/,
  );
  assert.match(messageRow, /key=\{`\$\{message\.id\}:attachment:\$\{attachmentIndex\}`\}/);
});

test("draft and sent previews share the modal, clipboard actions and gallery controls", () => {
  assert.match(composerPreview, /<ImagePreviewDialog/);
  assert.match(lightbox, /<ImagePreviewDialog/);
  assert.doesNotMatch(composerPreview + lightbox, /<dialog|onContextMenu|createPortal/);
  assert.match(preview, /copyImageElementToClipboard/);
  assert.match(preview, /copyImageBlobToClipboard\(await response\.blob\(\)\)/);
  assert.match(preview, /downloadImageDataUrl\(src, reference\.name\)/);
  assert.match(preview, /image-preview-nav-previous/);
  assert.match(preview, /image-preview-nav-next/);
  assert.match(preview, /useImagePreviewPan/);
  assert.match(preview, /event\.ctrlKey \|\| event\.metaKey/);
});

test("local markdown images render inline with a chip fallback", () => {
  assert.match(markdown, /useReferencedImageDataUrl\(isRemote \? null : localRef\)/);
  assert.match(markdown, /className="chat-image-local"/);
  assert.match(markdown, /className="chat-image-chip"/);
  assert.match(markdown, /attachmentRef/);
});

test("shared preview keeps native modal focus and image loading boundaries", () => {
  assert.match(preview, /return createPortal\([\s\S]*<dialog[\s\S]*document.body/);
  assert.match(preview, /useBlockingOverlay\(\)/);
  assert.match(preview, /dialog\.showModal\(\)/);
  assert.match(preview, /dialog\.close\(\); preview\.restoreFocus\(\)/);
  assert.match(lightbox, /previous\.isConnected[\s\S]*previous\.focus\(\{ preventScroll: true \}\)/);
  assert.match(preview, /onCancel=[\s\S]*event.preventDefault\(\); onClose\(\)/);
  assert.match(preview, /onKeyDown=[\s\S]*event.stopPropagation\(\)/);
  assert.match(preview, /window\.addEventListener\("pointerdown", onOutsidePointerDown, true\)/);
  assert.match(preview, /image\.decode\(\)/);
  assert.match(preview, /portalTarget=\{dialogRef\.current\}/);
  assert.doesNotMatch(preview, /fsRead|readFile/);
});

test("one preview stylesheet sizes the modal and scopes controls away from menu items", async () => {
  const css = await read("../src/styles/image-preview.css");
  assert.match(css, /width: min\(78vw, 960px\)/);
  assert.match(css, /height: min\(78dvh, 720px\)/);
  assert.match(css, /\.image-preview-viewport[\s\S]*min-height: 0/);
  assert.match(css, /\.image-preview \.image-preview-button:hover:not\(:disabled\)/);
  assert.doesNotMatch(css, /\.image-preview button/);
  assert.doesNotMatch(await read("../../../packages/chat-ui/src/messages.css"), /image-lightbox/);
});

test("message image refs reserve the final thumbnail box while loading", async () => {
  const css = await loadStyles();
  assert.match(css, /\.message-attachment-image-slot\s*\{[^}]*width: 148px;[^}]*height: 108px;/);
  assert.match(css, /\.message-attachment-image\.is-loading\s*\{[^}]*width: 148px;[^}]*height: 108px;/);
  assert.match(css, /\.message-attachment-image img\s*\{[^}]*width: auto;[^}]*height: auto;/);
  assert.match(css, /max-width: 160px;[^}]*max-height: 160px/);
  assert.match(await readTranscriptSource(), /fitMessageThumbnail\(intrinsicSize\.width, intrinsicSize\.height\)/);
});
