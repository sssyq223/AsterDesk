import assert from "node:assert/strict";
import test from "node:test";

import { resolveComposerSmartStop } from "../src/lib/composer-smart-stop.ts";

const message = (role, content = "", thinking) => ({ role, content, thinking });
const draft = {
  text: "inspect these",
  fileReferences: [
    { path: "src/one/index.ts", name: "index.ts" },
    { path: "/tmp/session scratch/index.ts", name: "index.ts" },
  ],
};

test("unanswered stop restores the structured draft and removes its user row", () => {
  const previous = message("assistant", "previous answer");
  const sent = message(
    "user",
    'inspect these\n@src/one/index.ts @"/tmp/session scratch/index.ts"',
  );
  const result = resolveComposerSmartStop(
    [previous, sent],
    { messageCountBeforeSend: 1, draft },
  );

  assert.deepEqual(result, { kind: "restore", kept: [previous], draft });
});

test("a stop before user-message projection still restores only the new draft", () => {
  const messages = [message("user", "older prompt"), message("assistant", "done")];
  const result = resolveComposerSmartStop(messages, {
    messageCountBeforeSend: messages.length,
    draft,
  });

  assert.deepEqual(result, { kind: "restore", kept: messages, draft });
});

test("assistant text, thinking, or a tool row prevents draft restoration", () => {
  const prefix = [message("user", "new prompt")];
  for (const reply of [
    message("assistant", "partial"),
    message("assistant", "", "thinking"),
    message("tool", ""),
  ]) {
    assert.deepEqual(
      resolveComposerSmartStop([...prefix, reply], {
        messageCountBeforeSend: 0,
        draft,
      }),
      { kind: "settle" },
    );
  }
});

test("a late user echo cannot hide an already-started reply on stop", () => {
  const result = resolveComposerSmartStop(
    [
      message("user", "older prompt"),
      message("assistant", "partial reply"),
      message("user", "new prompt"),
    ],
    { messageCountBeforeSend: 1, draft },
  );

  assert.deepEqual(result, { kind: "settle" });
});

test("legacy sends without a snapshot keep the text-only fallback", () => {
  assert.deepEqual(resolveComposerSmartStop([message("user", "plain prompt")]), {
    kind: "restore",
    kept: [],
    draft: { text: "plain prompt", fileReferences: [] },
  });
});

test("a page reload that shrank the window does not re-restore a sent draft", () => {
  // The send-time count describes a window that pagination has since replaced
  // with a shorter one, so the submitted row is no longer addressable by index.
  // Restoring here duplicated the message: it stayed in the transcript and came
  // back into the composer at the same time.
  const messages = [
    message("assistant", "earlier reply"),
    message("user", "new prompt"),
    message("assistant", "partial reply"),
  ];

  assert.deepEqual(
    resolveComposerSmartStop(messages, { messageCountBeforeSend: 40, draft }),
    { kind: "settle" },
  );
});

test("a window whose anchor moved below the floor does not re-restore either", () => {
  // Trimming old rows off the front shifts every index down, so the window is
  // still longer than the floor while the submitted row now sits under it.
  // The row after the floor is an empty assistant placeholder, so the old code
  // saw no reply and restored every row plus the draft: the text rendered twice.
  const messages = [
    message("assistant", "earlier reply"),
    message("user", "new prompt"),
    message("assistant", ""),
  ];

  assert.deepEqual(
    resolveComposerSmartStop(messages, { messageCountBeforeSend: 2, draft }),
    { kind: "settle" },
  );
});
