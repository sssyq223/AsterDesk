/**
 * Read a site's icon in the main process and inline it.
 *
 * Kept separate from `favicon-data.ts` so the byte/type decisions stay free of
 * an `electron` import and can be tested directly. This file owns the network
 * call: the main process is not subject to the plugin view's egress allowlist,
 * which is the whole reason the icon has to be read here.
 */

import { net } from "electron";

import {
  faviconDataUrl,
  isRemoteFavicon,
  MAX_FAVICON_BYTES,
} from "./favicon-data";

/** Icons are small and local to the page; a slow one is not worth waiting for. */
const FAVICON_TIMEOUT_MS = 4000;

/**
 * Inline a remote favicon as a `data:` URL.
 *
 * Returns `undefined` for anything that is not a remote HTTP(S) URL, does not
 * load, is larger than the cap, or is not a recognised image. Callers keep
 * their current value in that case, so a failure costs nothing but the initial
 * placeholder that is already showing.
 */
export async function inlineFavicon(
  value: string,
  timeoutMs = FAVICON_TIMEOUT_MS,
): Promise<string | undefined> {
  if (!isRemoteFavicon(value)) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const response = await net.fetch(value, {
      signal: controller.signal,
      redirect: "follow",
    });
    if (!response.ok) return undefined;
    // Refuse an oversized icon before buffering it.
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_FAVICON_BYTES) {
      return undefined;
    }
    return faviconDataUrl(new Uint8Array(await response.arrayBuffer()));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
