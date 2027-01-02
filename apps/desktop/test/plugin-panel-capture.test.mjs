import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { EventEmitter } from "node:events";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { capturePanelRegion } = await import("../electron/main/plugin-panel-capture.ts");

function fixture() {
  const state = { visible: true, authorized: true, zoom: 1, width: 800, height: 600, destroyed: false, loading: false };
  const calls = [];
  const frame = { url: "file:///plugin/editor.html?q=1", detached: false, framesInSubtree: [] };
  frame.framesInSubtree.push(frame);
  const image = {
    isEmpty: () => false, getSize: () => ({ width: 20, height: 10 }),
    resize(size) { calls.push({ resize: size }); return this; }, toPNG: () => Buffer.from("fixture-png"),
  };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame, isDestroyed: () => state.destroyed, isLoadingMainFrame: () => state.loading,
    navigationHistory: { getEntryAtIndex: () => ({ url: "file:///plugin/editor.html" }) },
    getZoomFactor: () => state.zoom,
    async capturePage(...args) { calls.push(args); return image; },
  });
  const event = { sender, senderFrame: frame };
  const surface = () => state.visible ? { width: state.width, height: state.height } : null;
  return { state, calls, frame, image, sender, event, capture: (rect, now = 1000) => capturePanelRegion(event, rect, surface, () => state.authorized, now) };
}
const rect = { x: 3, y: 4, width: 20, height: 10 };

test("captures only the authenticated guest and returns requested CSS-size PNG", async () => {
  const f = fixture();
  f.state.zoom = 1.5;
  const result = await f.capture(rect);
  assert.deepEqual(f.calls[0], [{ x: 5, y: 6, width: 30, height: 15 }, { stayHidden: true }]);
  assert.deepEqual(result, { dataUrl: `data:image/png;base64,${Buffer.from("fixture-png").toString("base64")}`, width: 20, height: 10, source: "live" });
});

test("strict safe-integer rectangles reject empty/oversized/extra fields before capture", async () => {
  for (const bad of [null, [], {}, { ...rect, extra: 1 }, { ...rect, x: -1 }, { ...rect, x: 0.1 },
    { ...rect, width: 0 }, { ...rect, width: 4097 }, { ...rect, width: 4096, height: 4096 },
    { ...rect, y: Number.MAX_SAFE_INTEGER + 1 }, { ...rect, height: NaN }]) {
    const f = fixture();
    await assert.rejects(f.capture(bad), /invalid capture region/);
    assert.equal(f.calls.length, 0);
  }
});

test("refuses hidden, revoked, subframe, loading and navigated senders", async () => {
  for (const mutate of [f => { f.state.visible = false; }, f => { f.state.authorized = false; },
    f => { f.event.senderFrame = {}; }, f => { f.frame.detached = true; },
    f => { f.state.loading = true; }, f => { f.state.destroyed = true; },
    f => { f.frame.url = "https://example.invalid"; }, f => { f.frame.url = "file:///other.html"; },
    f => { f.frame.framesInSubtree.push({ url: "file:///private.html" }); }]) {
    const f = fixture(); mutate(f);
    await assert.rejects(f.capture(rect), /capture surface not visible|invalid capture sender/);
    assert.equal(f.calls.length, 0);
  }
});

test("permits inert blank/srcdoc descendants but no remote descendants", async () => {
  const f = fixture();
  f.frame.framesInSubtree.push({ url: "about:blank" }, { url: "about:srcdoc" });
  await f.capture(rect);
  f.frame.framesInSubtree.push({ url: "https://example.invalid/frame" });
  await assert.rejects(f.capture(rect, 1250), /invalid capture sender/);
});

test("rejects viewport overflow, invalid zoom, rounded-empty and oversized DIP rectangles", async () => {
  for (const [zoom, region] of [[1, { ...rect, x: 790 }], [0, rect], [NaN, rect],
    [0.01, { x: 0, y: 0, width: 1, height: 1 }], [3, { x: 0, y: 0, width: 2000, height: 1 }]]) {
    const f = fixture(); f.state.zoom = zoom; f.state.width = 10000;
    if (zoom === 1) f.state.width = 800;
    await assert.rejects(f.capture(region), /capture outside viewport|invalid capture region/);
    assert.equal(f.calls.length, 0);
  }
});

test("revocation, visibility and zoom changes during capture discard pixels", async () => {
  for (const mutate of [f => { f.state.authorized = false; }, f => { f.state.visible = false; },
    f => { f.state.zoom = 2; }, f => { f.sender.mainFrame = {}; }, f => { f.state.width = 5; }]) {
    const f = fixture();
    f.sender.capturePage = async () => { mutate(f); return f.image; };
    await assert.rejects(f.capture(rect), /invalid capture sender|capture surface not visible|capture outside viewport|capture unavailable/);
  }
});

