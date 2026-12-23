import { readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { runInNewContext } from "node:vm";
const streamingSource = await readFile(new URL("../../../packages/chat-ui/src/streaming-text.ts", import.meta.url), "utf8");

const transcriptSource = await readTranscriptSource();
const rendererHtml = await readFile(
  new URL("../index.html", import.meta.url),
  "utf8",
);

test("only the latest visible assistant owns buffered reveal, without a duplicate typewriter loop", () => {
  assert.match(transcriptSource, /const displayed = useStreamingText\(\s*message\.content \|\| "",\s*isActive && message\.status === "streaming",\s*animate,/);
  assert.match(transcriptSource, /useContext\(StreamingRevealContext\) === message\.id/);
  assert.match(transcriptSource, /<StreamingRevealContext\.Provider value=\{latestRevealMessageId\(messages, paneVisible && !readingWindow\)\}/);
  assert.doesNotMatch(transcriptSource, /useTypewriter|setVisibleLen|requestAnimationFrame\(tick\)/);
});

// Execute the actual hook with controlled React lifecycle/timer boundaries.
// This is not a second implementation of the adaptive reveal algorithm.
function streamingHarness() {
  const slots = new Map();
  const effects = new Map();
  const timers = new Map();
  let cursor = 0, now = 0, nextTimer = 0, dirty = false;
  let pending = [];
  const react = {
    createContext: value => ({ value }),
    useState(value) {
      const index = cursor++;
      if (!slots.has(index)) slots.set(index, value);
      return [slots.get(index), next => { slots.set(index, next); dirty = true; }];
    },
    useRef(value) {
      const index = cursor++;
      if (!slots.has(index)) slots.set(index, { current: value });
      return slots.get(index);
    },
    useEffect(callback, dependencies) {
      const index = cursor++;
      const previous = effects.get(index);
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        pending.push(() => {
          previous?.cleanup?.();
          effects.set(index, { dependencies, cleanup: callback() });
        });
      }
    },
  };
  const exports = {};
  const code = ts.transpileModule(streamingSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  runInNewContext(code, {
    exports,
    require: name => { assert.equal(name, "react"); return react; },
    performance: { now: () => now },
    setTimeout: (callback, delay) => {
      assert.equal(delay, 50, "one bounded reveal cadence, not a per-character timer");
      timers.set(++nextTimer, { callback, at: now + delay });
      return nextTimer;
    },
    clearTimeout: id => timers.delete(id),
  });
  let args, firstPaint;
  const render = (...next) => {
    args = next;
    let displayed;
    for (let pass = 0; pass < 3; pass++) {
      dirty = false; cursor = 0; pending = [];
      displayed = exports.useStreamingText(...args);
      if (pass === 0) firstPaint = displayed;
      pending.forEach(effect => effect());
      if (!dirty) return displayed;
    }
    assert.fail("the hook must not synchronously rerender forever");
  };
  return {
    latest: exports.latestRevealMessageId,
    render,
    get timerCount() { return timers.size; },
    get firstPaint() { return firstPaint; },
    tick() {
      assert.equal(timers.size, 1, "bursts must share one pending drain");
      const [id, timer] = timers.entries().next().value;
      timers.delete(id); now = timer.at; timer.callback();
      return render(...args);
    },
    unmount() { effects.forEach(effect => effect.cleanup?.()); },
  };
}

test("buffered reveal coalesces bursts, drains terminal tails and resets non-append content", () => {
  const h = streamingHarness();
  const rows = [{ id: "old", role: "assistant", content: "old answer" },
    { id: "user", role: "user", content: "new request" },
    { id: "empty", role: "assistant", content: "  " }];
  assert.equal(h.latest(rows, true), "old");
  assert.equal(h.latest(rows, false), null);
  assert.equal(h.latest([...rows, { id: "new", role: "assistant", content: "new answer" }], true), "new");
  assert.equal(h.render("", true, true), "");
  let target = "answer ".repeat(20);
  assert.equal(h.render(target, true, true), "", "a live burst enters the buffer");
  target += "tail ".repeat(10);
  assert.equal(h.render(target, true, true), "");
  assert.equal(h.timerCount, 1);
  const first = h.tick();
  assert.ok(first.length > 0 && first.length < target.length);
  assert.ok(target.startsWith(first));
  h.render(target, false, true);
  let previous = first;
  for (let frame = 0; frame < 400 && h.timerCount; frame++) {
    const next = h.tick();
    assert.ok(next.length >= previous.length && target.startsWith(next));
    previous = next;
  }
  assert.equal(previous, target, "terminal content must not lose the buffered tail");
  assert.equal(h.timerCount, 0, "a drained terminal answer stops scheduling");
  assert.equal(h.render("replacement", false, true), "replacement");
  assert.equal(h.timerCount, 0, "non-append replacement cancels the old backlog");
  h.render("replacement more", true, true);
  assert.equal(h.timerCount, 1);
  assert.equal(h.render("replacement more latest", true, false), "replacement more latest", "old/hidden owners show authoritative content immediately");
  assert.equal(h.firstPaint, "replacement more latest", "ownership loss must not paint a stale frame before effects");
  assert.equal(h.timerCount, 0, "losing reveal ownership cancels the timer");
  h.render("replacement more latest streaming", true, true);
  assert.equal(h.timerCount, 1);
  h.unmount();
  assert.equal(h.timerCount, 0, "unmount cleans up the owned timer");
});

test("renderer CSP permits only local and bundled data fonts", () => {
  // `plugin-asset:` is host-owned and package-scoped — it serves only files a
  // loaded plugin declared — so a contributed theme font is still a local load.
  assert.match(rendererHtml, /font-src 'self' data: plugin-asset:;/);
  assert.doesNotMatch(rendererHtml, /font-src[^;]*https?:/);
});
