import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const catalogModule = {};
new Function(
  "exports",
  ts.transpileModule(
    readFileSync(new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText,
)(catalogModule);
const interpolate = (text, values) =>
  String(text).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values?.[name] ?? ""));
const translate = (key, values) => {
  const found = key.split(".").reduce((value, part) => value?.[part], catalogModule.en);
  return found === undefined ? key : interpolate(found, values);
};

// Render the real settings card and drain its effects. Only the host API, the
// settings primitives, and the i18n boundary are replaced.
function harness({ settings, failSet = false, pendingSet = null, failGet = false, pendingGets = null }) {
  const slots = [];
  const calls = [];
  let cursor = 0;
  let tree;
  const state = { ...settings };
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback(callback, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        slots[index] = { deps, callback };
      }
      return slots[index].callback;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        slots[index] = { deps };
        effect();
      }
    },
  };
  const api = {
    async memorySettingsGet() {
      if (failGet) { failGet = false; throw new Error("settings unavailable"); }
      if (pendingGets) {
        let resolve;
        pendingGets.push({ promise: new Promise((yes) => { resolve = yes; }), resolve });
        return pendingGets.at(-1).promise;
      }
      return { ...state, sessionIds: [...state.sessionIds] };
    },
    async memorySettingsSet(args) {
      calls.push({ ...args });
      if (pendingSet) await pendingSet.promise;
      if (failSet) throw new Error("host rejected the change");
      // The host merges a partial update; ids it pruned are returned here.
      if (typeof args.profileDigest === "boolean") state.profileDigest = args.profileDigest;
      if (typeof args.enabled === "boolean") state.enabled = args.enabled;
      if (args.sessionIds) state.sessionIds = [...args.sessionIds];
      if (args.sessionIds) state.sessionIds = state.sessionIds.filter((id) => id !== "stale");
      return { ...state, sessionIds: [...state.sessionIds] };
    },
  };
  const jsx = (type, props) => ({ type, props });
  const require = (name) => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    if (name === "react-i18next") return { useTranslation: () => ({ t: translate }) };
    if (name === "../../lib/api") return { api };
    if (name === "../../components/ui") {
      return { Button: "Button", cx: (...values) => values.flat().filter(Boolean).join(" ") };
    }
    if (name === "./primitives") return { SettingsRow: "SettingsRow" };
    throw new Error(`Unexpected test import: ${name}`);
  };
  const exported = {};
  const source = readFileSync(new URL("../src/features/settings/memory-section.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("require", "exports", code)(require, exported);

  const props = { onOpenManager: () => calls.push({ action: "open-manager" }) };
  const render = () => { cursor = 0; tree = exported.MemorySettingsCard(props); return tree; };
  const flush = async () => {
    for (let pass = 0; pass < 4; pass++) {
      render();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  const walk = (root) => {
    if (Array.isArray(root)) return root.flatMap(walk);
    if (!root || typeof root !== "object") return [];
    // Settings rows carry their copy in a `description` prop, so descend into
    // every element-valued prop rather than only `children`.
    return [root, ...Object.values(root.props ?? {}).flatMap((value) => (typeof value === "object" ? walk(value) : []))];
  };
  const text = (root) => {
    if (root == null || typeof root === "boolean") return "";
    if (typeof root !== "object") return String(root);
    if (Array.isArray(root)) return root.map(text).join("");
    return text(root.props?.children);
  };
  const nodes = () => walk(tree);
  return {
    calls,
    nodes,
    text,
    flush,
    rowOf: (title) => nodes().find((node) => node.type === "SettingsRow" && node.props.title === title),
    switchOf: () => nodes().find((node) => node.props?.role === "switch"),
  };
}

test("the application-wide memory switch keeps the enrollment list intact", async () => {
  const h = harness({ settings: { enabled: true, sessionIds: ["a", "b"] } });
  await h.flush();
  const row = h.rowOf("Memory enabled");
  assert.ok(row, "the master switch has its own settings row");
  assert.match(h.text(row.props.description), /Applies to every enrolled conversation \(2 now\)/);

  const toggle = h.switchOf();
  assert.equal(toggle.props["aria-checked"], true);
  toggle.props.onClick();
  await h.flush();
  assert.deepEqual(h.calls.at(-1), { enabled: false }, "only the field this card owns is submitted");
  assert.equal(h.switchOf().props["aria-checked"], false);

  h.switchOf().props.onClick();
  await h.flush();
  assert.deepEqual(h.calls.at(-1), { enabled: true });
});

test("a rejected switch change rolls back and reports the error inline", async () => {
  const h = harness({ settings: { enabled: true, sessionIds: [] }, failSet: true });
  await h.flush();
  h.switchOf().props.onClick();
  await h.flush();
  assert.equal(h.switchOf().props["aria-checked"], true, "the switch reflects stored state after a failure");
  const error = h.nodes().find((node) => String(node.props?.className).includes("settings-inline-error"));
  assert.equal(h.text(error), "host rejected the change");
});

test("opening the record manager stays available next to the switch", async () => {
  const h = harness({ settings: { enabled: false, sessionIds: [] } });
  await h.flush();
  const button = h.nodes().find((node) => node.type === "Button");
  assert.equal(h.text(button), "Manage memories");
  button.props.onClick();
  assert.deepEqual(h.calls.at(-1), { action: "open-manager" });
});

test("a failed load offers a retry instead of a dead switch", async () => {
  const h = harness({ settings: { enabled: true, sessionIds: ["a"] }, failGet: true });
  await h.flush();
  assert.equal(h.switchOf().props.disabled, true, "an unknown state does not pretend to be off");
  const alert = h.nodes().find((node) => node.props?.role === "alert");
  assert.equal(h.text(alert), "settings unavailableRetry");
  const retry = h.nodes().find((node) => node.type === "Button" && h.text(node) === "Retry");
  retry.props.onClick();
  await h.flush();
  assert.equal(h.switchOf().props.disabled, false);
  assert.equal(h.switchOf().props["aria-checked"], true);
});

test("a second click while a write is in flight is ignored", async () => {
  const pending = (() => {
    let resolve;
    const promise = new Promise((yes) => { resolve = yes; });
    return { promise, resolve };
  })();
  const h = harness({ settings: { enabled: true, sessionIds: ["a"] }, pendingSet: pending });
  await h.flush();
  h.switchOf().props.onClick();
  h.switchOf().props.onClick();
  pending.resolve();
  await h.flush();
  assert.equal(h.calls.filter((call) => "enabled" in call).length, 1, "one write per click");
  assert.deepEqual(h.calls.at(-1), { enabled: false });
});

test("a superseded load cannot overwrite the newest state", async () => {
  const pendingGets = [];
  const h = harness({ settings: { enabled: true, sessionIds: ["a"] }, failGet: true, pendingGets });
  await h.flush();
  const retry = () => h.nodes().find((node) => node.type === "Button" && h.text(node) === "Retry");
  retry().props.onClick();
  await h.flush();
  assert.equal(retry().props.disabled, true, "Retry is inert while its request is open");
  retry().props.onClick();
  await h.flush();

  pendingGets[1].resolve({ enabled: false, sessionIds: ["a", "b"] });
  await h.flush();
  pendingGets[0].resolve({ enabled: true, sessionIds: [] });
  await h.flush();

  assert.equal(h.switchOf().props["aria-checked"], false, "the newest response wins");
  assert.match(h.text(h.rowOf("Memory enabled").props.description), /\(2 now\)/);
});

test("profile digest is opt-in and independent of worker enrollment", async () => {
  const h = harness({ settings: { enabled: false, sessionIds: ["worker"] } });
  await h.flush();
  const toggle = () => h.nodes().find(n => n.props?.["aria-label"] === "Suggest personal preferences");
  assert.equal(toggle().props["aria-checked"], false);
  toggle().props.onClick();
  await h.flush();
  assert.deepEqual(h.calls, [{ profileDigest: true }]);
  assert.equal(toggle().props["aria-checked"], true);
  assert.equal(h.switchOf().props["aria-checked"], false);
});
