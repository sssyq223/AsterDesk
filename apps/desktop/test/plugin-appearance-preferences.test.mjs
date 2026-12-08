import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { pluginAppearancePreferences } = await import("../electron/main/plugin-appearance-preferences.ts");

test("plugin appearance echoes the host font scale, shell and user palette only", () => {
  assert.deepEqual(pluginAppearancePreferences({ fontFamily: '"Microsoft YaHei UI", sans-serif', fontScale: 1.25, shellColor: "green", userMessageColor: "purple", secret: "must not echo" }), {
    typography: { fontFamily: '"Microsoft YaHei UI", sans-serif', fontScale: 1.25 },
    colors: { shell: "#DDF3E5", userBackground: "#EDE5FC", userForeground: "#48376C" },
  });
  assert.equal(pluginAppearancePreferences({ fontSize: 21 }).typography.fontScale, 1.5);
  assert.equal(pluginAppearancePreferences({ fontScale: Infinity }).typography.fontScale, 1);
  assert.equal(pluginAppearancePreferences({ fontFamily: "test; color:red" }).typography.fontFamily, null);
  assert.equal(pluginAppearancePreferences({ shellColor: "url(secret)" }).colors.shell, null);
  assert.equal(pluginAppearancePreferences().typography.fontFamily, null);
});
