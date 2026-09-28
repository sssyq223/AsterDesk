import { api } from "./api";
export const ASTERDESK_COMBINED_CLIPBOARD_MARKER = "data-asterdesk-clipboard=\"message-image\"";

function combinedClipboardHtml(text: string, imageDataUrl: string): string {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return `<meta ${ASTERDESK_COMBINED_CLIPBOARD_MARKER}><p>${escaped.replaceAll("\n", "<br>")}</p><img src="${imageDataUrl}" alt="" />`;
}

async function normalizeClipboardImage(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return blob;
  }

  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image clipboard canvas is unavailable");
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) => {
          if (png) resolve(png);
          else reject(new Error("Image clipboard PNG conversion failed"));
        },
        "image/png",
      );
    });
  } finally {
    bitmap.close();
  }
}

async function imageElementToPngBlob(image: HTMLImageElement): Promise<Blob> {
  if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
    await new Promise<void>((resolve, reject) => {
      const onLoad = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error("Image failed to load for clipboard copy")); };
      const cleanup = () => {
        image.removeEventListener("load", onLoad);
        image.removeEventListener("error", onError);
      };
      image.addEventListener("load", onLoad, { once: true });
      image.addEventListener("error", onError, { once: true });
    });
  }
  if (typeof document === "undefined" || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
    throw new Error("Image clipboard canvas is unavailable");
  }
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Image clipboard canvas is unavailable");
  context.drawImage(image, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (png) => {
        if (png) resolve(png);
        else reject(new Error("Image clipboard PNG conversion failed"));
      },
      "image/png",
    );
  });
}

async function blobToDataUrl(blob: Blob): Promise<{ dataUrl: string; base64: string; mimeType: string; blob: Blob }> {
  let clipboardBlob = blob;
  try {
    clipboardBlob = await normalizeClipboardImage(blob);
  } catch {
    // Keep the original bytes as a last-resort path for formats Electron can decode.
  }
  const bytes = new Uint8Array(await clipboardBlob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const mimeType = clipboardBlob.type || "image/png";
  const base64 = btoa(binary);
  const dataUrl = `data:${mimeType};base64,${base64}`;
  return {
    dataUrl,
    base64,
    mimeType,
    blob: clipboardBlob,
  };
}

/**
 * Read the image that is already displayed in the lightbox instead of
 * fetching its preview URL again. Preview URLs can be data URLs backed by a
 * short-lived renderer cache and are not consistently fetchable in Electron.
 * Drawing the loaded image onto a canvas also gives the native clipboard path
 * a predictable PNG payload for WebP/JPEG attachments.
 */
export async function copyImageElementToClipboard(
  image: HTMLImageElement,
): Promise<void> {
  await copyImageBlobToClipboard(await imageElementToPngBlob(image));
}

export async function copyTextAndImageDataUrlToClipboard(
  text: string,
  dataUrl: string,
): Promise<void> {
  const response = await fetch(dataUrl);
  if (!response.ok) throw new Error(`Image preview request failed: ${response.status}`);
  const blob = await response.blob();
  const { dataUrl: normalizedDataUrl, mimeType, blob: clipboardBlob } = await blobToDataUrl(blob);
  try {
    await api.writeClipboardImage(
      normalizedDataUrl,
      text,
      combinedClipboardHtml(text, normalizedDataUrl),
    );
    return;
  } catch {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw new Error("Combined clipboard is unavailable");
    }
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([combinedClipboardHtml(text, normalizedDataUrl)], { type: "text/html" }),
        [mimeType]: clipboardBlob,
      }),
    ]);
  }
}

export async function copyTextAndImageToClipboard(
  text: string,
  image: HTMLImageElement,
): Promise<void> {
  const { dataUrl, mimeType, blob } = await blobToDataUrl(await imageElementToPngBlob(image));
  try {
    await api.writeClipboardImage(dataUrl, text, combinedClipboardHtml(text, dataUrl));
    return;
  } catch {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw new Error("Combined clipboard is unavailable");
    }
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([combinedClipboardHtml(text, dataUrl)], { type: "text/html" }),
        [mimeType]: blob,
      }),
    ]);
  }
}

export function downloadImageDataUrl(dataUrl: string, name: string): void {
  if (typeof document === "undefined") throw new Error("Image download is unavailable");
  const anchor = document.createElement("a");
  anchor.href = dataUrl;
  anchor.download = name || "image";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/**
 * Copy an image through Electron's native clipboard first. Chromium's
 * navigator.clipboard.write() is unreliable for image MIME types in the
 * desktop renderer (especially WebP/JPEG on Windows), while the native
 * clipboard converts the decoded PNG to the platform format.
 */
export async function copyImageBlobToClipboard(blob: Blob): Promise<void> {
  const { dataUrl, base64, mimeType, blob: clipboardBlob } = await blobToDataUrl(blob);
  try {
    const result = await api.writeClipboardImage(dataUrl);
    if (result?.ok === false) throw new Error("Native image clipboard write failed");
    return;
  } catch {
    // Older packaged builds accepted raw base64 rather than a data URL.
    try {
      const result = await api.writeClipboardImage(base64);
      if (result?.ok === false) throw new Error("Native image clipboard write failed");
      return;
    } catch {
      // Keep a browser fallback for previews running outside the Electron
      // preload bridge and for older packages without the IPC route.
    }
  }

  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("Image clipboard is unavailable");
  }
  await navigator.clipboard.write([
    new ClipboardItem({ [mimeType]: clipboardBlob }),
  ]);
}
