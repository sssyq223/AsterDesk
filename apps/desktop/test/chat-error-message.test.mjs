import { readStoreSource, readTranscriptSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
  readFile(new URL(`../${path}`, import.meta.url), "utf8");
const readRoot = (path) =>
  readFile(new URL(`../../../${path}`, import.meta.url), "utf8");

// The message_end projection (including the !event.message.error guard) lives
// in src/lib/session-transcript.ts since the native side-chat re-keying.
const readSessionTranscript = () => read("src/lib/session-transcript.ts");

test("provider failures stay in the transcript as structured assistant messages", async () => {
  const [runtime, store, main, sessionTranscript] = await Promise.all([
    readRoot("packages/agent-runtime/src/runtime.ts"),
    readStoreSource(),
    readMainSource(),
    readSessionTranscript(),
  ]);

  assert.match(runtime, /error:\s*classifiedError,\s*isError:\s*true/);
  assert.match(runtime, /m\.status === "error" \|\| m\.isError \|\| m\.error/);
  assert.match(sessionTranscript, /!event\.message\.error/);
  assert.match(store, /assistantErrorMessage\(event\.error\)/);
  assert.match(main, /failed && empty && !event\.message\.error/);
});

test("assistant error messages expose readable provider details without an automatic Continue action", async () => {
  const transcript = await readTranscriptSource();
  const component = transcript.slice(
    transcript.indexOf("function AssistantErrorMessage"),
    transcript.indexOf("const TOOL_ACTION_KEYS"),
  );

  assert.match(component, /function AssistantErrorMessage/);
  assert.match(component, /aria-expanded=\{open\}/);
  assert.match(component, /const \[open, setOpen\] = useState\(false\);/);
  assert.match(component, /setOpen\(\(current\) => !current\)/);
  assert.match(component, /hidden=\{!open\}/);
  assert.match(component, /error\.message/);
  assert.match(component, /message\.providerId/);
  assert.match(component, /message\.modelId/);
  assert.match(component, /copyErrorDetails/);
  // A failed turn is continued by the user's own next message: the card no
  // longer replays the prompt, because that replay truncated the transcript
  // from the last user message.
  assert.doesNotMatch(component, /retryAssistantMessage/);
  assert.doesNotMatch(component, /errors\.action\.retry/);
  assert.match(component, /assistantErrorRecovery\(error\.code\)/);
  assert.match(component, /errors\.action\.openSettings/);
  assert.doesNotMatch(component, /errors\.action\.continue/);
  assert.doesNotMatch(component, /chat\.continueCurrentTaskPrompt/);
  const transcriptStore = await readStoreSource();
  const retryAction = transcriptStore.slice(
    transcriptStore.indexOf("retryAssistantMessage: async"),
    transcriptStore.indexOf("editUserMessage: async"),
  );
  assert.match(retryAction, /prepareTranscriptAction\(\{ get, set \}, runtime, root\.id\)/);
  assert.doesNotMatch(retryAction, /continueFailedTurn|truncateFromMessageId/);
  assert.match(retryAction, /state\.activeSessionId !== prepared\.activeSessionId \|\| state\.isRunning/);
  assert.match(retryAction, /editUserMessage\(root\.id, root\.content, root\.attachments\)/);
  assert.equal((component.match(/assistantErrorKindIcon\(kind\)/g) ?? []).length, 1, "error message shows one kind icon");

// Issue #234: the localized NETWORK_ERROR summary cannot tell DNS from TLS from
// a dropped socket, so both failure surfaces render the transport errno next to
// the stable code.
test("network failures show the transport errno beside the error code", async () => {
  const [transcript, activityGroup] = await Promise.all([
    readTranscriptSource(),
    read("src/features/chat/transcript/ActivityGroup.tsx"),
  ]);
  const card = transcript.slice(
    transcript.indexOf("function AssistantErrorMessage"),
    transcript.indexOf("const TOOL_ACTION_KEYS"),
  );

  assert.match(card, /error\.details/);
  assert.match(card, /networkCode/);
  assert.match(activityGroup, /retryError\.networkCode/);
});
});
