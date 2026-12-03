import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const readSource = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [sidebar, dialog, sessionSlice, coordination, pane, transcript, turn] = await Promise.all([
  readSource("../src/components/Sidebar.tsx"),
  readSource("../src/components/NewGroupChatDialog.tsx"),
  readSource("../src/stores/slices/session-slice.ts"),
  readSource("../src/stores/runtime/session-coordination.ts"),
  readSource("../src/components/SessionPane.tsx"),
  readSource("../src/features/chat/transcript/ChatTranscript.tsx"),
  readSource("../src/features/chat/transcript/AssistantTurn.tsx"),
]);

test("sidebar creates configured group sessions through the session store", () => {
  assert.match(sidebar, /onClick=\{\(\) => setNewGroupChatOpen\(true\)\}/);
  assert.match(dialog, /role="dialog"[\s\S]*aria-modal="true"/);
  assert.match(dialog, /await onCreate\(configured\)/);
  assert.match(dialog, /roles\.length < 2 \|\| roles\.length > 3/);
  assert.match(dialog, /roles\.length >= 3/);
  assert.match(dialog, /role\.displayName\.trim\(\)/);
  assert.match(dialog, /role\.instructions\.trim\(\)/);
  assert.match(sidebar, /conversationKind: "group"/);
  assert.match(sessionSlice, /!options\?\.conversationKind/);
  assert.match(sessionSlice, /groupRoles: options\?\.groupRoles/);
  assert.match(coordination, /conversationKind: options\.conversationKind/);
  assert.match(coordination, /groupRoles: options\.groupRoles/);
});

test("assistant speaker names render only within a group conversation", () => {
  assert.match(pane, /conversationKind === "group"/);
  assert.match(transcript, /GroupConversationContext\.Provider value=\{props\.isGroupConversation === true\}/);
  assert.match(turn, /const speakerName = isGroupConversation[\s\S]*agentName/);
  assert.match(turn, /speakerName \? <div className="assistant-speaker-marker"/);
});
