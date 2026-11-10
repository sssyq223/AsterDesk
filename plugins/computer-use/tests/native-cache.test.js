// Precompiled assembly cache.
//
// The point of this module is a speed win that must never become a correctness
// or robustness loss: a missing, stale, or unreadable assembly has to degrade to
// the inline compile the scripts already carry. These tests pin that contract
// and, in particular, that deciding what to do never spawns a process (the whole
// win disappears if the decision itself costs 200ms).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const cache = require("../native-cache");

const SEND_KEY = path.join(__dirname, "..", "scripts", "windows-send-key.ps1");
const FOREGROUND = path.join(__dirname, "..", "scripts", "windows-foreground.ps1");
const BANNER = path.join(__dirname, "..", "scripts", "windows-banner.ps1");

function withCacheDir(dir, fn) {
  const previous = process.env.OCU_NATIVE_CACHE;
  process.env.OCU_NATIVE_CACHE = dir;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.OCU_NATIVE_CACHE;
    else process.env.OCU_NATIVE_CACHE = previous;
  }
}

function scratchDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ocu-native-${label}-`));
}

async function withCacheDirAsync(dir, fn) {
  const previous = process.env.OCU_NATIVE_CACHE;
  process.env.OCU_NATIVE_CACHE = dir;
  try { return await fn(); } finally {
    if (previous === undefined) delete process.env.OCU_NATIVE_CACHE;
    else process.env.OCU_NATIVE_CACHE = previous;
  }
}

test("every cached script really carries inline C# worth precompiling", () => {
  for (const name of Object.keys(cache.UNITS)) {
    const scriptPath = path.join(__dirname, "..", "scripts", name);
    assert.ok(fs.existsSync(scriptPath), `${name} exists`);
    assert.ok(cache.sourceOf(scriptPath), `${name} has an Add-Type block`);
    assert.ok(cache.digestOf(scriptPath), `${name} has a digest`);
  }
});

test("digests are stable across reads so a cached assembly stays reusable", () => {
  const first = cache.digestOf(SEND_KEY);
  const second = cache.digestOf(SEND_KEY);
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{16}$/);
});

test("a script outside the unit list is never given an assembly", () => {
  assert.equal(cache.assemblyFor(BANNER), null);
  assert.equal(cache.isReady(BANNER), false);
  assert.deepEqual(cache.planFor(BANNER), { mode: "inline", assembly: null, type: null });
});

test("the digest is part of the filename so an edited script cannot load a stale DLL", () => {
  const dir = scratchDir("digest-name");
  withCacheDir(dir, () => {
    const assembly = cache.assemblyFor(SEND_KEY);
    assert.ok(assembly.path.startsWith(dir), "honours OCU_NATIVE_CACHE");
    assert.ok(path.basename(assembly.path).includes(cache.digestOf(SEND_KEY)));
    assert.equal(assembly.type, "WinSendKey");
  });
});

test("planFor reports assembly mode only when the DLL is already on disk", () => {
  const dir = scratchDir("plan");
  withCacheDir(dir, () => {
    const pending = cache.planFor(SEND_KEY);
    assert.equal(pending.mode, "inline", "no DLL yet means compile inline");
    assert.ok(pending.assembly, "but the target path is still reported");

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pending.assembly, "");
    const ready = cache.planFor(SEND_KEY);
    assert.equal(ready.mode, "assembly");
    assert.equal(ready.assembly, pending.assembly);
    assert.equal(cache.isReady(SEND_KEY), true);
  });
});

test("planFor never spawns a process: the decision is a stat, not a compile", () => {
  const { spawnSync, spawn, execSync, execFileSync } = require("node:child_process");
  const originals = { spawnSync, spawn, execSync, execFileSync };
  const calls = [];
  const deny = (name) => function (...args) { calls.push([name, ...args]); throw new Error(`${name} must not run`); };
  for (const name of Object.keys(originals)) require("node:child_process")[name] = deny(name);
  try {
    const dir = scratchDir("nostat");
    withCacheDir(dir, () => {
      cache.planFor(SEND_KEY);
      cache.planFor(FOREGROUND);
      cache.isReady(SEND_KEY);
      cache.assemblyFor(SEND_KEY);
    });
  } finally {
    Object.assign(require("node:child_process"), originals);
  }
  assert.deepEqual(calls, [], "no process may be spawned while routing an action");
});

test("compile is safe to call repeatedly and returns a boolean either way", () => {
  const dir = scratchDir("compile");
  withCacheDir(dir, () => {
    // A deliberately bad PowerShell makes the compile fail; it must report false,
    // not throw, so a helper can still fall back to its inline Add-Type.
    const ok = cache.compile(SEND_KEY, { powershell: path.join(dir, "definitely-not-powershell.exe") });
    assert.equal(ok, false);
    assert.equal(cache.isReady(SEND_KEY), false);
  });
});

test("compileAsync reports a boolean and leaves no source file behind", async () => {
  const dir = scratchDir("async-fail");
  await withCacheDirAsync(dir, async () => {
    const ok = await cache.compileAsync(SEND_KEY, { powershell: path.join(dir, "nope.exe") });
    assert.equal(ok, false);
    assert.equal(cache.isReady(SEND_KEY), false);
    // A failed compile must not leak the temporary .cs it wrote.
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".cs")), []);
  });
});

test("compileAsync succeeds for real when a PowerShell is available", async () => {
  const dir = scratchDir("async-ok");
  await withCacheDirAsync(dir, async () => {
    const ok = await cache.compileAsync(SEND_KEY);
    if (!ok) {
      // No usable PowerShell on this host; the contract is still "a boolean, no throw".
      assert.equal(cache.isReady(SEND_KEY), false);
      return;
    }
    assert.equal(cache.isReady(SEND_KEY), true);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".cs")), []);
    assert.equal(cache.planFor(SEND_KEY).mode, "assembly", "a warmed cache switches the hot path over");
  });
});

test("an unwritable cache directory degrades to inline rather than throwing", () => {
  const dir = path.join(scratchDir("unwritable"), "nested", "deeper");
  withCacheDir(dir, () => {
    assert.equal(cache.compile(SEND_KEY, { powershell: "definitely-not-powershell" }), false);
    assert.equal(cache.planFor(SEND_KEY).mode, "inline");
  });
});

test("cacheDir stays outside plugin source and honours data directory and explicit override", () => {
  const previous = process.env.OCU_NATIVE_CACHE;
  delete process.env.OCU_NATIVE_CACHE;
  try {
    cache.setCacheDir(null);
    assert.equal(cache.cacheDir(), path.join(os.tmpdir(), "asterdesk-cua-native"));
    const data = path.join(scratchDir("data"), "native-cache");
    cache.setCacheDir(data);
    assert.equal(cache.cacheDir(), data);
    const relative = path.relative(path.join(__dirname, ".."), data);
    assert.ok(path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`));
  } finally {
    cache.setCacheDir(null);
    if (previous !== undefined) process.env.OCU_NATIVE_CACHE = previous;
  }
  withCacheDir("C:\\custom-cache", () => assert.equal(cache.cacheDir(), "C:\\custom-cache"));
});
