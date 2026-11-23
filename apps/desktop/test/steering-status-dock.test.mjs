import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(
  new URL("../src/features/chat/transcript/ChatTranscript.tsx", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile("ChatTranscript.tsx", source, ts.ScriptTarget.Latest, true);

function expressionFor(name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) {
      found = node.initializer.getText(ast);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `no top-level ${name} in ChatTranscript`);
  return found;
}

// The lanes are plain boolean expressions over the projected transcript, so the
// real source can be evaluated instead of restating the rule in the test.
function lane(deps) {
  const code = ts.transpileModule(
    [
      `const lastTurnPart = deps.lastTurnPart;`,
      `const tailEntry = deps.tailEntry;`,
      `const tailAfterEntries = deps.tailAfterEntries;`,
      `const readingWindow = deps.readingWindow;`,
      `const transcriptRunning = deps.transcriptRunning;`,
      `const hasAssistantTail = ${expressionFor("hasAssistantTail")};`,
      `const steeringIsNewest = ${expressionFor("steeringIsNewest")};`,
      `const promptAfterTail = ${expressionFor("promptAfterTail")};`,
      `const runtimeStatusLane = ${expressionFor("runtimeStatusLane")};`,
      `const runtimeStatusDocked = ${expressionFor("runtimeStatusDocked")};`,
      `return { promptAfterTail, runtimeStatusLane, runtimeStatusDocked };`,
    ].join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return new Function("deps", code)(deps);
}

const steeringRow = { kind: "message", message: { role: "user", steering: true } };
const plainRow = { kind: "message", message: { role: "user", steering: false } };
const answerPart = { kind: "message", message: { role: "assistant", content: "done" } };
const liveTurn = (lastPart) => ({ kind: "assistant-turn", parts: [lastPart] });

test("a guidance prompt takes the live lane away from the turn it continues", () => {
  const result = lane({
    transcriptRunning: true,
    readingWindow: false,
    tailEntry: liveTurn(steeringRow),
    lastTurnPart: steeringRow,
    tailAfterEntries: [],
  });
  assert.equal(result.promptAfterTail, true, "guidance is the newest user row");
  assert.equal(result.runtimeStatusLane, true, "the lane must stay mounted");
  assert.equal(
    result.runtimeStatusDocked,
    true,
    "waiting/reconnect belongs under the guidance, not above the older elapsed header",
  );
});

test("streaming output resumes the lane inside the turn it belongs to", () => {
  const result = lane({
    transcriptRunning: true,
    readingWindow: false,
    tailEntry: liveTurn(answerPart),
    lastTurnPart: answerPart,
    tailAfterEntries: [],
  });
  assert.equal(result.promptAfterTail, false);
  assert.equal(result.runtimeStatusLane, false, "TurnProcess owns the slot again");
  assert.equal(result.runtimeStatusDocked, false);
});

test("an ordinary turn without a trailing prompt keeps the in-turn lane", () => {
  const result = lane({
    transcriptRunning: true,
    readingWindow: false,
    tailEntry: liveTurn({ kind: "activity", items: [] }),
    lastTurnPart: { kind: "activity", items: [] },
    tailAfterEntries: [],
  });
  assert.equal(result.runtimeStatusLane, false);
  assert.equal(result.runtimeStatusDocked, false);
});

test("a settled transcript never docks a live lane", () => {
  const result = lane({
    transcriptRunning: false,
    readingWindow: false,
    tailEntry: liveTurn(steeringRow),
    lastTurnPart: steeringRow,
    tailAfterEntries: [],
  });
  assert.equal(result.runtimeStatusLane, false);
  assert.equal(result.runtimeStatusDocked, false);
});

test("a reading window hides the live lane even with a trailing prompt", () => {
  const result = lane({
    transcriptRunning: true,
    readingWindow: true,
    tailEntry: liveTurn(steeringRow),
    lastTurnPart: steeringRow,
    tailAfterEntries: [],
  });
  assert.equal(result.runtimeStatusLane, false);
  assert.equal(result.runtimeStatusDocked, false);
});

test("a prompt projected after the live turn also owns the lane", () => {
  const result = lane({
    transcriptRunning: true,
    readingWindow: false,
    tailEntry: liveTurn(answerPart),
    lastTurnPart: answerPart,
    tailAfterEntries: [plainRow],
  });
  assert.equal(result.promptAfterTail, true);
  assert.equal(result.runtimeStatusDocked, true);
});

test("the superseded turn must not also receive the phase", () => {
  assert.match(
    source,
    /runtimePhase=\{hasAssistantTail && !promptAfterTail && processRuntimePhase \? processRuntimePhase : undefined\}/,
    "the live turn keeps its null phase while a prompt owns the docked lane",
  );
  const docked = source.slice(source.indexOf("runtimeStatusDocked ?"));
  assert.ok(
    docked.includes("data-docked-prompt"),
    "the docked row is distinguished so it carries the phase without a second clock",
  );
  assert.ok(
    source.indexOf("runtimeStatusDocked ?") > source.indexOf("...afterRows"),
    "the docked row renders after the prompt that owns it",
  );
});

test("the docked lane reserves no turn-prefix height", () => {
  const css = readFileSync(new URL("../src/styles/chat-shell.css", import.meta.url), "utf8");
  const block = css.slice(css.indexOf('.transcript-runtime-status[data-docked-prompt="true"]'));
  assert.match(block, /height:\s*auto/, "a docked lane sizes to its phase");
  assert.match(block, /min-height:\s*0/, "no reserved prefix row");
  assert.match(
    block,
    /data-docked-prompt="true"\]\[data-phase-empty="true"\]\s*\{\s*display:\s*none/,
    "an empty docked lane collapses instead of leaving a blank gap",
  );
});
