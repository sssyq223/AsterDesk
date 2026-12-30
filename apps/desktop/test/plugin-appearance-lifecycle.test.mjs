import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as shared from "@asterdesk/shared";

function moduleFrom(relative, imports) {
  const source = readFileSync(new URL(relative, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const module = { exports: {} };
  new Function("require", "module", "exports", outputText)(id => {
    assert.ok(Object.hasOwn(imports, id), id); return imports[id];
  }, module, module.exports);
  return module.exports;
}

test("settings changes reach initial appearance reads and live plugin broadcasts, including runtime theme variables", () => {
  const preferences = moduleFrom("../electron/main/plugin-appearance-preferences.ts", { "@asterdesk/shared": shared });
  const { createApplicationLifecycle } = moduleFrom("../electron/main/bootstrap/app-lifecycle.ts", {
    electron: { app: { getLocale: () => "zh-CN" }, nativeTheme: { shouldUseDarkColors: false, themeSource: "light" } },
    "node:fs": {}, "node:path": {}, "@asterdesk/shared": shared,
    "@asterdesk/i18n": {}, "../application-menu": { installApplicationMenu() {} },
    "../tray-sessions": { createTraySessions: () => ({}) },
    "./window": {}, "./window-visibility": {},
    "../plugin-display-locale": {},
    "../plugin-appearance-preferences": preferences,
    "../agent-accent": { setAgentAccentSource() {}, setAgentCursorDark() {}, currentAgentAccent: () => ({ strong: "#000000", link: "#000000" }), currentAgentCursor: () => ({ fill: "#000000", stroke: "#ffffff" }) },
  });
  const broadcasts = [], processEvents = [];
  const state = { mainWindow: null };
  // Skip unrelated menu reconstruction; appearance must still update even if
  // locale/keybindings/developer mode have not changed.
  const appState = { appliedMenuSettings: JSON.stringify({ locale: "zh-CN", keybindings: {}, devMode: false }) };
  const appearanceState = { updaterLocale: "zh-CN", pluginPanelTheme: "light", appThemePreference: "light", broadcastAppearanceSignature: "" };
  const theme = { id: "plugin:fixture:green", base: "light", css: ":root{--ds-bg-primary:#ffffff}", variablesCss: ":root{--ds-bg-primary:#d0e8d0}" };
  const lifecycle = createApplicationLifecycle({
    state, appState, appearanceState,
    plugins: { getThemes: () => [theme], broadcastEvent: (...args) => processEvents.push(args) },
    broadcastPluginPanelEvent: (...args) => broadcasts.push(args),
    applyPluginLauncherShortcut() {}, applyToggleWindowShortcut() {},
  });
  const defaults = lifecycle.resolveAppearance();
  assert.equal(defaults.fontScale, 1);
  assert.equal(defaults.fontScale, defaults.typography.fontScale);
  const settings = { language: "zh-CN", theme: theme.id, keybindings: {}, fontFamily: "Arial", fontScale: 1.25, shellColor: "green" };
  lifecycle.applyApplicationMenuSettings(settings);
  const first = lifecycle.resolveAppearance();
  assert.deepEqual(first.typography, { fontFamily: "Arial", fontScale: 1.25 });
  assert.equal(first.fontScale, 1.25);
  assert.equal(first.colors.shell, "#DDF3E5");
  assert.equal(first.pluginTheme.css, `${theme.css}\n${theme.variablesCss}`);
  assert.deepEqual(broadcasts.at(-1), ["appearance:changed", first]);
  assert.deepEqual(processEvents.at(-1), ["appearance:changed", [first]]);
  const count = broadcasts.length;
  lifecycle.applyApplicationMenuSettings(settings);
  assert.equal(broadcasts.length, count);
  lifecycle.applyApplicationMenuSettings({ ...settings, fontScale: 1.5 });
  assert.equal(broadcasts.length, count + 1);
  const changed = lifecycle.resolveAppearance();
  assert.equal(changed.fontScale, 1.5);
  assert.equal(changed.fontScale, changed.typography.fontScale);
  assert.deepEqual(broadcasts.at(-1), ["appearance:changed", changed]);
  assert.deepEqual(processEvents.at(-1), ["appearance:changed", [changed]]);
  lifecycle.applyApplicationMenuSettings({ ...settings, fontScale: 9 });
  assert.equal(lifecycle.resolveAppearance().fontScale, 1.5);
  assert.equal(broadcasts.length, count + 1);
  lifecycle.applyApplicationMenuSettings({ ...settings, fontScale: undefined, fontSize: 14 });
  const legacy = lifecycle.resolveAppearance();
  assert.equal(legacy.fontScale, 1);
  assert.equal(legacy.fontScale, legacy.typography.fontScale);
  assert.deepEqual(broadcasts.at(-1), ["appearance:changed", legacy]);
  assert.deepEqual(processEvents.at(-1), ["appearance:changed", [legacy]]);
});
