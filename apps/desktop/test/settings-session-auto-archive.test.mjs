import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { buildSync } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const catalog = {};
new Function("exports", ts.transpileModule(readFileSync(new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText)(catalog);
const t = (key, values) => String(key.split(".").reduce((obj, part) => obj?.[part], catalog.en) ?? key)
  .replace(/{{(\w+)}}/g, (_, key) => values?.[key] ?? "");
const code = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/features/settings/session-auto-archive-select.tsx", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external", jsx: "automatic",
}).outputFiles[0].text;

// Exercise the actual select and shared menu. Only the React scheduler and
// translation boundary are adapted for this node-only component harness.
function harness(value) {
  let slots, cursor;
  const react = {
    ...require("react"),
    useState(initial) {
      const current = slots, index = cursor++;
      if (!(index in current)) current[index] = typeof initial === "function" ? initial() : initial;
      return [current[index], next => { current[index] = typeof next === "function" ? next(current[index]) : next; }];
    },
    useRef(initial) {
      const current = slots, index = cursor++;
      if (!(index in current)) current[index] = { current: initial };
      return current[index];
    },
  };
  const exported = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    if (name === "react") return react;
    if (name === "react-i18next") return { useTranslation: () => ({ t }) };
    return require(name);
  }, exported, exported.exports);
  const calls = [], menuSlots = [];
  const props = {
    settings: { sessionAutoArchiveDays: value },
    async saveSettings(patch) { calls.push(patch); props.settings = { ...props.settings, ...patch }; },
  };
  const nodes = root => !root || typeof root !== "object" ? [] : Array.isArray(root)
    ? root.flatMap(nodes) : [root, ...nodes(root.props?.children)];
  const select = () => exported.exports.SessionAutoArchiveSelect(props);
  const menu = () => { slots = menuSlots; cursor = 0; const node = select(); return node.type(node.props); };
  return {
    calls, props, select, menu, nodes,
    choose(id) {
      const label = select().props.options.find(option => option.id === id).label;
      const option = nodes(menu()).find(node => node.props?.role === "option" && node.props.children?.[0]?.props.children === label);
      assert.ok(option, `Menu option ${id} is reachable`);
      option.props.onClick();
    },
  };
}

test("the user chooses each supported interval and turns auto-archive off with an explicit null", () => {
  const h = harness();
  assert.equal(h.select().props.value, "off");
  assert.deepEqual(h.select().props.options.map(option => option.id), ["off", "7", "14", "30"]);
  for (const days of [7, 14, 30]) {
    h.choose(String(days));
    assert.deepEqual(h.calls.at(-1), { sessionAutoArchiveDays: days });
    assert.equal(h.select().props.value, String(days));
  }
  h.choose("off");
  assert.deepEqual(h.calls.at(-1), { sessionAutoArchiveDays: null });
  assert.equal(h.select().props.value, "off");
});

test("old or invalid settings remain off without rewriting the profile", () => {
  for (const value of [undefined, null, 0, 1, 8, "7", {}, false]) {
    const h = harness(value);
    assert.equal(h.select().props.value, "off");
    assert.equal(h.calls.length, 0);
    h.select().props.onChange("bad");
    assert.equal(h.calls.length, 0);
  }
});

test("the shared menu retains accessible selection and keyboard navigation", () => {
  const h = harness(7);
  const root = h.menu();
  const anchor = h.nodes(root).find(node => node.props?.onMenuKeyDown);
  let focused = false, prevented = false;
  const next = h.nodes(root).find(node => node.props?.role === "option" && node.props.children?.[0]?.props.children === "After 14 days");
  next.props.ref({ focus() { focused = true; } });
  anchor.props.onMenuKeyDown({ key: "ArrowDown", preventDefault() { prevented = true; } });
  assert.equal(focused, true);
  assert.equal(prevented, true);
  assert.equal(h.select().props.label, "Auto-archive idle chats");
});
