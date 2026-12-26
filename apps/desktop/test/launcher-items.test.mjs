import assert from "node:assert/strict";
import test from "node:test";
import { searchLauncherItems } from "../src/lib/launcher-items.ts";

const plugin = (id, name, extra = {}) => ({
  id, name, version: "1.0.0", enabled: true, source: "installed", status: "ready",
  permissions: ["ui.panel"], ui: { panel: { entry: "panel.html" } }, ...extra,
});
const app = (id, name, executableName) => ({ id, name, source: "start-menu", executableName });
const panels = [plugin("shared", "画布"), plugin("disabled", "禁止", { enabled: false })];
const applications = [app("shared", "计算器", "calc.exe"), app("editor", "Editor", "edit.exe")];

test("the launcher searches installed apps by Chinese, pinyin, initials and executable name", () => {
  for (const query of ["计算器", "jisuanqi", "jsq", "calc.exe"]) {
    assert.deepEqual(searchLauncherItems(panels, applications, query, [], []).map(item => item.key), ["app:shared"]);
  }
  assert.deepEqual(searchLauncherItems(panels, applications, "huabu", [], []).map(item => item.key), ["plugin:shared"]);
  assert.deepEqual(searchLauncherItems(panels, applications, "禁止", [], []), []);
});

test("pins precede recency, while query relevance remains first", () => {
  const plugins = [plugin("exact", "Editor"), plugin("partial", "Editor Notes")];
  const apps = [app("other", "Other")];
  const pins = ["plugin:partial", "app:other"];
  assert.equal(searchLauncherItems(plugins, apps, "Editor", ["plugin:partial"], pins)[0].key, "plugin:exact");
  assert.deepEqual(searchLauncherItems(plugins, apps, "", ["plugin:exact", "app:other"], pins).map(item => item.key),
    ["app:other", "plugin:partial", "plugin:exact"]);
});

test("plugin and application IDs cannot collide, and stale preferences cannot create launch targets", () => {
  const items = searchLauncherItems(panels, applications, "", ["app:missing", "app:shared"], ["plugin:missing"]);
  assert.equal(items[0].key, "app:shared");
  assert.ok(items.some(item => item.key === "plugin:shared"));
  assert.equal(items.length, 3);
});
