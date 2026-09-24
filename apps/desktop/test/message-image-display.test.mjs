import { readTranscriptSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [transcript, markdown, api, main, panel, protocol, hook] = await Promise.all([
  readTranscriptSource(),
  read("../src/components/Markdown.tsx"),
  read("../src/lib/api.ts"),
  readMainSource(),
  read("../../../packages/host-runtime/src/workspace-files.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/use-referenced-image-data-url.ts"),
]);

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

test("renderer hook loads referenced image data URLs with a scoped bounded cache", () => {
  assert.match(hook, /useReferencedImageDataUrl\(/);
  assert.match(hook, /dataUrlCache = new Map<string, string>\(\)/);
  assert.match(hook, /DATA_URL_CACHE_ENTRIES/);
  assert.match(hook, /DATA_URL_CACHE_MAX_BYTES/);
  assert.match(hook, /fsReadImageDataUrl\(key, mimeType\)/);
  assert.match(hook, /result\.kind === "image" && result\.dataUrl/);
  assert.match(hook, /\^https\?:/);
});

test("user image thumbnails open a downloadable lightbox instead of the work panel", () => {
  assert.match(transcript, /function MessageAttachmentImage\(/);
  assert.match(transcript, /useReferencedImageDataUrl\(attachment\.ref, attachment\.mimeType\)/);
  assert.match(transcript, /className="message-attachment-image"/);
  assert.match(
    transcript,
    /className="image-lightbox" role="dialog"/,
  );
  assert.match(transcript, /download=\{activeName\}/);
  assert.match(transcript, /className="image-lightbox-close" onClick=\{onClose\}/);
  assert.match(transcript, /collectImageGallery\(galleryId, fallback\)/);
  assert.match(transcript, /data-image-gallery=\{galleryId\}/);
  assert.match(transcript, /chat\.imagePreview\.previous/);
  assert.match(transcript, /chat\.imagePreview\.next/);
  assert.match(
    transcript,
    /attachment\.kind === "image" \?/,
  );
});

test("local markdown images render inline with a chip fallback", () => {
  assert.match(markdown, /useReferencedImageDataUrl\(isRemote \? null : localRef\)/);
  assert.match(markdown, /className="chat-image-local"/);
  assert.match(markdown, /className="chat-image-chip"/);
  assert.match(markdown, /attachmentRef/);
});

test("message lightbox escapes clipped ancestors and uses native modal focus management", async () => {
  const dialog = await read("../src/features/chat/transcript/shared.tsx");
  const lightbox = dialog.slice(dialog.indexOf("export function ImageLightbox("), dialog.indexOf("/** Plain user text:"));
  assert.match(dialog, /preview \? \(/);
  assert.match(dialog, /images=\{preview\.images\}/);
  assert.match(lightbox, /const entries = images\?\.length/);
  assert.match(lightbox, /return createPortal\([\s\S]*<dialog[\s\S]*<\/dialog>, document.body/);
  assert.match(lightbox, /useBlockingOverlay\(\)/);
  assert.match(lightbox, /dialog\.showModal\(\)/);
  assert.match(lightbox, /dialog\.close\(\)/);
  assert.match(lightbox, /previous\.isConnected[\s\S]*previous\.focus\(\{ preventScroll: true \}\)/);
  assert.match(lightbox, /onCancel=[\s\S]*event.preventDefault\(\); onClose\(\)/);
  assert.match(lightbox, /onKeyDown=[\s\S]*event.stopPropagation\(\)/);
  assert.match(lightbox, /event\.key === "ArrowLeft" \|\| event\.key === "ArrowRight"/);
  assert.match(lightbox, /className="image-lightbox-navigation"/);
  assert.match(lightbox, /imagePreview\.position/);
  assert.match(lightbox, /autoFocus className="image-lightbox-close"/);
  assert.match(lightbox, /image\.decode\(\)[\s\S]*image\.naturalWidth[\s\S]*image\.naturalHeight/);
  assert.match(lightbox, /role="status"/);
  assert.match(lightbox, /onLoad=[\s\S]*setStatus\("ready"\)/);
  assert.match(lightbox, /onError=[\s\S]*setStatus\("error"\)/);
  assert.doesNotMatch(lightbox, /fsRead|readFile/);
});

test("lightbox CSS reserves a toolbar and explicitly contains images within the viewport", async () => {
  const css = await read("../src/styles/messages.css");
  assert.match(css, /dialog\.image-lightbox\[open\]\s*\{[^}]*display:grid; place-items:center/);
  assert.match(css, /dialog\.image-lightbox::backdrop/);
  assert.match(css, /\.image-lightbox-toolbar\s*\{[^}]*flex:0 0 auto/);
  assert.match(css, /\.image-lightbox-navigation\s*\{[^}]*display:flex/);
  assert.match(css, /\.image-lightbox-position\s*\{[^}]*font-variant-numeric:tabular-nums/);
  assert.match(css, /\.image-lightbox-viewport\s*\{[^}]*min-height:0/);
  assert.match(css, /\.image-lightbox-viewport > img\.image-lightbox-image\s*\{[^}]*position:absolute; left:50%; top:50%;[^}]*max-width:none; max-height:none;[^}]*object-fit:contain/);
  assert.match(css, /\.image-lightbox-actions :focus-visible/);
});
