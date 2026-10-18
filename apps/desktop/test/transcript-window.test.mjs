import { readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [transcript, chatTranscript, styles] = await Promise.all([
  readTranscriptSource(),
  read("../src/features/chat/transcript/ChatTranscript.tsx"),
  read("../src/styles/chat-shell.css"),
]);

test("ordinary transcript activation mounts the complete loaded history", () => {
  assert.match(
    transcript,
    /const historyEntries = allHistoryEntries;/,
    "the normal renderer must pass every loaded entry to TranscriptHistory",
  );
  assert.doesNotMatch(transcript, /transcript-window/);
  assert.doesNotMatch(transcript, /windowSize|reduceTranscriptWindow|growTranscriptWindow/);
  assert.doesNotMatch(transcript, /hydrationBounded|hydrationTick|boundedFirstCommitRef/);
  assert.doesNotMatch(chatTranscript, /transcript-hydration-spacer/);
  assert.doesNotMatch(styles, /transcript-hydration-spacer/);
});

test("reaching the top only loads a genuinely older page", () => {
  const reachTop = transcript.match(
    /const reachTop = useCallback\(\(\) => \{([\s\S]*?)\n  \}, \[loadOlder\]\);/,
  )?.[1] ?? "";
  assert.ok(reachTop, "reachTop must remain a stable callback");
  assert.match(reachTop, /loadOlder\(\)/);
  assert.doesNotMatch(reachTop, /setWindowSize|growTranscriptWindow/);
});

test("the complete mount still preserves the prepend anchor for explicit older pages", () => {
  assert.match(
    transcript,
    /const delta = el\.scrollHeight - previousHeight;[\s\S]*?\}, \[messages\.length\]\)/,
  );
  assert.match(transcript, /const hasEarlierHistory = hasMoreBefore;/);
  assert.match(transcript, /onRevealEarlier=\{revealEarlierHistory\}/);
});

test("the first full mount uses a settle veil instead of a visible row budget", () => {
  assert.match(
    transcript,
    /const settleFirstCommit =\s*settleInitialRef\.current &&\s*!readingWindow &&\s*firstCommit &&\s*allHistoryEntries\.length > 0;/,
  );
  assert.match(
    transcript,
    /useState<"covering" \| "leaving" \| "off">\(\s*\(\) => \(settleFirstCommit \? "covering" : "off"\),?\s*\)/,
  );
  assert.match(transcript, /if \(!veilCovering \|\| !paneVisible\) return;/);
  assert.doesNotMatch(transcript, /minHeight.*TRANSCRIPT_INITIAL_MOUNT/);
});
