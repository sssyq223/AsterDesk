import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { checkPublicClient } from "./check-public-client.mjs";

const url = "https://relay.example.test/";
const version = "0.18.0";
const html = `<!doctype html><script>const CLIENT_VERSION="${version}";</script>`;
const expectedSha256 = createHash("sha256").update(html).digest("hex");
const response = (body = html, headers = {}) => new Response(body, {
  headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers },
});

test("accepts the deployed shared client without cache storage", async () => {
  await checkPublicClient({ url, version, expectedSha256, fetchClient: async (target, options) => {
    assert.equal(target.href, url);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    return response();
  } });
});

test("retries an old deployment until the requested version is served", async () => {
  let calls = 0;
  const waits = [];
  await checkPublicClient({ url, version, expectedSha256,
    fetchClient: async () => ++calls === 1 ? response('const CLIENT_VERSION="0.16.5";') : response(),
    wait: async ms => { waits.push(ms); },
  });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [3000]);
});

for (const [name, fetchClient] of [
  ["stale version", async () => response('const CLIENT_VERSION="0.16.5";')],
  ["stale content with the same version", async () => response(html + "<!-- old layout -->")],
  ["cacheable HTML", async () => response(html, { "cache-control": "public, max-age=3600" })],
  ["non-HTML response", async () => response(html, { "content-type": "application/json" })],
  ["HTTP failure", async () => new Response("unavailable", { status: 503 })],
  ["network failure", async () => { throw new Error("offline"); }],
]) {
  test(`rejects ${name} after bounded attempts`, async () => {
    await assert.rejects(checkPublicClient({ url, version, expectedSha256, fetchClient, attempts: 2, wait: async () => {} }), /verification failed/);
  });
}

test("rejects unsafe or non-root URLs before fetching", async () => {
  for (const target of ["http://relay.example.test", "https://user:pass@relay.example.test", "https://relay.example.test/path", "https://relay.example.test/?token=x"]) {
    await assert.rejects(checkPublicClient({ url: target, version, fetchClient: async () => { assert.fail("must not fetch"); } }), /RELAY_PUBLIC_URL/);
  }
});

test("requires an artifact fingerprint before fetching", async () => {
  await assert.rejects(checkPublicClient({ url, version, fetchClient: async () => { assert.fail("must not fetch"); } }), /fingerprint/);
});
