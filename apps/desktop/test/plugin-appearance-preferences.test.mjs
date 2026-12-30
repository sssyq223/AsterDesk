import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { pluginAppearancePreferences } = await import("../electron/main/plugin-appearance-preferences.ts");

test("plugin appearance echoes the host font scale, shell and user palette only", () => {
  assert.deepEqual(pluginAppearancePreferences({ fontFamily: '"Microsoft YaHei UI", sans-serif', fontScale: 1.25, shellColor: "green", userMessageColor: "purple", secret: "must not echo" }), {
    fontScale: 1.25,
    typography: { fontFamily: '"Microsoft YaHei UI", sans-serif', fontScale: 1.25 },
    colors: { shell: "#DDF3E5", userBackground: "#EDE5FC", userForeground: "#48376C" },
  });
  assert.equal(pluginAppearancePreferences({ fontSize: 21 }).typography.fontScale, 1.5);
  assert.equal(pluginAppearancePreferences({ fontScale: Infinity }).typography.fontScale, 1);
  assert.equal(pluginAppearancePreferences({ fontFamily: "test; color:red" }).typography.fontFamily, null);
  assert.equal(pluginAppearancePreferences({ shellColor: "url(secret)" }).colors.shell, null);
  assert.equal(pluginAppearancePreferences().typography.fontFamily, null);
});

for (const [label, settings, expected] of [
  ["missing settings", undefined, 1],
  ["null settings", null, 1],
  ["empty settings", {}, 1],
  ["configured scale", { fontScale: 1.25 }, 1.25],
  ["snapped scale", { fontScale: 1.234 }, 1.225],
  ["lower bound", { fontScale: 0.1 }, 0.8],
  ["upper bound", { fontScale: 3 }, 1.5],
  ["infinite scale", { fontScale: Infinity }, 1],
  ["NaN scale", { fontScale: NaN }, 1],
  ["string scale", { fontScale: "1.25" }, 1],
  ["legacy font size", { fontSize: 21 }, 1.5],
  ["explicit scale wins", { fontScale: 1.25, fontSize: 21 }, 1.25],
  ["invalid explicit scale wins", { fontScale: Infinity, fontSize: 21 }, 1],
]) {
  test(`top-level fontScale matches normalized typography for ${label}`, () => {
    const appearance = pluginAppearancePreferences(settings);
    assert.equal(appearance.fontScale, expected);
    assert.equal(appearance.fontScale, appearance.typography.fontScale);
  });
}