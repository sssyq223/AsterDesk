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
