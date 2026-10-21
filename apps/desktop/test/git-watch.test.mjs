import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { GitProjectWatcher } = await import("../electron/main/git-watch.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Watching is asynchronous: poll until `check` holds or the budget runs out. */
async function until(check, budget = 3000) {
  const started = Date.now();
  while (Date.now() - started < budget) {
    if (check()) return true;
    await sleep(40);
  }
  return check();
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), "asterdesk-gitwatch-"));
  mkdirSync(join(root, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, ".git", "index"), "initial");
  return root;
}

test("a commit shaped change under .git notifies the listener once per burst", async () => {
  const root = repo();
  const hits = [];
  const watcher = new GitProjectWatcher((path) => hits.push(path));
  try {
    watcher.watch(root);
    // A real commit rewrites the index and moves a ref almost together. One
    // notification per burst is the whole point: a per-event refresh would run
    // `git status` several times for a single commit.
    writeFileSync(join(root, ".git", "index"), "staged");
    appendFileSync(join(root, ".git", "refs", "heads", "main"), "abc123\n");
    assert.ok(await until(() => hits.length > 0), "no watcher event arrived");
    await sleep(600);
    assert.equal(hits.length, 1, `expected one coalesced event, got ${hits.length}`);
    assert.equal(hits[0].replace(/\\/g, "/").replace(/\/+$/, ""), root.replace(/\\/g, "/"));
  } finally {
    watcher.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock files and object churn do not wake the renderer", async () => {
  const root = repo();
  const hits = [];
  const watcher = new GitProjectWatcher((path) => hits.push(path));
  try {
    watcher.watch(root);
    mkdirSync(join(root, ".git", "objects", "ab"), { recursive: true });
    writeFileSync(join(root, ".git", "index.lock"), "");
    writeFileSync(join(root, ".git", "objects", "ab", "cdef0123"), "blob");
    await sleep(700);
    assert.deepEqual(hits, [], "noise must not trigger a refresh");
  } finally {
    watcher.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("watching the same root twice keeps one entry and unwatch stops events", async () => {
  const root = repo();
  const hits = [];
  const watcher = new GitProjectWatcher((path) => hits.push(path));
  try {
    watcher.watch(root);
    watcher.watch(root);
    writeFileSync(join(root, ".git", "index"), "one");
    assert.ok(await until(() => hits.length > 0), "no watcher event arrived");
    await sleep(500);
    assert.equal(hits.length, 1, "a duplicate watch must not double-fire");

    watcher.unwatch(root);
    const before = hits.length;
    writeFileSync(join(root, ".git", "index"), "two");
    await sleep(700);
    assert.equal(hits.length, before, "unwatch must stop notifications");
  } finally {
    watcher.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing .git directory is tolerated and starts no watcher", async () => {
  const root = mkdtempSync(join(tmpdir(), "asterdesk-gitwatch-plain-"));
  const hits = [];
  const watcher = new GitProjectWatcher((path) => hits.push(path));
  try {
    // Not a repository: the panel still mounts, so this must not throw.
    watcher.watch(root);
    writeFileSync(join(root, "notes.txt"), "hello");
    await sleep(700);
    // The plain working tree is still watched, so an edit may notify; what must
    // not happen is a crash or a notification for a path we never watched.
    for (const hit of hits) assert.equal(hit.replace(/\\/g, "/"), root.replace(/\\/g, "/"));
  } finally {
    watcher.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("switching projects replaces the watch instead of accumulating them", async () => {
  const first = repo();
  const second = repo();
  const hits = [];
  const watcher = new GitProjectWatcher((path) => hits.push(path));
  try {
    watcher.watch(first);
    watcher.watch(second);
    // The previous project is no longer the panel's project, so its events must
    // stop: otherwise every project visited leaks a recursive watcher.
    writeFileSync(join(first, ".git", "index"), "stale");
    await sleep(700);
    assert.deepEqual(hits, [], "the replaced project must not notify");

    writeFileSync(join(second, ".git", "index"), "live");
    assert.ok(await until(() => hits.length > 0), "the current project must notify");
  } finally {
    watcher.dispose();
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});
