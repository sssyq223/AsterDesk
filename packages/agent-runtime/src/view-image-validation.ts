import { extname } from "node:path";

type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

const formats: Readonly<Record<string, ImageMimeType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const SUPPORTED_ONLY =
  "ViewImage supports PNG, JPEG, WebP and GIF files only. Use BrowserPreview for HTML, or render the document to a supported image first.";

function detectImageSignature(bytes: Buffer): ImageMimeType | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) {
    return "image/gif";
  }
  return undefined;
}

function isStoredAttachmentPath(path: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.at(-2) === "attachments" && /^[0-9a-f]{64}$/.test(parts.at(-1) ?? "");
}

/** Never label arbitrary file bytes as an image in the model context. */
export function validateViewImage(path: string, bytes: Buffer): ImageMimeType {
  const extension = extname(path).toLowerCase();
  const detected = detectImageSignature(bytes);
  if (!extension && isStoredAttachmentPath(path)) {
    // User screenshots are stored content-addressed under
    // attachments/<sha256> with no extension; their bytes are authoritative.
    if (!detected) throw new Error(SUPPORTED_ONLY);
    return detected;
  }
  const expected = Object.hasOwn(formats, extension) ? formats[extension] : undefined;
  if (!expected) throw new Error(SUPPORTED_ONLY);
  if (detected !== expected) {
    throw new Error(
      "ViewImage file signature does not match its " + extension + " extension; supply a real PNG, JPEG, WebP or GIF image, not a renamed document.",
    );
  }
  return detected;
}
