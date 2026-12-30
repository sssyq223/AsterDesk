import type { PluginNetFetchInput, PluginNetFetchResult } from "@asterdesk/plugin-sdk";

export type PluginFetchTransport = (url: string, init: RequestInit) => Promise<Response>;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_BINARY_BYTES = 16 * 1024 * 1024;

export function pluginNetCapabilities(): import("@asterdesk/plugin-sdk").PluginNetCapabilities {
  return {
    fetchRedirectModes: ["follow", "error", "manual"],
    binaryResponseBody: true,
    maxResponseBodyBytes: MAX_BINARY_BYTES,
  };
}
const PRIVATE_HEADERS = ["cookie", "cookie2", "authorization", "proxy-authorization"];
const BODY_HEADERS = ["content-encoding", "content-language", "content-location", "content-type", "content-length", "transfer-encoding"];

function failure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function parseUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw failure("INVALID_ARGUMENT", "invalid plugin request URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw failure("INVALID_ARGUMENT", "plugin requests require HTTP(S) URLs without credentials");
  }
  return url;
}

/** Race even a custom transport/stream against the owned request deadline. */
async function untilAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let listener: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => reject(signal.reason);
    signal.addEventListener("abort", listener, { once: true });
  });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener("abort", listener); }
}

function requestBody(input: PluginNetFetchInput): BodyInit | undefined {
  if (input.body !== undefined && typeof input.body !== "string") throw failure("INVALID_ARGUMENT", "invalid plugin request body");
  if (input.bodyBase64 === undefined) return input.body;
  if (input.body !== undefined) throw failure("INVALID_ARGUMENT", "plugin request bodies are mutually exclusive");
  const value = input.bodyBase64;
  if (typeof value !== "string") throw failure("INVALID_ARGUMENT", "invalid plugin bodyBase64");
  if (value.length > Math.ceil(MAX_BINARY_BYTES / 3) * 4) throw failure("LIMIT_EXCEEDED", "plugin binary request exceeds 16 MiB");
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw failure("INVALID_ARGUMENT", "invalid plugin bodyBase64");
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (value.length / 4 * 3 - padding > MAX_BINARY_BYTES) throw failure("LIMIT_EXCEEDED", "plugin binary request exceeds 16 MiB");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw failure("INVALID_ARGUMENT", "noncanonical plugin bodyBase64");
  return Uint8Array.from(bytes);
}

async function readBody(
  response: Response,
  limit: number | undefined,
  signal: AbortSignal,
  responseType: "text" | "base64",
): Promise<Pick<PluginNetFetchResult, "bodyText" | "bodyBase64" | "byteLength" | "contentType">> {
  const binary = (chunks: Buffer[], byteLength: number) => ({
    bodyText: "",
    bodyBase64: Buffer.concat(chunks, byteLength).toString("base64"),
    contentType: response.headers.get("content-type") ?? "application/octet-stream",
    byteLength,
  });
  if (!response.body) return responseType === "base64" ? binary([], 0) : { bodyText: "" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  const chunks: Buffer[] = [];
  let bytes = 0;
  let complete = false;
  try {
    while (true) {
      const chunk = await untilAbort(reader.read(), signal);
      if (chunk.done) { complete = true; break; }
      bytes += chunk.value.byteLength;
      if (limit !== undefined && bytes > limit) throw failure("LIMIT_EXCEEDED", "plugin response exceeds byte limit");
      if (responseType === "base64") chunks.push(Buffer.from(chunk.value));
      else parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    if (responseType === "base64") return binary(chunks, bytes);
    parts.push(decoder.decode());
    return { bodyText: parts.join("") };
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** All plugin fetches use this policy; transports must perform exactly one hop. */
export async function fetchPluginNetwork(
  input: PluginNetFetchInput,
  assertUrlAllowed: (url: string) => void,
  transport: PluginFetchTransport = (url, init) => globalThis.fetch(url, init),
): Promise<PluginNetFetchResult> {
  const redirect = input.redirect ?? "follow";
  if (!["follow", "manual", "error"].includes(redirect)) throw failure("INVALID_ARGUMENT", "invalid plugin redirect policy");
  const timeoutMs = input.timeoutMs ?? 15000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw failure("INVALID_ARGUMENT", "invalid plugin timeoutMs");
  if (input.maxBytes !== undefined && (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0)) throw failure("INVALID_ARGUMENT", "invalid plugin maxBytes");
  if (input.maxResponseBytes !== undefined && (!Number.isSafeInteger(input.maxResponseBytes) || input.maxResponseBytes <= 0)) throw failure("INVALID_ARGUMENT", "invalid plugin maxResponseBytes");
  let url = parseUrl(input.url);
  let method = input.method ?? "GET";
  const standardMethod = method.toUpperCase();
  if (["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"].includes(standardMethod)) method = standardMethod;
  const responseType = input.responseType === undefined ? "text" : input.responseType;
  if (responseType !== "text" && responseType !== "base64") throw failure("INVALID_ARGUMENT", "invalid plugin responseType");
  const requestedLimit = input.maxBytes === undefined ? input.maxResponseBytes : input.maxResponseBytes === undefined ? input.maxBytes : Math.min(input.maxBytes, input.maxResponseBytes);
  const responseLimit = responseType === "base64" ? Math.min(requestedLimit ?? MAX_BINARY_BYTES, MAX_BINARY_BYTES) : requestedLimit;
  let body = requestBody(input);
  let headers: Headers;
  try { headers = new Headers(input.headers); } catch { throw failure("INVALID_ARGUMENT", "invalid plugin request headers"); }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(failure("UNAVAILABLE", "plugin request timed out")), timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      assertUrlAllowed(url.href);
      const response = await untilAbort(transport(url.href, {
        method, body, headers: new Headers(headers), redirect: "manual",
        credentials: "omit", cache: "no-store", signal: controller.signal,
      }), controller.signal);
      const location = response.headers.get("location");
      if (REDIRECTS.has(response.status) && redirect === "error") {
        void response.body?.cancel().catch(() => {});
        throw failure("UNAVAILABLE", "plugin request redirect refused");
      }
      if (!REDIRECTS.has(response.status) || !location || redirect === "manual") {
        const content = await readBody(response, responseLimit, controller.signal, responseType);
        return { status: response.status, headers: Object.fromEntries(response.headers), ...content, finalUrl: url.href };
      }
      // Do not hold or buffer abandoned redirect bodies.
      void response.body?.cancel().catch(() => {});
      if (hop >= 5) throw failure("UNAVAILABLE", "too many plugin request redirects");
      let next: URL;
      try { next = parseUrl(new URL(location, url).href); }
      catch { throw failure("INVALID_ARGUMENT", "invalid plugin redirect URL"); }
      if (url.protocol === "https:" && next.protocol === "http:") throw failure("PERMISSION_DENIED", "plugin HTTPS downgrade refused");
      if (url.origin !== next.origin) for (const name of PRIVATE_HEADERS) headers.delete(name);
      if ((response.status === 303 && method !== "GET" && method !== "HEAD") || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET"; body = undefined;
        for (const name of BODY_HEADERS) headers.delete(name);
      }
      url = next;
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
