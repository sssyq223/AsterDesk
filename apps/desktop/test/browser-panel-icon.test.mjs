import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const icons = readFileSync(new URL("../src/lib/plugin-view-icons.ts", import.meta.url), "utf8");
const panel = readFileSync(new URL("../src/components/workpanel/WorkPanel.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/work-panel.css", import.meta.url), "utf8");
const chrome = readFileSync(new URL("../src/styles/chrome.css", import.meta.url), "utf8");
const browserView = readFileSync(new URL("../resources/plugins/pi.browser/views/browser.html", import.meta.url), "utf8");
const browserHostSource = readFileSync(new URL("../electron/main/browser-view.ts", import.meta.url), "utf8");

test("browser work-panel views use the browser icon in every panel mode", () => {
  assert.match(icons, /IconBrowser/);
  assert.match(icons, /browser:\s*IconBrowser/);
  assert.doesNotMatch(icons, /browser:\s*IconGlobe/);
  assert.match(panel, /pluginViewIcon\(view\.icon\)/);
  assert.match(panel, /<ToolIcon item=\{item\}/);
});

test("embedded browser renders the page favicon when Chromium reports one", () => {
  assert.match(browserView, /id="favicon"/);
  assert.match(browserView, /state\?\.favicon/);
  assert.match(browserHostSource, /page-favicon-updated/);
});

test("maximized work panel keeps one tab strip/header and reserves native controls", () => {
  assert.match(css, /\.work-panel-tab-strip-wrap\s*\{[^}]*display: flex;[^}]*min-width: 0;[^}]*overflow: hidden;/);
  assert.match(css, /\.work-panel-tab-strip\s*\{[^}]*height: 32px;[^}]*overflow-x: auto;/);
  assert.match(css, /\.work-panel-tab-button > svg\s*\{[^}]*flex: 0 0 auto;/);
  assert.match(css, /\.app-shell\.work-panel-maximized \.work-panel-header\s*\{/);
  assert.match(chrome, /\.app-shell\.work-panel-maximized\s*\{[^}]*\.work-panel|\.app-shell\.work-panel-maximized/);
});
