import { api } from "./api";

export type ImageSize = { width: number; height: number };
type ImageResource = { dataUrl: string; size: ImageSize | null };
const resources = new Map<string, ImageResource>();
const pending = new Map<string, Promise<ImageResource | null>>();
const sizes = new Map<string, ImageSize>();
const LIMIT = 50;
const MAX_BYTES = 40 * 1024 * 1024;

/** Count distinct strings once, including dimensions-only entries. */
function trimImages() {
  const urls = new Set([...Array.from(resources.values(), (value) => value.dataUrl), ...sizes.keys()]);
  let bytes = Array.from(urls).reduce((sum, url) => sum + url.length * 2, 0);
  while (urls.size > LIMIT || bytes > MAX_BYTES || resources.size > LIMIT * 2) {
    const oldest = resources.values().next().value?.dataUrl ?? sizes.keys().next().value;
    if (!oldest) break;
    for (const [key, resource] of resources) if (resource.dataUrl === oldest) resources.delete(key);
    sizes.delete(oldest);
    if (urls.delete(oldest)) bytes -= oldest.length * 2;
  }
}
export const referencedImageKey = (root: string | null, ref: string) => `${root ?? ""}\u0000${ref.trim()}`;

function remember<K, V>(cache: Map<K, V>, key: K, value: V) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > LIMIT) cache.delete(cache.keys().next().value!);
}

export function cachedReferencedImage(root: string | null, ref: string): ImageResource | null {
  const key = referencedImageKey(root, ref);
  const resource = resources.get(key);
  if (resource) { resources.delete(key); resources.set(key, resource); }
  return resource ?? null;
}

export function cachedImageSize(dataUrl: string | null): ImageSize | null {
  return dataUrl ? sizes.get(dataUrl) ?? null : null;
}

export function rememberImageSize(dataUrl: string, width: number, height: number): ImageSize | null {
  if (width <= 0 || height <= 0) return null;
  const size = { width, height };
  remember(sizes, dataUrl, size);
  trimImages();
  return size;
}

async function imageSize(dataUrl: string): Promise<ImageSize | null> {
  const known = cachedImageSize(dataUrl);
  if (known) return known;
  if (typeof Image === "undefined") return null;
  return new Promise((resolve) => {
    const image = new Image();
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(timer);
      image.onload = image.onerror = null;
      resolve(rememberImageSize(dataUrl, image.naturalWidth, image.naturalHeight));
    };
    timer = setTimeout(finish, 2500);
    image.onload = image.onerror = finish;
    image.src = dataUrl;
    if (image.complete) finish();
  });
}

async function registerImage(root: string | null, ref: string, dataUrl: string): Promise<ImageResource> {
  const size = await imageSize(dataUrl);
  const resource = { dataUrl, size };
  let alias: string | undefined;
  // Finish this alias before sending: durable echoes replace the source path
  // with attachments/<sha256>, but must retain the same image and geometry.
  const match = /^data:[^;,]+;base64,(.*)$/s.exec(dataUrl);
  if (match && globalThis.crypto?.subtle) {
    try {
      const bytes = Uint8Array.from(atob(match[1]), (char) => char.charCodeAt(0));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
      alias = referencedImageKey(root, `attachments/${hex}`);
    } catch { /* Source-path caching still works when hashing is unavailable. */ }
  }
  resources.set(referencedImageKey(root, ref), resource);
  if (alias) resources.set(alias, resource);
  trimImages();
  return resource;
}

/** Shared by composer and transcript; failures are not permanently cached. */
export function loadReferencedImage(root: string | null, ref: string, mimeType?: string): Promise<ImageResource | null> {
  const key = referencedImageKey(root, ref);
  const cached = cachedReferencedImage(root, ref);
  if (cached) return Promise.resolve(cached);
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  let timer: ReturnType<typeof setTimeout>;
  const read = Promise.resolve().then(() => api.fsReadImageDataUrl(ref, mimeType))
    .then((result) => result.kind === "image" && result.dataUrl ? registerImage(root, ref, result.dataUrl) : null)
    .catch(() => null);
  const request = Promise.race([
    read,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5000); }),
  ]).finally(() => {
    clearTimeout(timer);
    pending.delete(key);
  });
  pending.set(key, request);
  return request;
}
