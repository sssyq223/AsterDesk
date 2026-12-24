/**
 * File name for a session-scratch copy of a stored attachment.
 *
 * The hash suffix goes before the extension so the copy keeps a real extension:
 * image tools dispatch on the extension, and `shot.png-1a2b3c` used to be read
 * as an unsupported format instead of a PNG.
 */
export function replayedAttachmentFileName(name: string, suffix: string): string {
  const safeName = name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const dot = safeName.lastIndexOf(".");
  if (dot <= 0 || dot === safeName.length - 1) return `${safeName}-${suffix}`;
  return `${safeName.slice(0, dot)}-${suffix}${safeName.slice(dot)}`;
}
