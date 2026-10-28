import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { createSessionLinkRecovery } = await import("../electron/main/session-link-recovery.ts");

async function fixture(t) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "link-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "a.md"), "test");
  return root;
}
function harness(root, overrides = {}) {
  let picks = 0;
  let allowed = true;
  const match = path => ({ root: "external", absolutePath: path, relativePath: "a.md", matchedBy: "exact-absolute" });
  const run = createSessionLinkRecovery({
    resolve: async ref => isAbsolute(ref) ? match(ref) : null,
    canPreviewExternal: async () => allowed,
    chooseDirectory: async () => { picks++; return root; },
    ...overrides,
  });
  return { run, picks: () => picks, deny: () => { allowed = false; } };
}
test("background verification never asks for a directory", async t => {
  const h = harness(await fixture(t));
  assert.equal((await h.run("docs/a.md", "one", false)).match, null);
  assert.equal(h.picks(), 0);
});
test("explicit recovery resolves the exact path and remembers only this session/ref", async t => {
  const root = await fixture(t), h = harness(root);
  assert.equal((await h.run("docs/a.md", "one", true)).match.absolutePath, join(root, "docs", "a.md"));
  await h.run("docs/a.md", "one", true);
  assert.equal(h.picks(), 1);
  assert.equal((await h.run("docs/a.md", "two", false)).match, null);
  assert.equal((await h.run("a.md", "one", false)).match, null);
  await h.run("docs/a.md", "two", true);
  assert.equal(h.picks(), 2);
});
test("missing or shortened paths never search a selected directory", async t => {
  const h = harness(await fixture(t));
  assert.equal((await h.run("a.md", "one", true)).match, null);
});
test("cancel is a distinct non-error result", async t => {
  const h = harness(await fixture(t), { chooseDirectory: async () => undefined });
  assert.deepEqual(await h.run("docs/a.md", "one", true), { match: null, cancelled: true });
});
test("no session, denied permission and unsafe refs never prompt", async t => {
  const h = harness(await fixture(t), { resolve: async () => null });
  for (const ref of ["../docs/a.md", "C:a.md", "https://example.com/a.md", "\\\\server\\a.md", "/a.md"])
    assert.equal((await h.run(ref, "one", true)).match, null);
  await h.run("docs/a.md", undefined, true);
  h.deny();
  await h.run("docs/a.md", "one", true);
  assert.equal(h.picks(), 0);
});
test("permission revocation invalidates cached choices", async t => {
  const h = harness(await fixture(t));
  assert.ok((await h.run("docs/a.md", "one", true)).match);
  h.deny();
  assert.equal((await h.run("docs/a.md", "one", true)).match, null);
  assert.equal(h.picks(), 1);
});
test("permission is rechecked after choosing a directory", async t => {
  const root = await fixture(t);
  let allowed = true;
  const h = harness(root, {
    canPreviewExternal: async () => allowed,
    chooseDirectory: async () => { allowed = false; return root; },
  });
  assert.equal((await h.run("docs/a.md", "one", true)).match, null);
});
test("concurrent clicks share the same picker", async t => {
  const root = await fixture(t);
  let picks = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness(root, { chooseDirectory: async () => { picks++; await gate; return root; } });
  const a = h.run("docs/a.md", "one", true), b = h.run("docs/a.md", "one", true);
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.ok((await a).match); assert.ok((await b).match);
  assert.equal(picks, 1);
});
test("symlink escape is rejected after canonicalization", async t => {
  const root = await fixture(t), outside = await fixture(t);
  await symlink(outside, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const h = harness(root);
  assert.equal((await h.run("escape/docs/a.md", "one", true)).match, null);
});
test("existing normal matches preserve the original behavior without prompting", async t => {
  const existing = { root: "workspace", absolutePath: "a", relativePath: "a", matchedBy: "exact-relative" };
  const h = harness(await fixture(t), { resolve: async () => existing });
  assert.equal((await h.run("a", "one", true)).match, existing);
  assert.equal(h.picks(), 0);
});

test("decorated references share the same exact target", async t => {
  const root = await fixture(t), h = harness(root);
  assert.equal((await h.run('@"docs/a.md:12:3"', "one", true)).match.absolutePath, join(root, "docs", "a.md"));
  await h.run("docs/a.md", "one", true);
  assert.equal(h.picks(), 1);
});