test("same sender rate limit rejects without queuing and recovers at 250ms", async () => {
  const f = fixture();
  await f.capture(rect, 1000);
  await assert.rejects(f.capture(rect, 1249), /capture rate limited/);
  await f.capture(rect, 1250);
});

test("bounds concurrent captures per sender and globally then releases failed slots", async () => {
  const a = fixture(), b = fixture(), c = fixture();
  let finishA, failB;
  a.sender.capturePage = () => new Promise(resolve => { finishA = resolve; });
  b.sender.capturePage = () => new Promise((_resolve, reject) => { failB = reject; });
  const pa = a.capture(rect), pb = b.capture(rect);
  const rejectedB = assert.rejects(pb, /external capture failed/);
  await assert.rejects(a.capture(rect, 2000), /capture rate limited/);
  await assert.rejects(c.capture(rect), /capture rate limited/);
  finishA(a.image); failB(new Error("external capture failed"));
  await Promise.all([pa, rejectedB]);
  await c.capture(rect);
});

test("empty pixels are rejected and resized output retains requested dimensions", async () => {
  const f = fixture();
  f.image.getSize = () => ({ width: 40, height: 20 });
  await f.capture(rect);
  assert.deepEqual(f.calls[1], { resize: { width: 20, height: 10 } });
  f.image.isEmpty = () => true;
  await assert.rejects(f.capture(rect, 1250), /capture unavailable/);
  f.image.isEmpty = () => false; f.image.toPNG = () => Buffer.alloc(0);
  await assert.rejects(f.capture(rect, 1500), /capture unavailable/);
});


test("destroyed owners release hung native captures without accepting late pixels", async () => {
  const a = fixture(), b = fixture(), c = fixture();
  let finishA, failB;
  a.sender.capturePage = () => new Promise(resolve => { finishA = resolve; });
  b.sender.capturePage = () => new Promise((_resolve, reject) => { failB = reject; });
  const pa = assert.rejects(a.capture(rect), /capture sender destroyed/);
  const pb = assert.rejects(b.capture(rect), /capture sender destroyed/);
  a.state.destroyed = true; a.sender.emit("destroyed");
  b.state.destroyed = true; b.sender.emit("destroyed");
  await c.capture(rect);
  await Promise.all([pa, pb]);
  assert.equal(a.sender.listenerCount("destroyed"), 0);
  assert.equal(b.sender.listenerCount("destroyed"), 0);
  finishA(a.image); failB(new Error("late capture failure"));
  await Promise.resolve();
  const d = fixture(), e = fixture(), f = fixture();
  let finishD, finishE;
  d.sender.capturePage = () => new Promise(resolve => { finishD = resolve; });
  e.sender.capturePage = () => new Promise(resolve => { finishE = resolve; });
  const pd = d.capture(rect), pe = e.capture(rect);
  await assert.rejects(f.capture(rect), /capture rate limited/);
  finishD(d.image); finishE(e.image);
  await Promise.all([pd, pe]);
});

test("capture deadline rejects but retains native permits until settlement or destruction", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = fixture(), b = fixture(), c = fixture();
  let finishA;
  a.sender.capturePage = () => new Promise(resolve => { finishA = resolve; });
  b.sender.capturePage = () => new Promise(() => {});
  const pa = assert.rejects(a.capture(rect), /capture timed out/);
  const pb = assert.rejects(b.capture(rect), /capture timed out/);
  t.mock.timers.tick(15000);
  await Promise.all([pa, pb]);
  await assert.rejects(c.capture(rect), /capture rate limited/);
  finishA(a.image);
  await Promise.resolve();
  b.state.destroyed = true; b.sender.emit("destroyed");
  await c.capture(rect);
  assert.equal(a.sender.listenerCount("destroyed"), 0);
  assert.equal(b.sender.listenerCount("destroyed"), 0);
  assert.equal(c.sender.listenerCount("destroyed"), 0);
});

test("synchronous native failure cleans up the owner listener and permit", async () => {
  const f = fixture();
  f.sender.capturePage = () => { throw new Error("native failure"); };
  await assert.rejects(f.capture(rect), /native failure/);
  assert.equal(f.sender.listenerCount("destroyed"), 0);
  const a = fixture(), b = fixture();
  await Promise.all([a.capture(rect), b.capture(rect)]);
});
