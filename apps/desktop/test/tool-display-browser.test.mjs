import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  getBrowserToolAction,
  getBrowserToolTarget,
  getBrowserToolResultSummary,
} from "../src/lib/tool-display.ts";

const transcriptShared = await readFile(
  new URL("../../../packages/chat-ui/src/tool-action-icon.tsx", import.meta.url),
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
  assert.equal(
    getBrowserToolAction("plugin_pi_browser_Browser", '{"action":"evaluate","expression":"document.title"}'),
    "evaluate",
  );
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

test("browser results identify the operated page even without a snapshot tree", () => {
  assert.equal(
    getBrowserToolResultSummary("evaluate", {
      ok: true,
      action: "evaluate",
      result: { value: 42 },
      page: { title: "AsterDesk", url: "https://example.test/work" },
    }),
    "AsterDesk · https://example.test/work",
  );
});

test("running browser calls expose a readable target instead of argument JSON", () => {
  assert.equal(
    getBrowserToolTarget('{"action":"evaluate","expression":"document.title"}'),
    "当前页面",
  );
  assert.equal(
    getBrowserToolTarget({ action: "snapshot" }),
    "",
  );
});

test("browser transcript actions fall back to a globe glyph", () => {
  const browserIcon = transcriptShared.match(
    /function SiteGlyph[\s\S]*?\n\}/,
  )?.[0];
  assert.ok(browserIcon);
  assert.match(browserIcon, /if \(!favicon \|\| failed\) return <Globe2 size=\{size\} strokeWidth=\{1\.75\} aria-hidden style=\{glyphBox\(size\)\} \/>/);
  assert.doesNotMatch(browserIcon, /return <IconBrowser/);
});
