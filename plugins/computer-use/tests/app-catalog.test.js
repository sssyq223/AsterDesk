const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../app-catalog");

const entry = (names, target, exe) => ({
  names: Array.isArray(names) ? names : [names],
  path: target,
  exe: exe || target.split(/[\\/]/).pop(),
});

test("an exact display name outranks a prefix and a substring", () => {
  const entries = [
    entry("网易云音乐助手", "D:/x/helper2.exe"),
    entry("网易云音乐卸载", "D:/x/uninst.exe"),
    entry("网易云音乐", "D:\\网易云音乐\\CloudMusic\\cloudmusic.exe"),
  ];
  const scored = catalog.matchCatalog("网易云音乐", entries);
  assert.equal(scored[0].path, "D:\\网易云音乐\\CloudMusic\\cloudmusic.exe");
  assert.equal(scored[0].score, 100);
  assert.ok(scored.length >= 2);
});

test("installers, updaters and crash reporters are demoted", () => {
  const entries = [
    entry("网易云音乐", "D:/CloudMusic/uninst.exe"),
    entry("网易云音乐", "D:/CloudMusic/setup.exe"),
    entry("网易云音乐", "D:/CloudMusic/cloudmusic.exe"),
  ];
  const scored = catalog.matchCatalog("网易云音乐", entries);
  assert.equal(scored[0].path, "D:/CloudMusic/cloudmusic.exe");
  const demoted = scored.find((item) => item.exe === "uninst.exe");
  assert.equal(demoted.score, 60, "an exact-name installer still loses 40 points");
});

test("the executable stem is a strong match on its own", () => {
  const entries = [entry("网易云", "D:/CloudMusic/cloudmusic.exe")];
  const byExe = catalog.matchCatalog("cloudmusic", entries);
  assert.equal(byExe[0].path, "D:/CloudMusic/cloudmusic.exe");
  assert.ok(byExe[0].score >= 50);
});

test("matching ignores case, spacing and separators", () => {
  const entries = [entry("Visual Studio Code", "C:/vsc/Code.exe")];
  for (const query of ["visualstudiocode", "  VISUAL studio code ", "Visual-Studio-Code"]) {
    const scored = catalog.matchCatalog(query, entries);
    assert.equal(scored[0]?.path, "C:/vsc/Code.exe", `query ${JSON.stringify(query)}`);
  }
});

test("an unknown name matches nothing instead of guessing", () => {
  const entries = [entry("网易云音乐", "D:/CloudMusic/cloudmusic.exe")];
  assert.deepEqual(catalog.matchCatalog("完全不存在的东西", entries), []);
  assert.deepEqual(catalog.matchCatalog("", entries), []);
  assert.deepEqual(catalog.matchCatalog("   ", entries), []);
});

test("stems strip the extension and the directory", () => {
  assert.equal(catalog.displayStem("D:/网易云音乐/CloudMusic/cloudmusic.exe"), "cloudmusic");
  assert.equal(catalog.exeStem("D:/CloudMusic/cloudmusic.exe"), "cloudmusic");
  assert.equal(catalog.exeStem("D:/CloudMusic/CloudMusic.EXE"), "cloudmusic");
  assert.equal(catalog.normText("  网易云 音乐  "), "网易云音乐");
  assert.equal(catalog.normText("CloudMusic.lnk"), "cloudmusic");
});

test("building entries merges duplicate targets and keeps every name", () => {
  const entries = catalog.buildEntries([
    { kind: "apppath", exe: "cloudmusic.exe", path: "D:\\CloudMusic\\cloudmusic.exe" },
    { kind: "lnk", name: "网易云音乐", path: "D:\\CloudMusic\\cloudmusic.exe" },
    { kind: "lnk", name: "NetEase Cloud Music", path: "D:\\CloudMusic\\cloudmusic.exe" },
  ]);
  assert.equal(entries.length, 1);
  const names = entries[0].names.join("|").toLowerCase();
  assert.match(names, /网易云音乐/);
  assert.match(names, /cloudmusic/);
});

test("a malformed registry blob yields no entries instead of throwing", () => {
  assert.deepEqual(catalog.buildEntries(null), []);
  assert.deepEqual(catalog.buildEntries([]), []);
  assert.deepEqual(catalog.buildEntries([{ kind: "lnk" }]), []);
});

// --- the three sources the scan is meant to read ----------------------------
// Each of these was broken in a way that produced no error and no data, so the
// tests pin the observable outcome rather than the implementation.

test("an uninstall record contributes its DisplayName to the entry", () => {
  // The localized product name lives only in the uninstall keys for an app with
  // no Start-menu shortcut. Dropping this kind -- which the entry builder did --
  // left every name derived from a filename, so 网易云音乐 could never match.
  const entries = catalog.buildEntries([
    { kind: "uninstall", name: "网易云音乐", path: "D:\\CloudMusic\\cloudmusic.exe" },
  ]);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].names.includes("网易云音乐"));
  assert.equal(catalog.matchCatalog("网易云音乐", entries)[0].score, 100);
});

test("an uninstall record and an app-path record for one exe become one entry", () => {
  // Both sources describe the same program; merging keeps every name and avoids
  // two competing entries that would both score 100.
  const entries = catalog.buildEntries([
    { kind: "apppath", exe: "cloudmusic.exe", path: "D:\\CloudMusic\\cloudmusic.exe" },
    { kind: "uninstall", name: "网易云音乐", path: "D:\\CloudMusic\\cloudmusic.exe" },
  ]);
  assert.equal(entries.length, 1);
  for (const name of ["cloudmusic.exe", "cloudmusic", "网易云音乐"]) {
    assert.ok(entries[0].names.includes(name), `expected ${name} in ${entries[0].names}`);
  }
});

test("the scan asks the shell for its folders instead of reading the environment", () => {
  // The plugin host runs every plugin with a curated environment that has no
  // ProgramData and no AppData, so a scan built on those two variables found zero
  // shortcuts from the day it was written -- silently, because the scan swallows
  // errors. [Environment]::GetFolderPath resolves the same folders through the
  // shell and returns them with every variable stripped.
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "app-catalog.js"), "utf8");
  // Comments are allowed to name the old variables -- that is how the fix is
  // documented. What must not do it is the code, so drop //-comments first.
  const code = source.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
  assert.match(code, /\[Environment\]::GetFolderPath/);
  assert.doesNotMatch(code, /\$env:ProgramData/);
  assert.doesNotMatch(code, /\$env:AppData/);
  // And the uninstall hive is part of the scan, not just its comment.
  assert.match(code, /CurrentVersion\\\\Uninstall/);
});

test("a cache written by an older build is not trusted", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-catalog-"));
  try {
    catalog.setCacheDir(dir);
    // Version 1 is the shape that shipped before the scan was fixed: it was built
    // without the Start-menu shortcuts and without the uninstall names, and the
    // TTL would keep it alive for six hours after an upgrade. The literal is
    // deliberate -- writing CACHE_VERSION - 1 here would follow the constant and
    // stop catching a build that forgets to bump it.
    fs.writeFileSync(path.join(dir, "app-catalog.json"), JSON.stringify({
      version: 1,
      builtAt: Date.now(),
      entries: [{ path: "D:\\CloudMusic\\cloudmusic.exe", exe: "cloudmusic.exe", names: ["cloudmusic"], launch_name: "cloudmusic" }],
    }));
    assert.ok(catalog.CACHE_VERSION > 1, "the sources changed, so the version must have");
    assert.deepEqual(catalog.peekCatalog(), [], "a stale version must be discarded");
  } finally {
    catalog.setCacheDir(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
