import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { THEME_ASSET_MAX_BYTES } from "@asterdesk/plugin-sdk";

/** Reject mislabeled SVG/HTML before any bytes enter the capture renderer. */
export function themeRasterMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString("ascii",0,6))) return "image/gif";
  if (bytes.length >= 12 && bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP") return "image/webp";
  return undefined;
}

/** Preview has its own raster whitelist; live theme assets remain unchanged. */
function normalizePreviewAssetPath(target: string): string | null {
  let path = target.trim();
  if (/^file:/i.test(path)) {
    try { path = fileURLToPath(path); } catch { return null; }
  }
  path = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || /[\x00-\x1f]/.test(path) || (path.includes(":") && !/^[a-z]:\//i.test(path))) return null;
  const segments = isAbsolute(path) ? path.split("/").filter(Boolean) : path.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) return null;
  return /\.(png|jpe?g|gif|webp)$/i.test(path) ? path : null;
}

/** A registry URL is not permission to return a picked file's pixels. Snapshot
 * only raster files canonically inside the package or this plugin's private data. */
export function previewAssetResolver(roots: readonly string[]) {
  let total = 0;
  const cache = new Map<string, string>();
  return (target: string): string | null => {
    const normalized = normalizePreviewAssetPath(target);
    if (!normalized) return null;
    const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" } as Record<string, string>)[extname(normalized).toLowerCase()];
    if (!mime || normalized.split(/[\\/]/).some(p => p.toLowerCase() === "node_modules")) return null;
    let fd: number | undefined;
    try {
      const canonicalRoots = roots.flatMap(root => { try { return [realpathSync(root)]; } catch { return []; } });
      const file = realpathSync(isAbsolute(normalized) ? normalized : resolve(roots[0], normalized));
      if (!canonicalRoots.some(root => {
        const path = relative(root, file);
        return path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
      })) return null;
      if (cache.has(file)) return cache.get(file)!;
      const before = statSync(file, { bigint: true });
      if (!before.isFile() || before.size > BigInt(THEME_ASSET_MAX_BYTES - total)) return null;
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || realpathSync(file) !== file) return null;
      const bytes = Buffer.alloc(Number(opened.size) + 1);
      let count = 0;
      while (count < bytes.length) {
        const read = readSync(fd, bytes, count, bytes.length - count, count);
        if (!read) break;
        count += read;
      }
      const after = fstatSync(fd, { bigint: true });
      if (count !== Number(opened.size) || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return null;
      if (themeRasterMime(bytes.subarray(0,count)) !== mime) return null;
      total += count;
      const url = `data:${mime};base64,${bytes.subarray(0, count).toString("base64")}`;
      cache.set(file, url);
      return url;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}
