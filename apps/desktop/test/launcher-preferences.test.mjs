import assert from "node:assert/strict";
import test from "node:test";
import {
  launcherRecentKeys, loadLauncherPreferences, rememberLauncherItem, toggleLauncherPin,
} from "../src/lib/launcher-preferences.ts";

const KEY = "pi.desktop.launcherPreferences.v1";
const LEGACY_KEY = "pi.desktop.pluginLaunchHistory";

function withStorage(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  } });
  try { run(values); } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
}

test("application launch history and pins survive reload without changing old plugin history", () => withStorage(values => {
  const original = JSON.stringify([{ id: "canvas", usedAt: 1 }]);
  values.set(LEGACY_KEY, original);
  const app = { kind: "app", key: "app:calc", name: "Calculator", app: { id: "calc", name: "Calculator", source: "start-menu" } };
  const saved = rememberLauncherItem(app);
  assert.deepEqual(launcherRecentKeys(saved), ["app:calc", "plugin:canvas"]);
  assert.equal(values.get(LEGACY_KEY), original);
  toggleLauncherPin(app.key);
  assert.deepEqual(loadLauncherPreferences().pinnedKeys, ["app:calc"]);
  toggleLauncherPin(app.key);
  assert.deepEqual(loadLauncherPreferences().pinnedKeys, []);
  rememberLauncherItem(app);
  assert.equal(loadLauncherPreferences().recent.length, 1);
}));

test("plugin opens continue writing legacy history and appear once in merged recency", () => withStorage(values => {
  const saved = rememberLauncherItem({ kind: "plugin", key: "plugin:mail", name: "Mail", plugin: { id: "mail" } });
  assert.deepEqual(launcherRecentKeys(saved), ["plugin:mail"]);
  assert.equal(JSON.parse(values.get(LEGACY_KEY))[0].id, "mail");
}));

test("invalid or future preferences are ignored, and recent records are bounded and deduplicated", () => withStorage(values => {
  values.set(KEY, "broken");
  assert.deepEqual(loadLauncherPreferences(), { version: 1, pinnedKeys: [], recent: [] });
  values.set(KEY, JSON.stringify({ version: 2, pinnedKeys: ["app:unknown"] }));
  assert.deepEqual(loadLauncherPreferences().pinnedKeys, []);
  values.set(KEY, JSON.stringify({ version: 1, pinnedKeys: [null, "bad", "app:calc", "app:calc"], recent: [
    null, { key: "bad", usedAt: 1 }, { key: "app:nan", usedAt: "1" },
    { key: "app:calc", usedAt: 1 }, { key: "app:calc", usedAt: 2 },
    ...Array.from({ length: 60 }, (_, index) => ({ key: `app:${index}`, usedAt: index + 3 })),
  ] }));
  const loaded = loadLauncherPreferences();
  assert.deepEqual(loaded.pinnedKeys, ["app:calc"]);
  assert.equal(loaded.recent.length, 48);
  assert.equal(loaded.recent[0].key, "app:59");
  assert.equal(new Set(loaded.recent.map(row => row.key)).size, 48);
}));

test("blocked device storage does not prevent a launch or pin update", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
  try {
    const pinned = toggleLauncherPin("app:calc");
    assert.deepEqual(pinned.pinnedKeys, ["app:calc"]);
    assert.deepEqual(toggleLauncherPin("app:calc", pinned).pinnedKeys, []);
    assert.equal(rememberLauncherItem({ kind: "app", key: "app:calc", name: "Calculator", app: { id: "calc" } }).recent[0].key, "app:calc");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});
