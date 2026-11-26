import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const workPanel = readFileSync(
  fileURLToPath(new URL("../src/components/workpanel/WorkPanel.tsx", import.meta.url)),
  "utf8",
);

test("a browser tab shows a site icon and falls back to the globe", () => {
  // The user asked for the page's own icon, and a globe when the page has none.
  assert.match(workPanel, /work-panel-tab-favicon/);
  assert.match(workPanel, /onError=\{\(\) => setFailed\(true\)\}/);
  assert.match(workPanel, /return <IconGlobe size=\{14\} \/>/);
});

test("a selected tab never loses its icon to an empty live state", () => {
  // Reading only the live state collapsed a real site icon to the globe while
  // the page had not reported one yet, or before state arrived.
  assert.doesNotMatch(
    workPanel,
    /selected \? browserState\?\.favicon\?\.trim\(\) : tab\.favicon/,
  );
  assert.match(workPanel, /const live =/);
  assert.match(workPanel, /live \|\| tab\.favicon/);
});

test("a late state event cannot repaint a tab with another tab's icon", () => {
  // The live state is only trusted when it names this tab.
  assert.match(workPanel, /browserState\?\.tabId\?\.trim\(\) === tab\.id/);
});

const browserChrome = readFileSync(
  fileURLToPath(new URL("../resources/plugins/pi.browser/views/browser.html", import.meta.url)),
  "utf8",
);

function chromeRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = browserChrome.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`))?.[1];
  assert.ok(body, `Missing browser chrome rule: ${selector}`);
  return body;
}

test("the address bar contains and vertically centers its favicon", () => {
  const form = chromeRule("form.url");
  assert.match(form, /display:\s*flex/);
  assert.match(form, /align-items:\s*center/);
  assert.match(form, /height:\s*28px/);
  assert.match(form, /border:\s*1px solid var\(--border\)/);
  assert.match(form, /border-radius:\s*999px/);
  assert.match(form, /background:\s*color-mix/);

  const input = chromeRule("form.url input");
  assert.match(input, /flex:\s*1/);
  assert.match(input, /min-width:\s*0/);
  assert.match(input, /border:\s*0/);
  assert.match(input, /background:\s*transparent/);
  assert.doesNotMatch(input, /width:\s*100%/);
  assert.match(chromeRule(".site-icon"), /margin-right:\s*6px/);
  assert.match(chromeRule(".site-icon[hidden]"), /display:\s*none/);
});

test("address bar focus outlines the shared container, not just the text input", () => {
  assert.match(chromeRule("form.url:focus-within"), /outline:\s*2px solid/);
  assert.match(chromeRule("form.url input"), /outline:\s*none/);
});
