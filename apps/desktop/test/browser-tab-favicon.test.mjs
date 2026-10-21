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
