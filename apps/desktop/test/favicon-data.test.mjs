import assert from "node:assert/strict";
import test from "node:test";

import {
  faviconDataUrl,
  faviconOrigin,
  isRemoteFavicon,
  MAX_FAVICON_BYTES,
  sniffIconMime,
} from "../electron/main/favicon-data.ts";

/** The shape the plugin view and the history file both accept. */
const ACCEPTED_DATA_URL =
  /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i;

const png = (...extra) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...extra]);
const ico = (...extra) => new Uint8Array([0x00, 0x00, 0x01, 0x00, ...extra]);
const jpeg = (...extra) => new Uint8Array([0xff, 0xd8, 0xff, ...extra]);
const gif = (...extra) =>
  new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, ...extra]);
const webp = (...extra) =>
  new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, ...extra,
  ]);

test("each supported icon format is identified from its magic bytes", () => {
  for (const [bytes, mime] of [
    [png(), "image/png"],
    [jpeg(), "image/jpeg"],
    [gif(), "image/gif"],
    [webp(), "image/webp"],
    [ico(), "image/x-icon"],
  ]) {
    assert.equal(sniffIconMime(bytes), mime);
  }
});

test("the declared content-type is irrelevant, only the bytes decide", () => {
  // `favicon.ico` is commonly served as application/octet-stream, which is why
  // the header cannot be trusted to decide whether to inline it.
  assert.equal(sniffIconMime(ico()), "image/x-icon");
});

test("non-image bytes are not classified", () => {
  assert.equal(sniffIconMime(new Uint8Array([])), undefined);
  assert.equal(sniffIconMime(new TextEncoder().encode("<html></html>")), undefined);
  assert.equal(sniffIconMime(new TextEncoder().encode("GIF")), undefined);
});

test("a real icon becomes a data URL both consumers accept", () => {
  const url = faviconDataUrl(png(1, 2, 3));
  assert.ok(url, "expected a data URL");
  assert.match(url, ACCEPTED_DATA_URL);
  assert.equal(url, `data:image/png;base64,${Buffer.from(png(1, 2, 3)).toString("base64")}`);
});

test("an empty or oversized icon is refused instead of inlined", () => {
  assert.equal(faviconDataUrl(new Uint8Array([])), undefined);
  const huge = png(...new Uint8Array(MAX_FAVICON_BYTES));
  assert.equal(faviconDataUrl(huge), undefined);
});

test("an icon just under the cap is still inlined", () => {
  const exact = png(...new Uint8Array(MAX_FAVICON_BYTES - 8));
  assert.equal(exact.length, MAX_FAVICON_BYTES);
  assert.match(faviconDataUrl(exact) ?? "", ACCEPTED_DATA_URL);
});

test("only http and https count as remote", () => {
  assert.equal(isRemoteFavicon("https://www.baidu.com/favicon.ico"), true);
  assert.equal(isRemoteFavicon("http://127.0.0.1:5173/favicon.ico"), true);
  assert.equal(isRemoteFavicon("data:image/png;base64,AAAA"), false);
  assert.equal(isRemoteFavicon("file:///C:/icon.png"), false);
  assert.equal(isRemoteFavicon(""), false);
});

test("the fallback icon is looked up at the page's own origin", () => {
  assert.equal(faviconOrigin("https://www.bilibili.com/video/BV1xx"), "https://www.bilibili.com");
  assert.equal(faviconOrigin("https://linux.do/t/topic/123"), "https://linux.do");
  assert.equal(faviconOrigin("http://127.0.0.1:5173/?mail-workbench=1"), "http://127.0.0.1:5173");
});

test("only pages that can serve an icon get a fallback origin", () => {
  assert.equal(faviconOrigin("about:blank"), undefined);
  assert.equal(faviconOrigin("file:///C:/page.html"), undefined);
  assert.equal(faviconOrigin("not a url"), undefined);
  assert.equal(faviconOrigin(""), undefined);
});

test("the default port is dropped so the guess is a real URL", () => {
  assert.equal(faviconOrigin("https://example.com:443/a"), "https://example.com");
  assert.equal(faviconOrigin("http://example.com:80/a"), "http://example.com");
  assert.equal(faviconOrigin("http://example.com:8080/a"), "http://example.com:8080");
});
