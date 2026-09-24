import { api } from "./api";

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

/**
 * Copy an image through Electron's native clipboard first. Chromium's
 * navigator.clipboard.write() is unreliable for image MIME types in the
 * desktop renderer (especially WebP/JPEG on Windows), while the native
 * clipboard converts the decoded PNG to the platform format.
 */
export async function copyImageBlobToClipboard(blob: Blob): Promise<void> {
  let clipboardBlob = blob;
  try {
    clipboardBlob = await normalizeClipboardImage(blob);
  } catch {
    // Keep the original bytes as a last-resort path for formats the renderer
    // cannot decode even though Electron may still be able to handle them.
  }
  const bytes = new Uint8Array(await clipboardBlob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const mimeType = clipboardBlob.type || "image/png";
  const base64 = btoa(binary);
  const dataUrl = `data:${mimeType};base64,${base64}`;
  try {
    await api.writeClipboardImage(dataUrl);
    return;
  } catch {
    // Older packaged builds accepted raw base64 rather than a data URL.
    try {
      await api.writeClipboardImage(base64);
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
