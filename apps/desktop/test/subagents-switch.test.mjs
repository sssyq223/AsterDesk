import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const page = read("../src/components/settings/AgentSubagentsPage.tsx");
const compiled = ts.transpileModule(page, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

// Execute the real component/handlers with deterministic hook state; no DOM,
// host connection, Electron, or user registries are needed for these tests.
function harness(initialSettings = {}) {
  let settings = initialSettings;
  let cursor = 0;
  const hooks = [];
  const writes = [];
  const toasts = [];
  let save = async (patch) => { settings = { ...settings, ...patch }; };
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = initial;
      return [hooks[i], (next) => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: initial };
      return hooks[i];
    },
    useMemo: (fn) => fn(),
  };
  const jsx = (type, props) => ({ type, props });
  const components = new Proxy({}, { get: (_, name) => name });
  const modules = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-i18next": { useTranslation: () => ({ t: (key) => key }) },
    "../../stores/app-store": { useAppStore: (select) => select({ showToast: (...args) => toasts.push(args) }) },
    "../../hooks/use-host-collection": { useHostCollection: () => ({ data: { owned: [], builtins: [] } }) },
    "./AgentCapabilityLayout": new Proxy({}, {
      get: (_, key) => key === "useArmedDelete" ? () => ({ armed: null, setArmed() {} }) : key,
    }),
    "./SubagentEditorSheet": components,
    "./subagent-settings": {},
    "../icons": components,
    "../ui": components,
    "../../lib/api": { api: new Proxy({}, { get() { throw new Error("must not change per-agent enabled state"); } }) },
  };
  const exports = {};
  vm.runInNewContext(compiled, { exports, Error, require: (name) => {
    assert.ok(name in modules, `unexpected import: ${name}`);
    return modules[name];
  } });
  function render() {
    cursor = 0;
    const tree = exports.AgentSubagentsPage({ settings, saveSettings: async (patch) => {
      writes.push({ ...patch });
      await save(patch);
    } });
    function find(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === "CapabilityToggle" && node.props.label === "settings.allowSubagents") return node.props;
      for (const value of Object.values(node)) {
        const result = Array.isArray(value) ? value.map(find).find(Boolean) : find(value);
        if (result) return result;
      }
    }
    return find(tree);
  }
  return { render, writes, toasts, setSave: (fn) => { save = fn; } };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("master toggle defaults on but is disabled until settings load", async () => {
  const unloaded = harness(null);
  const toggle = unloaded.render();
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, true);
  toggle.onChange();
  await settle();
  assert.deepEqual(unloaded.writes, []);
  assert.equal(harness().render().checked, true);
});

test("master toggle persists both directions and guards repeated clicks while saving", async () => {
  const h = harness();
  const toggle = h.render();
  toggle.onChange();
  toggle.onChange();
  assert.equal(h.render().busy, true);
  assert.equal(h.render().checked, false);
  assert.deepEqual(h.writes, [{ allowSubagents: false }]);
  await settle();
  assert.equal(h.render().busy, false);
  assert.equal(h.render().checked, false);
  h.render().onChange();
  await settle();
  assert.equal(h.render().checked, true);
  assert.deepEqual(h.writes, [{ allowSubagents: false }, { allowSubagents: true }]);
});

test("master toggle rolls back failed saves, reports the error, and allows retry", async () => {
  const h = harness({ allowSubagents: false });
  h.setSave(async () => { throw new Error("disk full"); });
  h.render().onChange();
  assert.equal(h.render().checked, true);
  assert.equal(h.render().busy, true);
  await settle();
  assert.equal(h.render().checked, false);
  assert.equal(h.render().busy, false);
  assert.equal(h.toasts[0][0], "disk full");
  assert.equal(h.toasts[0][1].variant, "error");
  h.render().onChange();
  await settle();
  assert.equal(h.writes.length, 2);
});

test("new-launch flag reaches matching and construction, never the steering path", () => {
  const sidecar = read("../../../packages/agent-runtime/src/sidecar.ts");
  assert.match(sidecar, /const allowSubagents = params\.allowSubagents !== false/);
  assert.match(sidecar, /existing\?\.matches\(\{[\s\S]*?allowSubagents,/);
  assert.match(sidecar, /new DesktopAgentRuntime\(\{[\s\S]*?allowSubagents,/);
  assert.ok(sidecar.indexOf("existing?.getStatus().isRunning") < sidecar.indexOf("existing?.matches"));
  const steeringStart = sidecar.indexOf('case "agent.steer"');
  assert.ok(steeringStart >= 0);
  const steering = sidecar.slice(steeringStart, sidecar.indexOf('case "agent.executeApprovedPlan"', steeringStart));
  assert.match(steering, /return runtime\.steer\(/);
  assert.doesNotMatch(steering, /allowSubagents|runtimeFor\(|dispose\(/);
  const settings = read("../src/features/settings/SettingsPage.tsx");
  assert.match(settings, /<AgentSubagentsPage settings=\{settings\} saveSettings=\{saveSettings\}/);
  assert.match(settings, /await api\.setSettings\(nextSettings\);\s*useAppStore\.setState/);
});

test("all eight locales explain the Task-only master switch", () => {
  for (const locale of ["en", "zh-CN", "zh-TW", "ko", "tr", "de", "es", "fr"]) {
    const source = read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    assert.match(source, /allowSubagents["']?:/);
    assert.match(source, /allowSubagentsDescription["']?:.*Task.*[Ss]teering/);
  }
});
