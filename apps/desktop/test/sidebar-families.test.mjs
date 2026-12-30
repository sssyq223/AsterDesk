import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFamilies, createLinkReader, eligibleSidebarIds, visibleFamilyRows,
} from "../src/lib/sidebar-families.ts";

const items = ids => ids.map(id => ({ id }));
const noAttention = () => undefined;
const idsOf = rows => rows.map(row => row.node.session.id);

test("only declared, active in-scope providers group local unpinned history", () => {
  const sessions = [
    { id: "a", projectPath: "/work" }, { id: "b", projectPath: "/other", source: "desktop" },
    { id: "archived", projectPath: "/work" }, { id: "pin", projectPath: "/work" },
    { id: "remote", source: "remote" }, { id: "native", source: "pi-native" }, { id: "temporary" },
  ];
  const read = (...plugins) => [...eligibleSidebarIds(sessions, plugins, new Set(["pin"]), s => s.id === "archived")];
  const global = { enabled: true, sessionCollaborationSidebar: true };
  assert.deepEqual(read({ enabled: true }, { ...global, enabled: false }), []);
  assert.deepEqual(read(global), ["a", "b", "temporary"]);
  assert.deepEqual(read({ ...global, scope: { mode: "projects", projects: ["/work"] } }), ["a"]);
});

test("historical links span 500-ID batches; reordering, misses and new arrivals stay incremental", async () => {
  const ids = Array.from({ length: 503 }, (_, i) => `s${i}`);
  const batches = [];
  let output = Promise.withResolvers();
  const reader = createLinkReader(async batch => {
    batches.push(batch);
    return { links: batch.includes("s0") ? [{ sessionId: "s0", creatorSessionId: "s502" }] : [] };
  }, value => output.resolve(value));
  reader.update(ids);
  const parents = await output.promise;
  assert.deepEqual(batches.map(batch => batch.length), [500, 3]);
  assert.equal(parents.size, ids.length);
  const { roots, nodes } = buildFamilies(items(ids), parents, new Set(ids), noAttention);
  assert.equal(roots.length, 502);
  assert.equal(nodes.get("s0").parent.session.id, "s502");
  assert.deepEqual(idsOf(visibleFamilyRows(roots, new Set(["s502"]))).slice(-2), ["s502", "s0"]);
  output = Promise.withResolvers();
  reader.update([...ids].reverse());
  reader.update([...ids, "new"]);
  assert.equal((await output.promise).size, 504);
  assert.deepEqual(batches.slice(2), [["new"]]);
  output = Promise.withResolvers();
  reader.update(ids.slice(1));
  assert.equal((await output.promise).has("s0"), false);
  output = Promise.withResolvers();
  reader.update(ids);
  assert.equal((await output.promise).get("s0"), "s502");
  assert.deepEqual(batches.at(-1), ["s0"]);
  reader.dispose();
});

test("updates during reads retain only wanted IDs; a disposed reader never publishes", async () => {
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  const batches = [];
  const reader = createLinkReader(batch => {
    batches.push(batch);
    return batches.length === 1 ? first.promise : Promise.resolve({ links: [] });
  }, next.resolve);
  reader.update(["gone", "kept"]);
  reader.update(["kept", "new"]);
  first.resolve({ links: [{ sessionId: "gone", creatorSessionId: "kept" }] });
  assert.deepEqual([...(await next.promise).keys()], ["kept", "new"]);
  assert.deepEqual(batches, [["gone", "kept"], ["new"]]);
  reader.dispose();
  const late = Promise.withResolvers();
  let published = false;
  const other = createLinkReader(() => late.promise, () => { published = true; });
  other.update(["a"]);
  other.dispose();
  late.resolve({ links: [] });
  await late.promise;
  assert.equal(published, false);
});

test("archiving and restoring a parent regroups a cached child without a rescan", async () => {
  const all = items(["parent", "child"]);
  const plugins = [{ enabled: true, sessionCollaborationSidebar: true }];
  let next;
  const batches = [];
  const reader = createLinkReader(async batch => {
    batches.push(batch);
    return { links: batch.includes("child") ? [{ sessionId: "child", creatorSessionId: "parent" }] : [] };
  }, links => next.resolve(links));
  async function project(archived) {
    next = Promise.withResolvers();
    const eligible = eligibleSidebarIds(all, plugins, new Set(), s => archived && s.id === "parent");
    reader.update([...eligible]);
    const { roots } = buildFamilies(all.filter(s => eligible.has(s.id)), await next.promise, eligible, noAttention);
    return idsOf(visibleFamilyRows(roots, new Set()));
  }
  assert.deepEqual(await project(true), ["child"]);
  assert.deepEqual(await project(false), ["parent"]);
  assert.deepEqual(await project(true), ["child"]);
  assert.deepEqual(await project(false), ["parent"]);
  assert.deepEqual(batches, [["child"], ["parent"], ["parent"]]);
  reader.dispose();
});

test("failed batches are not cached as missing links", async t => {
  t.mock.method(console, "warn", () => {});
  let result = Promise.withResolvers();
  let offline = true;
  const reader = createLinkReader(async () => {
    if (offline) throw new Error("offline");
    return { links: [{ sessionId: "child", creatorSessionId: "parent" }] };
  }, value => result.resolve(value));
  reader.update(["child"]);
  assert.equal((await result.promise).size, 0);
  offline = false;
  result = Promise.withResolvers();
  reader.update(["child"]);
  assert.equal((await result.promise).get("child"), "parent");
  reader.dispose();
});

test("nested descendants retain all roots and roll up distinct attention states", () => {
  const ids = ["grandchild", "child", "sibling", "first", "parent", "last"];
  const links = new Map([["grandchild", "child"], ["child", "parent"], ["sibling", "parent"]]);
  const { roots, nodes } = buildFamilies(items(ids), links, new Set(ids),
    id => ({ grandchild: "failed", sibling: "permission" })[id]);
  assert.equal(nodes.get("parent").failed, 1);
  assert.equal(nodes.get("parent").permission, 1);
  assert.deepEqual(idsOf(visibleFamilyRows(roots, new Set())), ["first", "parent", "last"]);
  const rows = visibleFamilyRows(roots, new Set(ids));
  assert.deepEqual(idsOf(rows), ["first", "parent", "child", "grandchild", "sibling", "last"]);
  assert.deepEqual(rows.map(row => row.depth), [0, 0, 1, 2, 1, 0]);
});

test("cycles, missing creators, other projects and ineligible endpoints never swallow rows", () => {
  const ids = ["a", "b", "self", "missing", "separate", "pin", "child"];
  const links = new Map([["a", "b"], ["b", "a"], ["self", "self"], ["missing", "unknown"],
    ["separate", "other-project"], ["pin", "a"], ["child", "pin"]]);
  const eligible = new Set([...ids, "other-project"]);
  eligible.delete("pin");
  const { roots } = buildFamilies(items(ids), links, eligible, noAttention);
  assert.deepEqual(idsOf(visibleFamilyRows(roots, new Set())), ids);
});
