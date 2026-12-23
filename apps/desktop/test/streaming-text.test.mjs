import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateAdaptiveStreamingStep,
  segmentStreamingText,
} from "../../../packages/chat-ui/src/streaming-text.ts";

test("adaptive streaming drains a burst without exposing it in one frame", () => {
  const step = calculateAdaptiveStreamingStep({
    backlog: 120,
    rate: 8,
    elapsedSeconds: 0.05,
    carry: 0,
  });
  assert.ok(step.advance > 0);
  assert.ok(step.advance < 120);
  assert.ok(step.rate > 8);
});

test("adaptive streaming preserves fractional progress between display frames", () => {
  const first = calculateAdaptiveStreamingStep({
    backlog: 3,
    rate: 4,
    elapsedSeconds: 0.05,
    carry: 0,
  });
  assert.equal(first.advance, 0);
  assert.ok(first.carry > 0);

  let current = first;
  for (let frame = 0; frame < 8 && current.advance === 0; frame += 1) {
    current = calculateAdaptiveStreamingStep({
      backlog: 3,
      rate: current.rate,
      elapsedSeconds: 0.05,
      carry: current.carry,
    });
  }
  assert.ok(current.advance >= 1);
});

test("streaming word segments reconstruct the source exactly", () => {
  const source = "流式输出更自然，existing words stay stable.";
  const segments = segmentStreamingText(source);
  assert.equal(segments.join(""), source);
  assert.ok(segments.length > 2);
});

test("punctuation and spaces stay attached to the preceding word", () => {
  assert.deepEqual(segmentStreamingText("hello, world!"), ["hello, ", "world!"]);
});
