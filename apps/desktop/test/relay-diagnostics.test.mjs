import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { readRelayPeerEvent, relayReconnectDelayMs } = await import("../electron/main/relay-diagnostics.ts");

describe("relay diagnostics", () => {
  it("classifies only authenticated relay control frame shapes", () => {
    assert.equal(readRelayPeerEvent('{"relay":"asterdesk-relay.v1","type":"peer.online"}'), "online");
    assert.equal(readRelayPeerEvent('{"relay":"asterdesk-relay.v1","type":"peer.joined"}'), "online");
    assert.equal(readRelayPeerEvent('{"relay":"asterdesk-relay.v1","type":"peer.offline"}'), "offline");
    assert.equal(readRelayPeerEvent('{"relay":"asterdesk-relay.v1","type":"peer.left"}'), "offline");
    assert.equal(readRelayPeerEvent('{"relay":"asterdesk-relay.v1","type":"pair.revoked"}'), "revoked");
    assert.equal(readRelayPeerEvent('{"relay":"another-service","type":"peer.online"}'), null);
    assert.equal(readRelayPeerEvent("not json"), null);
  });

  it("backs reconnects off to a bounded thirty-second interval", () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 20].map(relayReconnectDelayMs),
      [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000],
    );
  });
});
