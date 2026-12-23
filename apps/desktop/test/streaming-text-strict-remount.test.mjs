/*
  Development StrictMode mounts every component twice: it runs the effects,
  runs every cleanup, then runs the effects again. The drain loop in
  useStreamingText holds its pending timer id in a ref, so a cleanup that
  cleared the timeout without releasing the id left the re-run's schedule()
  returning early on a timer that could never fire again. The buffer then
  stayed parked below the target for the rest of the turn, and the answer
  rendered truncated until a newer message took the animation over and the
  hook started returning `target` directly. Production builds never hit this
  because they do not double-invoke effects, which is why an identical file
  behaved differently in dev and in a package.

  The harness below drives the real hook body through that exact sequence.
*/
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { calculateAdaptiveStreamingStep } from "../../../packages/chat-ui/src/streaming-text.ts";

const FRAME_MS = 50;

function hookBody() {
  const text = readFileSync(new URL("../../../packages/chat-ui/src/streaming-text.ts", import.meta.url), "utf8");
  const source = ts.createSourceFile("streaming-text.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = source.statements.find((node) => node.name?.getText(source) === "useStreamingText");
  assert.ok(declaration, "useStreamingText is still a named declaration");
  return declaration.getText(source).replace(/^export\s+/, "");
}

function harness() {
  const compiled = ts.transpileModule(hookBody(), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const slots = [];
  let cursor = 0;

  const useState = (init) => {
    const index = cursor;
    cursor += 1;
    slots[index] ??= { kind: "state", value: typeof init === "function" ? init() : init };
    return [
      slots[index].value,
      (next) => {
        slots[index].value = typeof next === "function" ? next(slots[index].value) : next;
      },
    ];
  };
  const useRef = (init) => {
    const index = cursor;
    cursor += 1;
    slots[index] ??= { kind: "ref", current: init };
    return slots[index];
  };
  const useEffect = (fn, deps) => {
    const index = cursor;
    cursor += 1;
    const slot = slots[index];
    if (!slot) {
      slots[index] = { kind: "effect", deps, fn, cleanup: undefined, pending: true };
      return;
    }
    const changed =
      !deps || !slot.deps || deps.length !== slot.deps.length || deps.some((dep, at) => dep !== slot.deps[at]);
    if (changed) {
      slot.fn = fn;
      slot.deps = deps;
      slot.pending = true;
    }
  };

  const commit = () => {
    for (const slot of slots) {
      if (slot?.kind !== "effect" || !slot.pending) continue;
      slot.pending = false;
      if (slot.cleanup) slot.cleanup();
      slot.cleanup = slot.fn() ?? undefined;
    }
  };

  // An unmount hands every cleanup back before the effects run again.
  const strictRemount = () => {
    for (const slot of slots) {
      if (slot?.kind !== "effect" || !slot.cleanup) continue;
      slot.cleanup();
      slot.cleanup = undefined;
    }
    for (const slot of slots) {
      if (slot?.kind !== "effect" || !slot.fn) continue;
      slot.cleanup = slot.fn() ?? undefined;
    }
  };

  const timers = new Map();
  let sequence = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn) => {
    sequence += 1;
    timers.set(sequence, fn);
    return sequence;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  let clock = 0;
  const nowMilliseconds = () => {
    clock += FRAME_MS;
    return clock;
  };

  const hook = new Function(
    "useState",
    "useRef",
    "useEffect",
    "nowMilliseconds",
    "STREAM_FRAME_MS",
    "MIN_ARRIVAL_INTERVAL_SECONDS",
    "calculateAdaptiveStreamingStep",
    `${compiled}\nreturn useStreamingText;`,
  )(useState, useRef, useEffect, nowMilliseconds, FRAME_MS, 0.01, calculateAdaptiveStreamingStep);

  return {
    render(target, streaming, animate) {
      cursor = 0;
      hook(target, streaming, animate);
      commit();
    },
    strictRemount,
    drain(limit = 4000) {
      let ran = 0;
      while (timers.size > 0 && ran < limit) {
        const first = timers.keys().next().value;
        const fn = timers.get(first);
        timers.delete(first);
        fn();
        ran += 1;
      }
      return ran;
    },
    displayed: () => slots[0].value,
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

const ANSWER = "已在 main() 中新增一行 print。\n\n变更：hello.py 第 7 行\n\n验证通过，输出两行。";

test("the reveal buffer still reaches the target after a dev StrictMode remount", () => {
  const h = harness();
  try {
    // The row appears while the turn is already streaming, so the effect has to
    // schedule while there is no content yet — the case that arms the timer.
    h.render("", true, true);
    h.strictRemount();

    for (let end = 6; end < ANSWER.length; end += 6) {
      h.render(ANSWER.slice(0, end), true, true);
      h.drain();
    }
    h.render(ANSWER, true, true);
    h.drain();

    // The turn finishes. Nothing new will arrive to nudge the buffer again, so
    // a loop that died here leaves the answer truncated for good.
    h.render(ANSWER, false, true);
    h.drain();

    assert.equal(h.displayed(), ANSWER);
  } finally {
    h.restore();
  }
});
