import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";

/**
 * Module-level cache so revisiting the same message does not re-read the
 * file. The key includes the workspace root so a relative path in one
 * project cannot show another project's file.
 */
const dataUrlCache = new Map<string, string>();
const DATA_URL_CACHE_ENTRIES = 50;
const DATA_URL_CACHE_MAX_BYTES = 40 * 1024 * 1024;
let dataUrlCacheBytes = 0;

function rememberContentAddressedAlias(workspaceRoot: string | null, dataUrl: string) {
  // Prompt ingestion stores images as attachments/<sha256>. The optimistic
  // row starts with the source path, so remember the content-addressed alias
  // while the first read is already in memory. This avoids a second IPC read
  // when the durable user-message echo swaps the ref.
  if (!globalThis.crypto?.subtle || typeof fetch !== "function") return;
  void fetch(dataUrl)
    .then((response) => response.arrayBuffer())
    .then((bytes) => globalThis.crypto.subtle.digest("SHA-256", bytes))
    .then((digest) => {
      const hash = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      rememberDataUrl(
        cacheKey(workspaceRoot, `attachments/${hash}`),
        dataUrl,
      );
    })
    .catch(() => undefined);
}

function cacheKey(workspaceRoot: string | null, ref: string): string {
  return `${workspaceRoot ?? ""}\u0000${ref}`;
}

function rememberDataUrl(key: string, dataUrl: string) {
  const existing = dataUrlCache.get(key);
  if (existing !== undefined) {
    dataUrlCacheBytes -= existing.length;
    dataUrlCache.delete(key);
  }
  dataUrlCacheBytes += dataUrl.length;
  dataUrlCache.set(key, dataUrl);
  while (
    dataUrlCache.size > DATA_URL_CACHE_ENTRIES ||
    dataUrlCacheBytes > DATA_URL_CACHE_MAX_BYTES
  ) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest === undefined) break;
    const value = dataUrlCache.get(oldest);
    if (value !== undefined) dataUrlCacheBytes -= value.length;
    dataUrlCache.delete(oldest);
  }
}

/**
 * Load a contained image ref into a bounded data URL. Host containment
 * (workspace, scratch, attachments) is the gate; failures resolve to null.
 */
export function useReferencedImageDataUrl(
  ref: string | null | undefined,
  mimeType?: string,
): string | null {
  const workspaceRoot = useAppStore((s) => s.workspace?.path ?? null);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const dataUrlRef = useRef<string | null>(null);
  useEffect(() => {
    const key = typeof ref === "string" ? ref.trim() : "";
    if (!key || /^https?:/i.test(key) || /^data:/i.test(key) || /^blob:/i.test(key)) {
      dataUrlRef.current = null;
      setDataUrl(null);
      return;
    }
    const cacheKeyForRef = cacheKey(workspaceRoot, key);
    const cached = dataUrlCache.get(cacheKeyForRef);
    if (cached !== undefined) {
      dataUrlRef.current = cached;
      setDataUrl(cached);
      return;
    }
    let current = true;
    // Keep the already painted bitmap while the durable echo changes only the
    // file ref. The thumbnail box is fixed, so this prevents a fallback chip
    // from flashing in between the two equivalent reads.
    if (!dataUrlRef.current) setDataUrl(null);
    void api
      .fsReadImageDataUrl(key, mimeType)
      .then((result) => {
        const next = result.kind === "image" && result.dataUrl ? result.dataUrl : null;
        if (next) {
          rememberDataUrl(cacheKeyForRef, next);
          rememberContentAddressedAlias(workspaceRoot, next);
        }
        if (current) {
          dataUrlRef.current = next;
          setDataUrl(next);
        }
      })
      .catch(() => {
        if (current && !dataUrlRef.current) setDataUrl(null);
      });
    return () => {
      current = false;
    };
  }, [ref, mimeType, workspaceRoot]);
  return dataUrl;
}
