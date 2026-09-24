import type { ComposerPasteFile } from "@asterdesk/shared";

/** Capture the event's File, never re-read the global clipboard after an await. */
export async function readComposerPasteFile(file: Pick<File, "name" | "type" | "arrayBuffer">): Promise<ComposerPasteFile> {
  const data = await file.arrayBuffer();
  const image = /^image\//i.test(file.type) || /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp|svg)$/i.test(file.name);
  if (image && data.byteLength === 0) throw new Error("CLIPBOARD_IMAGE_EMPTY");
  return { name: file.name || undefined, mimeType: file.type || undefined, data };
}
