import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const { buildSync } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const src = fileURLToPath(new URL("../src/", import.meta.url));
const { outputFiles } = buildSync({
  stdin: { contents:
    'export { createCatalogSlice } from "./stores/slices/catalog-slice";' +
    'export { createCatalogRuntime } from "./stores/runtime/catalog-runtime";' +
    'export { api } from "./lib/api";', resolveDir: src },
  bundle: true, platform: "node", format: "cjs", write: false,
});
const module = { exports: {} };
new Function("module", "require", outputFiles[0].text)(module, createRequire(import.meta.url));
const { createCatalogRuntime, createCatalogSlice, api } = module.exports;

function fixture() {
  let state = { providers: ["A", "B", "C", "D"].map(id => ({ id })), providerModels: { A: [], D: [] } };
  const get = () => state;
  const set = update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; };
  Object.assign(state, createCatalogSlice({
    get, set, catalogRuntime: createCatalogRuntime(), decorateSessions: rows => rows,
    withoutRecordKey: (record, id) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== id)),
  }));
  api.listSessions = async () => ({ sessions: [] });
  api.getOnboarding = async () => ({ steps: [] });
  api.listProviders = async () => ({ providers: get().providers });
  api.getSettings = async () => ({});
  return get;
}

test("overlapping removals prune immediately and share one trailing read after all requests settle", async () => {
  const get = fixture();
  const first = Promise.withResolvers();
  let reads = 0;
  api.listSessions = () => ++reads === 1 ? first.promise : Promise.resolve({ sessions: ["fresh"] });
  api.getOnboarding = async () => {
    if (reads === 1) throw new Error("overloaded");
    return { steps: ["fresh"] };
  };
  api.listProviders = api.getSettings = async () => { throw new Error("redundant catalog read"); };
  const pending = ["A", "B", "C"].map(id => get().refreshAfterProviderRemoval(id));
  assert.deepEqual(get().providers, [{ id: "D" }]);
  assert.deepEqual(get().providerModels, { D: [] });
  assert.equal(reads, 1);
  first.resolve({ sessions: ["stale"] });
  await Promise.all(pending);
  assert.equal(reads, 2);
  assert.deepEqual(get().sessions, ["fresh"]);
  assert.deepEqual(get().onboarding.steps, ["fresh"]);
});

test("a full refresh started before removal cannot restore the row or lose other edits", async () => {
  const get = fixture();
  const old = Promise.withResolvers();
  api.listProviders = () => old.promise;
  const pending = get().refreshProviders();
  api.listProviders = async () => ({ providers: [{ id: "B", name: "updated" }] });
  await get().refreshAfterProviderRemoval("A");
  old.resolve({ providers: [{ id: "A" }] });
  await pending;
  assert.deepEqual(get().providers, [{ id: "B", name: "updated" }]);
});

test("a failed trailing read leaves confirmed removals intact and allows recovery", async () => {
  const get = fixture();
  api.getOnboarding = async () => { throw new Error("overloaded"); };
  await assert.rejects(get().refreshAfterProviderRemoval("A"), /overloaded/);
  assert.equal(get().providers.some(p => p.id === "A"), false);
  api.getOnboarding = async () => ({ steps: ["recovered"] });
  await get().refreshAfterProviderRemoval("B");
  assert.deepEqual(get().onboarding.steps, ["recovered"]);
});
