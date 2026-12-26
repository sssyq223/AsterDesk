import assert from "node:assert/strict";
import test from "node:test";
import {
  isLaunchablePlugin,
  searchLaunchablePlugins,
} from "../src/lib/plugin-launcher-search.ts";
import { searchLauncherItems } from "../src/lib/launcher-items.ts";

function plugin(id, name, extra = {}) {
  return {
    id,
    name,
    version: "1.0.0",
    enabled: true,
    source: "installed",
    status: "ready",
    permissions: ["ui.panel"],
    ui: { panel: { entry: "dist/panel.html" } },
    ...extra,
  };
}

const plugins = [
  plugin("canvas", "无限画布", { description: "Create visual workflows" }),
  plugin("mail", "邮件助手"),
  plugin("disabled", "无限插件", { enabled: false, status: "disabled" }),
  plugin("broken", "坏插件", { status: "error" }),
  plugin("headless", "后台服务", { ui: undefined }),
];

test("launcher searches Chinese plugin names by Chinese, pinyin, and initials", () => {
  assert.deepEqual(searchLaunchablePlugins(plugins, "画布").map((item) => item.id), [
    "canvas",
  ]);
  assert.deepEqual(searchLaunchablePlugins(plugins, "wuxianhuabu").map((item) => item.id), [
    "canvas",
  ]);
  assert.deepEqual(searchLaunchablePlugins(plugins, "wxhb").map((item) => item.id), [
    "canvas",
  ]);
});

test("launcher searches ids and excludes plugins that cannot open a panel", () => {
  assert.equal(isLaunchablePlugin(plugins[0]), true);
  assert.equal(isLaunchablePlugin(plugins[2]), false);
  assert.equal(isLaunchablePlugin(plugins[3]), false);
  assert.equal(isLaunchablePlugin(plugins[4]), false);
  assert.deepEqual(searchLaunchablePlugins(plugins, "mail").map((item) => item.id), [
    "mail",
  ]);
  assert.deepEqual(searchLaunchablePlugins(plugins, "").map((item) => item.id), [
    "canvas",
    "mail",
  ]);
});

test("launcher orders an empty query by most recent use", () => {
  assert.deepEqual(
    searchLaunchablePlugins(plugins, "", ["mail", "canvas"]).map((item) => item.id),
    ["mail", "canvas"],
  );
  assert.deepEqual(
    searchLaunchablePlugins(plugins, "", ["mail"]).map((item) => item.id),
    ["mail", "canvas"],
  );
});

test("launcher keeps search relevance ahead of recency", () => {
  assert.deepEqual(
    searchLaunchablePlugins(plugins, "wuxianhuabu", ["mail"]).map((item) => item.id),
    ["canvas"],
  );
  assert.deepEqual(
    searchLaunchablePlugins(plugins, "邮件", ["canvas"]).map((item) => item.id),
    ["mail"],
  );
});

test("launcher uses recency as a tiebreaker between equal matches", () => {
  const tie = [
    plugin("alpha", "Alpha Plugin"),
    plugin("beta", "Beta Plugin"),
  ];
  assert.deepEqual(
    searchLaunchablePlugins(tie, "", ["beta", "alpha"]).map((item) => item.id),
    ["beta", "alpha"],
  );
  assert.deepEqual(
    searchLaunchablePlugins(tie, "", ["alpha"]).map((item) => item.id),
    ["alpha", "beta"],
  );
});
test("launcher gives a matching trigger priority and sends only the first trigger payload", () => {
  const triggered = plugin("triggered", "Launch helper", {
    launcherTriggers: [
      { id: "first", pattern: "run\\s+.+" },
      { id: "second", pattern: "run\\s+.+" },
    ],
  });
  const normal = plugin("normal", "Run now helper");
  const results = searchLauncherItems([normal, triggered], [], "run now", [], []);
  assert.deepEqual(results.map((item) => item.plugin?.id), ["triggered", "normal"]);
  assert.deepEqual(results[0].trigger, { triggerId: "first", payload: "run now" });
});

test("launcher trigger matching trims the query but does not create a payload for an empty query", () => {
  const triggered = plugin("triggered", "Launch helper", {
    launcherTriggers: [{ id: "open", pattern: "open" }],
  });
  const withPayload = searchLauncherItems([triggered], [], "  open  ", [], [])[0];
  const withoutPayload = searchLauncherItems([triggered], [], "", [], [])[0];
  assert.deepEqual(withPayload.trigger, { triggerId: "open", payload: "open" });
  assert.equal(withoutPayload.trigger, undefined);
});

test("explicit triggers outrank pinned exact names but cannot restore a missing grant", () => {
  const launcherTriggers = [{ id: "command", pattern: "go" }];
  const entries = searchLauncherItems([
    plugin("exact", "go"),
    plugin("denied", "go", { permissions: [], launcherTriggers }),
    plugin("handler", "Handler", { launcherTriggers }),
  ], [], "go", ["plugin:exact"], ["plugin:exact"]);
  assert.deepEqual(entries.map((item) => item.plugin.id), ["handler", "exact"]);
  assert.equal(entries[1].trigger, undefined);
});
