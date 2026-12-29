import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(
  new URL("../src/components/SideAskPanel.tsx", import.meta.url),
  "utf8",
);

test("the side-ask toggle is only rendered when the conversation has asks", () => {
  // The toggle used to render unconditionally, so an empty conversation showed a
  // dead button. It now appears only when this conversation owns at least one
  // ask, while staying mounted while the panel itself is open so it can close.
  assert.match(source, /\{count > 0 \|\| open \|\| target \? \(/);
  assert.doesNotMatch(source, /\{open \? <TooltipButton/);
});

test("the ask count reads the session summary, not only the loaded transcript meta", () => {
  // `sessionMeta` is populated from the transcript header, so counting from it
  // alone reported zero asks on first paint and hid the toggle for conversations
  // that do have them.
  assert.match(source, /parent: session\.sideAskParent \?\? sessionMeta\[session\.id\]\?\.sideAskParent/);
  assert.match(source, /parent\.sessionId === activeSessionId && parent\.question/);
});

test("the count badge only renders the number when it is positive", () => {
  assert.match(
    source,
    /\{count > 0 \? <span className="sideask-panel-count">\{count\}<\/span> : null\}/,
  );
});
