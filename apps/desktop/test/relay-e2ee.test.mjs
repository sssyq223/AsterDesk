import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { describe, it } from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { createRelayKeyPair, decryptRelayFrame, deriveRelayKey, encryptRelayFrame } = await import("../electron/main/relay-e2ee.ts");

describe("relay E2EE", () => {
  it("derives the same P-256/HKDF key and authenticates encrypted frames", () => {
    const host = createRelayKeyPair();
    const guest = createRelayKeyPair();
    const hostKey = deriveRelayKey(host.privateKey, guest.publicKey, "pair_1");
    const guestKey = deriveRelayKey(guest.privateKey, host.publicKey, "pair_1");
    assert.deepEqual(hostKey, guestKey);
    assert.equal(decryptRelayFrame(guestKey, encryptRelayFrame(hostKey, '{"hello":"world"}')), '{"hello":"world"}');
  });

  it("matches the browser WebCrypto derivation used by the mobile client", async () => {
    const host = createRelayKeyPair();
    const guest = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const guestPublic = Buffer.from(await webcrypto.subtle.exportKey("raw", guest.publicKey)).toString("base64url");
    const hostPublic = await webcrypto.subtle.importKey("raw", Buffer.from(host.publicKey, "base64url"), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await webcrypto.subtle.deriveBits({ name: "ECDH", public: hostPublic }, guest.privateKey, 256);
    const material = await webcrypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const browserKey = Buffer.from(await webcrypto.subtle.deriveBits({
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("pair_browser"),
      info: new TextEncoder().encode("asterdesk-relay-e2ee-v1"),
    }, material, 256));
    assert.deepEqual(deriveRelayKey(host.privateKey, guestPublic, "pair_browser"), browserKey);
  });
});
