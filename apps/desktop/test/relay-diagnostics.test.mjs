import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

describe("relay controls", () => {
  const css = () => readFileSync(new URL("../src/styles/settings.css", import.meta.url), "utf8");
  const page = () =>
    readFileSync(new URL("../src/components/settings/RemoteDevicesPage.tsx", import.meta.url), "utf8");

  it("keeps the card actions on one line", () => {
    const rule = css().match(/\n\.settings-devices-relay-actions\s*\{[^}]*\}/s)?.[0] ?? "";
    // Right-aligned and wrapping meant a narrowing window left one button on a
    // second line, which read as a ragged stub rather than a stack.
    assert.match(rule, /flex-wrap:\s*nowrap/);
    assert.match(rule, /justify-content:\s*flex-end/);
    assert.match(
      css(),
      /\.settings-devices-relay-actions > \.btn\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap/s,
    );
  });

  it("lets the lifetime row size to its content so the select keeps its label", () => {
    // The row shares a 240px control column by default. Two actions plus the
    // select outgrow it, and a clamped column left the select a bare chevron.
    assert.match(
      css(),
      /\.settings-devices \.settings-row:has\(\.settings-devices-relay-actions\) \.settings-row-control\s*\{[^}]*max-width:\s*none/s,
    );
    const anchor = css().match(/\n\.settings-devices-relay-actions \+ \.settings-menu-select-anchor\s*\{[^}]*\}/s)?.[0] ?? "";
    // A floor here would sit on the wrapper while the pill stayed max-content,
    // which pushed the pill's right edge away from the rows above it.
    assert.doesNotMatch(anchor, /min-width/);
  });

  it("tests the relay from the toolbar, beside the button that issues a code", () => {
    const src = page();
    const slice = (marker) => {
      const from = src.indexOf(marker);
      return from === -1 ? "" : src.slice(from, src.indexOf("</div>", from));
    };
    const toolbar = slice('className="settings-devices-toolbar-actions"');
    assert.ok(toolbar.length > 0, "toolbar actions group is rendered");
    assert.ok(
      toolbar.indexOf("relayDiagnose") < toolbar.indexOf("generateInternetQr"),
      "the diagnostic comes before the code that pairs a device",
    );
    assert.doesNotMatch(
      slice('className="settings-devices-relay-actions"'),
      /relayDiagnose/,
      "the card strip no longer carries the page-level action",
    );
  });

  it("reports the three connection facts as one status line, not as tags", () => {
    const src = page();
    const strip = src.slice(
      src.indexOf('className="settings-devices-relay-diagnostics"'),
      src.indexOf("settings-devices-relay-last-error"),
    );
    // Pill per value put a label and a chip at either end of a grid column, so
    // the row read as a table header followed by unrelated tags.
    assert.doesNotMatch(strip, /<Badge\b/);
    assert.equal(strip.match(/settings-devices-relay-dot/g)?.length, 3);
    // Equal columns: an inline row packed to the left and left the card empty.
    assert.match(
      css(),
      /\.settings-devices-relay-diagnostics\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/s,
    );
    // Tone lives on a 6px dot instead of a pill background.
    assert.match(
      css(),
      /\.settings-devices-relay-dot\[data-tone="success"\]\s*\{\s*background:\s*var\(--ds-success\);\s*\}/,
    );
  });

  it("uses the settings menu select instead of a native one", () => {
    // A native popup draws at the OS level: platform highlight, no menu tokens.
    assert.doesNotMatch(page(), /<select\b/);
  });
});