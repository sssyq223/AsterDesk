import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  getBrowserToolAction,
  getBrowserToolResultSummary,
} from "../src/lib/tool-display.ts";

const transcriptShared = await readFile(
  new URL("../src/features/chat/transcript/shared.tsx", import.meta.url),
  "utf8",
);

test("namespaced browser plugin calls keep their action identity", () => {
  for (const toolName of [
    "browser",
    "plugin_pi_browser_Browser",
    "plugin.pi.browser.Browser",
  ]) {
    assert.equal(
      getBrowserToolAction(toolName, { action: "snapshot" }),
      "snapshot",
      toolName,
    );
  }
  assert.equal(getBrowserToolAction("plugin_pi_browser_Browser", { action: "click", uid: "e4" }), "click");
  assert.equal(getBrowserToolAction("plugin_pi_browser_Browser", { action: "unknown" }), null);
});

test("browser result summaries explain a snapshot instead of printing action JSON", () => {
  const result = {
    details: {
      title: "GitHub",
      tree: '- e1 WebArea "GitHub"\n  - e2 textbox "Search"\n  - e3 button "Search"',
    },
  };
  assert.equal(
    getBrowserToolResultSummary("snapshot", result),
    "GitHub · Search",
  );
  assert.equal(
    getBrowserToolResultSummary("snapshot", JSON.stringify(result)),
    "GitHub · Search",
  );
});

test("browser transcript actions fall back to a globe glyph", () => {
  const browserIcon = transcriptShared.match(
    /function BrowserSiteIcon[\s\S]*?\n\}/,
  )?.[0];
  assert.ok(browserIcon);
  assert.match(browserIcon, /return <IconGlobe size=\{15\} aria-hidden \/>/);
  assert.doesNotMatch(browserIcon, /return <IconBrowser/);
});
