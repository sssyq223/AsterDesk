import assert from "node:assert/strict";
import { register } from "node:module";
import { beforeEach, test } from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { useAppStore: store } = await import("../src/stores/app-store.ts");
const { pruneNavStack } = await import("../src/lib/plugin-page-routing.ts");

const first = { ref: "reports/first", placement: "sidebar" };
const second = { ref: "reports/second", placement: "sidebar" };
const panel = { ref: "reports/panel" };
const get = store.getState;
const route = () => [get().page, get().pluginViewRef];

beforeEach(() => {
  store.setState({ ...store.getInitialState(), pluginViews: [first, second, panel] }, true);
});

test("sidebar pages, conversation and distinct Settings tabs participate in back/forward", () => {
  get().openPluginPage(first.ref);
  get().openPluginPage(first.ref);
  get().openPluginPage(second.ref);
  assert.equal(get().navStack.length, 3);
  assert.deepEqual(route(), ["pluginView", second.ref]);
  get().setPage("plugins");
  assert.deepEqual(route(), ["settings", null]);
  assert.equal(get().settingsTab, "plugins");
  get().setSettingsTab("general");
  get().navBack();
  assert.equal(get().settingsTab, "plugins");
  get().navBack();
  assert.deepEqual(route(), ["pluginView", second.ref]);
  get().navBack();
  assert.deepEqual(route(), ["pluginView", first.ref]);
  get().navBack();
  assert.deepEqual(route(), ["chat", null]);
  get().navForward();
  assert.deepEqual(route(), ["pluginView", first.ref]);
  get().setPage("scheduled");
  assert.deepEqual(route(), ["scheduled", null]);
  assert.equal(get().canNavForward(), false);
});

test("a stale click, panel view or missing reference cannot open a plugin page", () => {
  get().setPage("pulls");
  for (const ref of ["missing", "", panel.ref]) get().openPluginPage(ref);
  assert.deepEqual(route(), ["pulls", null]);
  get().setPage("pluginView");
  assert.deepEqual(route(), ["chat", null]);
  get().openPluginPage(first.ref);
  get().setPage("settings", { record: false });
  assert.deepEqual(route(), ["settings", null]);
});

test("history skips disabled or relocated views even before the guard prunes them", () => {
  get().openPluginPage(first.ref);
  get().openPluginPage(second.ref);
  get().setPage("scheduled");
  store.setState({ pluginViews: [{ ...first, placement: "workPanel" }, panel] });
  get().navBack();
  assert.deepEqual(route(), ["chat", null]);
  get().navForward();
  assert.deepEqual(route(), ["scheduled", null]);
  get().dropStalePluginPages(new Set());
  assert.deepEqual(get().navStack.map(entry => entry.page), ["chat", "scheduled"]);
  assert.equal(get().navIndex, 1);
});

test("revocation replaces the current view with chat and keeps live forward history", () => {
  store.setState({ activeSessionId: "s", navStack: [{ page: "chat", sessionId: "s" }] });
  get().openPluginPage(first.ref);
  get().openPluginPage(second.ref);
  get().navBack();
  store.setState({ pluginViews: [second] });
  get().dropStalePluginPages(new Set([second.ref]));
  assert.deepEqual(route(), ["chat", null]);
  assert.equal(get().canNavBack(), false);
  assert.equal(get().canNavForward(), true);
  get().navForward();
  assert.deepEqual(route(), ["pluginView", second.ref]);
  get().dropStalePluginPages(new Set());
  assert.deepEqual(get().navStack, [{ page: "chat", sessionId: "s" }]);
});

test("an invalid or empty history has a safe fallback", () => {
  const fallback = { page: "chat" };
  for (const stack of [[], [{ page: "pluginView" }]]) {
    assert.deepEqual(pruneNavStack(stack, 10, () => false, fallback), { stack: [fallback], index: 0 });
  }
});

test("session selection clears the page and a late session read does not steal it back", async t => {
  const read = Promise.withResolvers();
  t.mock.method(api, "getSession", () => read.promise);
  get().openPluginPage(first.ref);
  const selected = get().selectSession("session");
  assert.deepEqual(route(), ["chat", null]);
  get().openPluginPage(second.ref);
  read.resolve({ session: { id: "session" }, messages: [] });
  await selected;
  assert.deepEqual(route(), ["pluginView", second.ref]);
});

test("switching projects invalidates old sidebar destinations and pending catalog reads", async t => {
  const read = Promise.withResolvers();
  t.mock.method(api, "listPluginViews", () => read.promise);
  t.mock.method(api, "setProject", async path => ({ workspace: { path, name: "project" } }));
  get().openPluginPage(first.ref);
  const pending = get().refreshPluginViews();
  await get().activateProject("/new");
  assert.deepEqual(route(), ["chat", null]);
  get().openPluginPage(first.ref);
  assert.deepEqual(route(), ["chat", null]);
  read.resolve([first]);
  await pending;
  assert.deepEqual(get().pluginViews, []);
});

for (const failure of [false, true]) {
  test(`a late catalog ${failure ? "failure" : "success"} cannot overwrite a newer list`, async t => {
    const read = Promise.withResolvers();
    const list = t.mock.method(api, "listPluginViews", async () => [second]);
    list.mock.mockImplementationOnce(() => read.promise);
    const pending = get().refreshPluginViews();
    await get().refreshPluginViews();
    if (failure) read.reject(new Error("old catalog"));
    else read.resolve([first]);
    await pending;
    assert.deepEqual(get().pluginViews, [second]);
  });
}
