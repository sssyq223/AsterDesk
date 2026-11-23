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
  assert.match(icons, /IconGlobe/);
  assert.match(icons, /browser:\s*IconGlobe/);
  assert.doesNotMatch(icons, /browser:\s*IconBrowser/);
  assert.match(panel, /pluginViewIcon\(view\.icon\)/);
  assert.match(panel, /<ToolIcon item=\{item\}/);
  assert.match(panel, /work-panel-tab-browser/);
  assert.match(panel, /panel\.tabs\.browser/);
  assert.match(panel, /BrowserTabIcon/);
  assert.match(panel, /onBrowserState/);
  assert.match(panel, /browserGetState/);
});

test("embedded browser renders the page favicon when Chromium reports one", () => {
  assert.match(browserView, /id="favicon"/);
  assert.match(browserView, /state\?\.favicon/);
  assert.match(browserHostSource, /page-favicon-updated/);
});

test("maximized work panel keeps one tab strip/header and reserves native controls", () => {
  assert.match(css, /\.work-panel-tab-strip-wrap\s*\{[^}]*display: flex;[^}]*min-width: 0;[^}]*overflow: hidden;/);
  assert.match(css, /\.work-panel-tab-strip\s*\{[^}]*height: 32px;[^}]*overflow-x: auto;/);
  assert.match(css, /\.work-panel-tab-icon > svg\s*\{[^}]*flex: 0 0 auto;/);
  assert.doesNotMatch(panel, /work-panel-tab-browser-icon/);
  assert.doesNotMatch(css, /\.work-panel-tab-browser-icon\s*\{/);
  assert.doesNotMatch(css, /\.work-panel-tab-browser:hover \.work-panel-tab-browser-icon/);
  assert.match(css, /\.work-panel-tab-favicon\s*\{/);
  assert.match(css, /\.work-panel-tab-browser\s*\{[^}]*width: 180px;[^}]*flex: 0 0 auto;/);
  assert.match(css, /\.work-panel-tab-strip\s*\{[^}]*--work-panel-tab-max-width: min\(180px, 100%\);/);
  assert.match(css, /\.work-panel-tab\s*\{[^}]*min-width: min\(92px, var\(--work-panel-tab-max-width\)\);[^}]*max-width: var\(--work-panel-tab-max-width\);/);
  assert.match(css, /\.work-panel-tab-strip\[data-multiple="true"\]\s*\{[^}]*--work-panel-tab-max-width: min\(180px, max\(48px, calc\(100% - 48px\)\)\);/);
  assert.match(css, /\.app-shell\.work-panel-maximized \.work-panel-header\s*\{/);
  assert.match(chrome, /\.app-shell\.work-panel-maximized\s*\{[^}]*\.work-panel|\.app-shell\.work-panel-maximized/);
});
