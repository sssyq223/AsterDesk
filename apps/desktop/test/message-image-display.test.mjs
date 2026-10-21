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
  assert.match(
    transcript,
    /className="image-lightbox" role="dialog"/,
  );
  assert.match(transcript, /className="image-lightbox-name"\>{activeName}<\/span>/);
  assert.match(transcript, /copyImageElementToClipboard/);
  assert.match(transcript, /imageRef\.current/);
  assert.match(transcript, /id: "download-image"/);
  assert.match(transcript, /downloadImageDataUrl\(activeDataUrl, activeName\)/);
  assert.doesNotMatch(transcript, /className="image-lightbox-copy"/);
  assert.doesNotMatch(transcript, /className="image-lightbox-download"/);
  assert.match(transcript, /onSelect: \(\) => \{ void copyImage\(\); \}/);
  assert.match(transcript, /className="image-lightbox-close" onClick=\{onClose\}/);
  assert.match(transcript, /collectImageGallery\(galleryId, fallback\)/);
  assert.match(transcript, /data-image-gallery=\{galleryId\}/);
  assert.match(transcript, /chat\.imagePreview\.previous/);
  assert.match(transcript, /chat\.imagePreview\.next/);
  assert.match(
    transcript,
    /attachment\.kind === "image" \?/,
  );
  assert.match(messageRow, /key=\{`\$\{message\.id\}:attachment:\$\{attachmentIndex\}`\}/);
});

test("composer image preview copies the decoded image instead of only its preview URL", () => {
  assert.match(composerPreview, /copyImageElementToClipboard/);
  assert.match(composerPreview, /imageRef\.current/);
  assert.match(composerPreview, /copyImageBlobToClipboard\(await response\.blob\(\)\)/);
  assert.match(composerPreview, /id: "download-image"/);
  assert.match(composerPreview, /downloadImageDataUrl\(src, reference\.name\)/);
  assert.match(composerPreview, /composer-image-preview-navigation/);
  assert.match(composerPreview, /composer-image-preview-nav-previous/);
  assert.match(composerPreview, /composer-image-preview-nav-next/);
  assert.doesNotMatch(composerPreview, /composer-image-preview-controls/);
  assert.match(composerPreview, /window\.addEventListener\("pointerdown", onOutsidePointerDown, true\)/);
  assert.match(composerPreview, /event\.clientX < rect\.left[\s\S]*?event\.clientY > rect\.bottom/);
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
  assert.match(lightbox, /return createPortal\([\s\S]*<dialog[\s\S]*<\/dialog>[\s\S]*document.body/);
  assert.match(lightbox, /useBlockingOverlay\(\)/);
  assert.match(lightbox, /dialog\.showModal\(\)/);
  assert.match(lightbox, /dialog\.close\(\)/);
  assert.match(lightbox, /previous\.isConnected[\s\S]*previous\.focus\(\{ preventScroll: true \}\)/);
  assert.match(lightbox, /onCancel=[\s\S]*event.preventDefault\(\); onClose\(\)/);
  assert.match(lightbox, /onKeyDown=[\s\S]*event.stopPropagation\(\)/);
  assert.match(lightbox, /event\.key === "ArrowLeft" \|\| event\.key === "ArrowRight"/);
  assert.match(lightbox, /className="image-lightbox-navigation"/);
  assert.match(lightbox, /image-lightbox-nav-side image-lightbox-nav-previous/);
  assert.match(lightbox, /image-lightbox-nav-side image-lightbox-nav-next/);
  assert.match(lightbox, /window\.addEventListener\("pointerdown", onOutsidePointerDown, true\)/);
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
  assert.match(css, /dialog\.image-lightbox\s*\{[^}]*width:min\(78vw, 960px\); height:min\(78dvh, 720px\)/);
  assert.match(css, /dialog\.image-lightbox\s*\{[^}]*border-radius:16px/);
  assert.match(css, /\.image-lightbox-toolbar\s*\{[^}]*flex:0 0 auto/);
  assert.match(css, /\.image-lightbox-navigation\s*\{[^}]*position:absolute; inset:0;[^}]*display:flex;[^}]*align-items:center;[^}]*justify-content:space-between/);
  assert.match(css, /\.image-lightbox-nav-side\s*\{[^}]*position:static;[^}]*pointer-events:auto/);
  assert.match(css, /\.image-lightbox-position\s*\{[^}]*font-variant-numeric:tabular-nums/);
  assert.match(css, /\.image-lightbox-viewport\s*\{[^}]*min-height:0/);
  assert.match(css, /\.image-lightbox-viewport > img\.image-lightbox-image\s*\{[^}]*position:absolute; left:50%; top:50%;[^}]*max-width:none; max-height:none;[^}]*object-fit:contain/);
  assert.match(css, /\.image-lightbox-actions :focus-visible/);
});

test("message image refs reserve the final thumbnail box while loading", async () => {
  const css = await read("../src/styles/messages.css");
  assert.match(css, /\.message-attachment-image-slot\s*\{[^}]*width: 148px;[^}]*height: 108px;/);
  assert.match(css, /\.message-attachment-image\.is-loading\s*\{[^}]*width: 148px;[^}]*height: 108px;/);
  assert.match(css, /\.message-attachment-image img\s*\{[^}]*width: auto;[^}]*height: auto;/);
  assert.match(css, /max-width: 160px;[^}]*max-height: 160px/);
  assert.match(await readTranscriptSource(), /fitMessageThumbnail\(intrinsicSize\.width, intrinsicSize\.height\)/);
});
