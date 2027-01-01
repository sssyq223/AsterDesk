import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const shared = await import("@asterdesk/shared");
const require = createRequire(import.meta.url);
const { buildSync } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const catalog = {};
new Function("exports", ts.transpileModule(readFileSync(new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(catalog);
const t = (key, values) => String(key.split(".").reduce((obj, part) => obj?.[part], catalog.en) ?? key).replace(/{{(\w+)}}/g, (_, key) => values?.[key] ?? "");
const code = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/components/settings/ContextStrategySelect.tsx", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external", jsx: "automatic",
}).outputFiles[0].text;

// Keep real component/menu wiring. Only React's hook scheduler and i18n are
// adapted to this node-only harness; no internal components are mocked.
function harness({ selected, plugins = [plugin()], save = async () => {} } = {}) {
  let activeSlots, cursor;
  const react = { ...require("react"),
    useState(initial) {
      const slots = activeSlots, index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], next => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
    },
    useRef(initial) {
      const slots = activeSlots, index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
  };
  const exported = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    if (name === "react") return react;
    if (name === "react-i18next") return { useTranslation: () => ({ t }) };
    if (name === "@asterdesk/shared") return shared;
    return require(name);
  }, exported, exported.exports);
  const props = { settings: { contextStrategy: selected }, plugins, saveSettings: async patch => { calls.push(patch); await save(patch); props.settings = { ...props.settings, ...patch }; } };
  const calls = [], rowSlots = [], menuSlots = [];
  const renderWith = (component, props, slots) => { activeSlots = slots; cursor = 0; return component(props); };
  const render = () => renderWith(exported.exports.ContextStrategySelect, props, rowSlots);
  const nodes = root => !root || typeof root !== "object" ? [] : Array.isArray(root) ? root.flatMap(nodes) : [root, ...nodes(root.props?.children)];
  const select = () => nodes(render()).find(n => n.type?.name === "SettingsMenuSelect");
  const menu = () => { const node = select(); return renderWith(node.type, node.props, menuSlots); };
  const option = id => nodes(menu()).find(n => n.props?.role === "option" && n.props.children?.[0]?.props.children === select().props.options.find(o => o.id === id)?.label);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); render(); };
  return { props, calls, render, select, menu, option, nodes, flush, async choose(id) { option(id).props.onClick(); await flush(); } };
}
function plugin(overrides = {}) { return { id: "demo.context", name: "Demo\u202e\n plugin", enabled: true, status: "ready", permissions: ["agent.extension"], contextStrategies: [{ id: "rolling", name: "Rolling\u0000 strategy" }], ...overrides }; }
const pluginKey = "plugin:demo.context/rolling";

test("the user selects a plugin strategy and returns to existing AsterDesk compaction", async () => {
  const h = harness();
  const options = h.select().props.options;
  assert.equal(options.length, 2, "no Codex/native alternative is introduced");
  assert.equal(options[0].label, "AsterDesk compaction (default)");
  assert.equal(options[1].label, "Rolling strategy · Demo plugin");
  const key = options[1].id;
  await h.choose(key);
  assert.deepEqual(h.calls, [{ contextStrategy: key }]);
  assert.equal(h.select().props.value, key);
  await h.choose(options[0].id);
  assert.deepEqual(h.calls.at(-1), { contextStrategy: options[0].id });
});

test("unavailable saved selection is preserved and disabled; default remains reachable", async () => {
  const h = harness({ selected: pluginKey, plugins: [plugin({ enabled: false })] });
  assert.equal(h.select().props.value, pluginKey);
  assert.equal(h.calls.length, 0);
  const unavailable = h.select().props.options.find(o => o.id === pluginKey);
  assert.equal(unavailable.disabled, true);
  assert.match(unavailable.label, /unavailable/i);
  assert.equal(h.select().props.options.length, 2);
  for (const bad of [plugin({ status: "error" }), plugin({ permissions: [] })]) {
    h.props.plugins = [bad];
    assert.equal(h.select().props.options.filter(o => !o.disabled).length, 1);
  }
  await h.choose(h.select().props.options[0].id);
  assert.equal(h.calls.length, 1);
});

test("pending writes disable the selector and a failure preserves the prior choice with an alert", async () => {
  let reject;
  const pending = new Promise((_, no) => { reject = no; });
  const h = harness({ save: () => pending });
  const original = h.select().props.value;
  h.option(h.select().props.options[1].id).props.onClick();
  assert.equal(h.select().props.busy, true);
  reject(new Error("private host error"));
  await h.flush();
  assert.equal(h.select().props.value, original);
  assert.equal(h.select().props.busy, false);
  assert.ok(h.nodes(h.render()).some(n => n.props?.role === "alert"));
  assert.doesNotMatch(JSON.stringify(h.render()), /private host error/);
});

test("the shared menu keeps arrow-key access to default when the saved strategy is unavailable", () => {
  const h = harness({ selected: pluginKey, plugins: [] });
  const root = h.menu();
  const anchor = h.nodes(root).find(n => n.props?.onMenuKeyDown);
  let prevented = false, focused = false;
  const first = h.option(h.select().props.options[0].id);
  first.props.ref({ focus() { focused = true; } });
  anchor.props.onMenuKeyDown({ key: "ArrowDown", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(focused, true);
});
