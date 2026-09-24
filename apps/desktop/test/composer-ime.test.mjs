import { readComposerModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const inputSource = await readComposerModule("ComposerInput.tsx");
const draftSource = await readComposerModule("hooks/useComposerDraft.ts");
const attachmentsSource = await readComposerModule("hooks/useComposerAttachments.ts");
const modelMenuSource = await readComposerModule("hooks/useComposerModelMenu.ts");

const modifierSendCondition =
  /event\.key === "Enter"\s*&&\s*!event\.shiftKey\s*&&\s*\(enterToSend \|\| event\.metaKey \|\| event\.ctrlKey\)/;

function promptEditorKeyDown(source) {
  const start = source.indexOf("onKeyDown={(event: ReactKeyboardEvent");
  const end = source.indexOf("        />", start);
  assert.ok(start > -1 && end > start, "prompt editor keydown must exist");
  return source.slice(start, end);
}

test("enter-to-send ignores the IME confirm keystroke", () => {
  const handler = promptEditorKeyDown(inputSource);
  const guardIndex = handler.indexOf(
    "event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229",
  );
  const sendIndex = handler.search(modifierSendCondition);
  assert.ok(guardIndex > -1, "composer keydown must check IME composition");
  assert.ok(sendIndex > -1, "composer keydown must keep the send branch");
  assert.ok(
    guardIndex < sendIndex,
    "composition guard must run before the send branch",
  );
});

test("modifier Enter sends when Enter-to-send is disabled", () => {
  const handler = promptEditorKeyDown(inputSource);
  const sendIndex = handler.search(modifierSendCondition);
  const autocompleteIndex = handler.search(
    /\(event\.key === "Enter" \|\| event\.key === "Tab"\) && !event\.shiftKey/,
  );
  assert.ok(sendIndex > -1, "prompt editor must include the modifier send branch");
  assert.ok(
    autocompleteIndex > -1 && autocompleteIndex < sendIndex,
    "autocomplete Enter must run before the send branch",
  );
  assert.match(handler.slice(sendIndex), /onSubmit\(\);/);

  const modelMenu = modelMenuSource;
  assert.doesNotMatch(
    modelMenu.slice(0, modelMenu.indexOf("onCompositionStart")),
    modifierSendCondition,
    "model menu keydown must not own the composer send predicate",
  );
});

test("model menu keydown ignores IME composition keystrokes", () => {
  const handler = modelMenuSource.slice(
    modelMenuSource.indexOf("const onMenuKeyDown"),
    modelMenuSource.indexOf('event.key === "ArrowDown"'),
  );
  assert.match(
    handler,
    /event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229/,
    "menu navigation must bail out while an IME composition is active",
  );
});

test("an ideographic comma opens the slash menu from an empty draft (D405)", () => {
  const handler = draftSource.slice(
    draftSource.indexOf("const handleInput ="),
    draftSource.indexOf("removeChipByTokenRef", draftSource.indexOf("const handleInput =")),
  );
  assert.match(
    handler,
    /rewriteIdeographicCommaTrigger\(/,
    "the editable must route a committed 、 through the shared rewrite",
  );
  assert.match(
    handler,
    /valueRef\.current === ""/,
    "only a draft with nothing in it may be rewritten",
  );
  assert.match(
    handler,
    /pendingEditorCaretRef\.current = caret/,
    "the caret must land after the substituted slash",
  );
});

test("thumbnail status rerenders do not invalidate the editor token map", () => {
  assert.match(
    draftSource,
    /const activeFileReferences = useMemo\(\s*\(\) =>\s*fileReferences\.filter\(/,
    "active attachment references must be memoized",
  );
  assert.match(
    draftSource,
    /\[fileReferences, referenceSessionId\],\s*\n\s*\);/,
    "the memo must only change when draft references or session ownership changes",
  );
});

test("async image persistence updates references without repainting the active editor", () => {
  assert.match(
    draftSource,
    /const replaceFileReferences = \(nextReferences: ComposerFileReference\[\]\) => \{[\s\S]*?fileReferencesRef\.current = normalized;[\s\S]*?setFileReferences\(normalized\);/,
  );
  assert.match(
    attachmentsSource,
    /if \(files\.length\) \{[\s\S]*?draft\.replaceFileReferences\(persistedReferences\);/,
  );
  assert.doesNotMatch(
    attachmentsSource,
    /draft\.applyEditorDraft\(persistedText, persistedReferences, files\.length \? liveCaret : selectionStart \+ inserted\.length\)/,
  );
});

test("successful file paste does not update the global toast host", () => {
  assert.match(
    attachmentsSource,
    /if \(!files\.length\) \{[\s\S]*?showToast\(\s*t,\s*"chat\.largeTextPasted"/,
    "file paste success must stay out of the global contenteditable input path",
  );
  assert.doesNotMatch(
    attachmentsSource,
    /files\.length \? "chat\.filesPasted"/,
    "file paste must not show the success toast that interrupts typing",
  );
});

test("draft DOM synchronization waits until IME composition ends", () => {
  assert.match(
    draftSource,
    /if \(composingRef\.current\) return;/,
    "async thumbnail/reference updates must not repaint an active IME",
  );
  assert.match(
    draftSource,
    /\}, \[value, referenceByToken, composing\]\);/,
    "composition end must retry the deferred editor synchronization",
  );
});

test("Ctrl/Cmd+Enter runs immediate semantics after IME but before autocomplete, Enter stays ordinary", () => {
  // Execute the actual inline handler body without React or a GUI.
  const source = promptEditorKeyDown(inputSource);
  const body = source.slice(source.indexOf("=> {") + 4, source.lastIndexOf("}}"));
  const keydown = new Function("event", "composerAc", "onSubmit", "onAcceptCompletion", "enterToSend", "runActive", body);
  function press(overrides = {}, ac = {}, enterToSend = true, runActive = true) {
    const sent = [], accepted = [];
    const event = { key: "Enter", nativeEvent: {}, preventDefault() {}, stopPropagation() {}, ...overrides };
    keydown(event, { close() {}, hasItems: false, highlight: 2, ...ac }, (mode) => sent.push(mode), (index) => accepted.push(index), enterToSend, runActive);
    return { sent, accepted };
  }
  assert.deepEqual(press({ ctrlKey: true }).sent, ["immediate"]);
  assert.deepEqual(press({ metaKey: true }, {}, false, false).sent, ["immediate"]);
  assert.deepEqual(press().sent, [undefined]);
  assert.deepEqual(press({}, {}, false).sent, []);
  assert.deepEqual(press({ ctrlKey: true, shiftKey: true }).sent, []);
  assert.deepEqual(press({ ctrlKey: true, nativeEvent: { isComposing: true } }).sent, []);
  assert.deepEqual(press({ ctrlKey: true, nativeEvent: { keyCode: 229 } }).sent, []);
  assert.deepEqual(press({ ctrlKey: true }, { hasItems: true }), { sent: ["immediate"], accepted: [] });
  assert.deepEqual(press({ metaKey: true }, { hasItems: true }), { sent: ["immediate"], accepted: [] });
  assert.deepEqual(press({}, { hasItems: true }), { sent: [], accepted: [2] });
});
