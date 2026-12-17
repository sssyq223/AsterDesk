import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { latestRevealMessageId } from "../src/lib/streaming-text.ts";

const source = readFileSync(new URL("../src/lib/streaming-text.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;

// Execute the real hook with controlled React slots and a deterministic clock.
function harness() {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, timerId = 0, now = 0;
  const react = {
    createContext: value => ({ value }),
    useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = value;
      return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useEffect(effect, deps) {
      const i = cursor++, old = slots[i];
      if (!old || deps.some((value, index) => !Object.is(value, old.deps[index]))) {
        effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
      }
    },
  };
  const module = { exports: {} };
  const nativeRequire = createRequire(import.meta.url);
  vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require: name => name === "react" ? react : nativeRequire(name),
    performance: { now: () => now },
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  return {
    render(target, streaming, animate) {
      cursor = 0;
      const painted = module.exports.useStreamingText(target, streaming, animate);
      for (const effect of effects.splice(0)) effect();
      return painted;
    },
    tick() { now += 50; const callbacks = [...timers.values()]; timers.clear(); for (const callback of callbacks) callback(); },
    get timerCount() { return timers.size; },
  };
}

test("only newest assistant body owns reveal, not old turns or hidden panes", () => {
  const rows = [
    { id: "u", role: "user", content: "ask" },
    { id: "old", role: "assistant", content: "earlier commentary" },
    { id: "new", role: "assistant", content: "latest answer" },
    { id: "tool", role: "tool", content: "result" },
    { id: "thinking", role: "assistant", content: "  " },
  ];
  assert.equal(latestRevealMessageId(rows, true), "new");
  assert.equal(latestRevealMessageId(rows, false), null);
  assert.equal(latestRevealMessageId([], true), null);
});

test("old body snaps to full text in the very first non-owner render and cancels backlog", () => {
  const h = harness(), full = "previous reply ".repeat(30);
  h.render("previous", true, true);
  assert.equal(h.render(full, true, true), "previous");
  assert.equal(h.timerCount, 1);
  assert.equal(h.render(full, false, false), full);
  assert.equal(h.timerCount, 0);
  h.tick();
  assert.equal(h.render(full + " late snapshot", false, false), full + " late snapshot");
  assert.equal(h.timerCount, 0);
});

test("latest body retains smooth terminal drain instead of snapping", () => {
  const h = harness(), full = "new reply ".repeat(30);
  h.render("new", true, true);
  assert.equal(h.render(full, true, true), "new");
  assert.equal(h.render(full, false, true), "new");
  assert.equal(h.timerCount, 1);
  h.tick();
  const displayed = h.render(full, false, true);
  assert.ok(displayed.length > 3 && displayed.length < full.length);
});

test("hidden retained pane catches up and does not replay backlog when revealed", () => {
  const h = harness(), full = "received while hidden ".repeat(30);
  h.render("received", true, true);
  h.render(full, true, true);
  assert.equal(h.render(full, true, false), full);
  assert.equal(h.timerCount, 0);
  assert.equal(h.render(full + " completed", false, false), full + " completed");
  assert.equal(h.render(full + " completed", false, true), full + " completed");
  assert.equal(h.timerCount, 0);
});

test("revealing a frozen hidden pane onto a completed reply snaps immediately without replaying", () => {
  const h = harness(), full = "好的，我已经帮你查好了今天的天气情况，气温适宜，适合出门散步。";
  // Visible while the first chunk arrives, then hidden with the pane's retained
  // transcript frozen at that prefix while the turn finishes in the background.
  h.render("好的", true, true);
  assert.equal(h.render("好的", true, false), "好的");
  assert.equal(h.timerCount, 0);

  // Returning flips animate false -> true in the same render that target jumps
  // to the settled reply. Frame 0 must paint the full reply and arm no drain.
  assert.equal(h.render(full, false, true), full);
  assert.equal(h.timerCount, 0);
  h.tick();
  assert.equal(h.render(full, false, true), full);
  assert.equal(h.timerCount, 0);
});

test("revealing a frozen hidden pane mid-stream snaps to live text then smooths only new tokens", () => {
  const h = harness();
  const mid = "好的，我已经帮你查好了今天的天气情况";
  const more = mid + "，晚间气温略有下降，出门记得带件薄外套。";
  h.render("好的", true, true);
  assert.equal(h.render("好的", true, false), "好的");
  assert.equal(h.timerCount, 0);

  // Returning while still streaming jumps straight to the text received offscreen.
  assert.equal(h.render(mid, true, true), mid);
  assert.equal(h.timerCount, 0);

  // Tokens arriving after return still smooth from the snapped position.
  assert.equal(h.render(more, true, true), mid);
  assert.equal(h.timerCount, 1);
  h.tick();
  const afterTick = h.render(more, true, true);
  assert.ok(afterTick.length > mid.length && afterTick.length <= more.length);
});
