import { readFile } from "node:fs/promises";
import { parsePkg } from "./pkg-read.mjs";

/** Read the PKGV index before handing a scene to the bundled WebWallGL page. */
export async function inspectScenePkg(filePath) {
  const bytes = new Uint8Array(await readFile(filePath));
  const entries = parsePkg(bytes);
  const hasManifest = entries.some((entry) => /(^|\/)scene\.json$/i.test(entry.path));
  return {
    bytes: bytes.byteLength,
    entryCount: entries.length,
    hasManifest,
    webWallGl: true,
  };
}
