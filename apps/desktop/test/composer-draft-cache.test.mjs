import {
  readComposerSource,
  readComposerModule,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  HOME_DRAFT_KEY,
  adoptHomeDraftForSession,
  captureComposerDraft,
  deleteComposerDraft,
  draftKeyForSession,
  flushScheduledHomeDraftAdopt,
  forgetSessionDraft,
  scheduleHomeDraftAdopt,
  draftOwnerSessionId,
  pruneComposerDrafts,
  readComposerDraft,
  resetComposerDraftCache,
  snapshotComposerDraft,
  writeComposerDraft,
} from "../src/lib/composer-draft-cache.ts";

const composer = await readComposerSource();
const draftHook = await readComposerModule("hooks/useComposerDraft.ts");

test.afterEach(() => {
  resetComposerDraftCache();
});

function mockDraftStorage(t) {
  const rows = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const localStorage = {
    getItem: key => rows.get(key) ?? null,
    setItem: (key, value) => rows.set(key, value),
    removeItem: key => rows.delete(key),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else delete globalThis.window;
  });
  return { rows, localStorage };
}

test("only session text survives reload; home, chips and attachment metadata stay in memory", t => {
  const { rows } = mockDraftStorage(t);
  captureComposerDraft(HOME_DRAFT_KEY, "private home", []);
  captureComposerDraft("a", "  first\n\t中文😀\ue001\ufffc ", [
    { sessionId: "a", name: "private.png", path: "local/path", kind: "image", token: "\ue001" },
  ]);
  captureComposerDraft("b", "second", []);
  assert.equal(rows.size, 2);
  assert.equal(readComposerDraft("a").fileReferences.length, 1);
  assert.doesNotMatch([...rows.values()].join(""), /private|local\/path|\ue001|\ufffc/);
  pruneComposerDrafts(["b"]);
  resetComposerDraftCache();
  assert.deepEqual(readComposerDraft("a"), { text: "  first\n\t中文😀 ", fileReferences: [] });
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
  captureComposerDraft("a", "", []);
  resetComposerDraftCache();
  assert.equal(readComposerDraft("a"), undefined);
  assert.equal(readComposerDraft("b").text, "second");
  deleteComposerDraft("b");
  assert.equal(rows.size, 0);
});

test("home adoption, failed sends and storage failure preserve the right draft", t => {
  const { rows, localStorage } = mockDraftStorage(t);
  captureComposerDraft(HOME_DRAFT_KEY, "new session", []);
  adoptHomeDraftForSession("a");
  resetComposerDraftCache();
  assert.equal(readComposerDraft("a")?.text, "new session");
  deleteComposerDraft("a");
  writeComposerDraft("a", { text: "send failed", fileReferences: [] });
  resetComposerDraftCache();
  assert.equal(readComposerDraft("a")?.text, "send failed");
  const warn = t.mock.method(console, "warn", () => {});
  localStorage.setItem = () => { throw new Error("private storage failure"); };
  captureComposerDraft("a", "new private text", []);
  assert.equal(readComposerDraft("a").text, "new private text");
  assert.equal(rows.size, 0, "stale text must not reappear");
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(call => call.arguments)), /private/);
});

test("confirmed deletion clears saved text and rejects late unmounts and failed-send restores", t => {
  const { rows } = mockDraftStorage(t);
  captureComposerDraft("a", "before deletion", []);
  assert.equal(rows.size, 1);
  forgetSessionDraft("a");
  captureComposerDraft("a", "unmount", []);
  writeComposerDraft("a", { text: "late send failure", fileReferences: [] });
  resetComposerDraftCache();
  assert.equal(readComposerDraft("a"), undefined);
  assert.equal(rows.size, 0);
});

test("invalid and oversized saved text never enters the editor", t => {
  const { rows } = mockDraftStorage(t);
  captureComposerDraft("a", "text", []);
  const [key] = rows.keys();
  for (const text of ["a\u0000", "bad\ue001", "\ufffc", "\u2028", "x".repeat(300000)]) {
    resetComposerDraftCache();
    rows.set(key, text);
    assert.equal(readComposerDraft("a"), undefined);
    assert.equal(rows.size, 0);
  }
});

test("draft keys isolate the home slot from a session id", () => {
  assert.equal(draftKeyForSession(null), HOME_DRAFT_KEY);
  assert.equal(draftKeyForSession(undefined), HOME_DRAFT_KEY);
  assert.equal(draftKeyForSession("sess-1"), "sess-1");
  assert.equal(draftOwnerSessionId(HOME_DRAFT_KEY), "");
  assert.equal(draftOwnerSessionId("sess-1"), "sess-1");
});

test("home snapshots keep file references owned by the empty session id", () => {
  const snapshot = snapshotComposerDraft(
    "see this",
    [
      { sessionId: "", path: "/tmp/a.txt", name: "a.txt", kind: "file", token: "\uE000" },
      { sessionId: "other", path: "/tmp/b.txt", name: "b.txt", kind: "file" },
    ],
    HOME_DRAFT_KEY,
  );
  assert.equal(snapshot.text, "see this");
  assert.deepEqual(snapshot.fileReferences, [
    { path: "/tmp/a.txt", name: "a.txt", kind: "file", token: "\uE000" },
  ]);
});

test("the module cache survives a Composer remount", () => {
  captureComposerDraft("sess-a", "draft A", []);
  captureComposerDraft(HOME_DRAFT_KEY, "home draft", [
    { sessionId: "", path: "/tmp/note.txt", name: "note.txt", kind: "file" },
  ]);
  // A remount is just another reader of the same map.
  assert.equal(readComposerDraft("sess-a")?.text, "draft A");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "home draft");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.fileReferences[0]?.name, "note.txt");
});

test("pruning drops deleted sessions and keeps home plus the live key", () => {
  writeComposerDraft("gone", { text: "stale", fileReferences: [] });
  writeComposerDraft("kept", { text: "live", fileReferences: [] });
  writeComposerDraft(HOME_DRAFT_KEY, { text: "home", fileReferences: [] });
  pruneComposerDrafts([HOME_DRAFT_KEY, "kept"]);
  assert.equal(readComposerDraft("gone"), undefined);
  assert.equal(readComposerDraft("kept")?.text, "live");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "home");
});

test("deleting a slot does not clear a different session", () => {
  captureComposerDraft("a", "alpha", []);
  captureComposerDraft("b", "beta", []);
  deleteComposerDraft("a");
  assert.equal(readComposerDraft("a"), undefined);
  assert.equal(readComposerDraft("b")?.text, "beta");
});

test("adopting the home draft moves the live snapshot onto the created session", () => {
  captureComposerDraft(HOME_DRAFT_KEY, "typed during create", []);
  adoptHomeDraftForSession("sess-new");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
  assert.equal(readComposerDraft("sess-new")?.text, "typed during create");
  captureComposerDraft(HOME_DRAFT_KEY, "later home", []);
  writeComposerDraft("sess-new", { text: "already owned", fileReferences: [] });
  adoptHomeDraftForSession("sess-new");
  assert.equal(readComposerDraft("sess-new")?.text, "later home");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
});

test("flushing a scheduled adopt uses the Composer persist that rewrote home", () => {
  scheduleHomeDraftAdopt("sess-new");
  writeComposerDraft(HOME_DRAFT_KEY, {
    text: "typed after persist",
    fileReferences: [],
  });
  flushScheduledHomeDraftAdopt("other");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "typed after persist");
  flushScheduledHomeDraftAdopt("sess-new");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
  assert.equal(readComposerDraft("sess-new")?.text, "typed after persist");
  writeComposerDraft(HOME_DRAFT_KEY, { text: "stale home", fileReferences: [] });
  flushScheduledHomeDraftAdopt("sess-new");
  assert.equal(readComposerDraft("sess-new")?.text, "typed after persist");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "stale home");
});

test("composer hydrates from the shared cache and persists across unmount and hidden windows", () => {
  assert.match(draftHook, /composer-draft-cache/);
  assert.match(composer, /readComposerDraft\(draftKey\)/);
  assert.match(composer, /useState\(\(\) => initialDraft\?\.text \?\? ""\)/);
  assert.match(composer, /persistDraft\(draftKeyRef\.current\)/);
  assert.match(composer, /document\.visibilityState === "hidden"/);
  assert.match(composer, /window\.addEventListener\("blur", onWindowBlur\)/);
  assert.match(composer, /window\.addEventListener\("focus", onVisibility\)/);
  assert.match(composer, /paintCurrentDraft\(element, expected\)/);
  assert.match(composer, /const previousKey = draftKeyRef\.current/);
  assert.match(composer, /persistDraft\(previousKey\)/);
  assert.match(composer, /flushScheduledHomeDraftAdopt\(draftKey\)/);
  assert.match(composer, /const nextDraft = readComposerDraft\(draftKey\)/);
  assert.match(composer, /const restoredText = nextDraft\?\.text \?\? ""/);
  assert.match(composer, /const restoredReferences = nextDraft\?\.fileReferences\.map/);
  assert.match(draftHook, /valueRef\.current = nextValue;[\s\S]*fileReferencesRef\.current = nextReferences;[\s\S]*draftKeyRef\.current = draftKey;[\s\S]*setValue\(nextValue\);[\s\S]*setFileReferences\(nextReferences\)/);
  assert.doesNotMatch(composer, /new Map<string, ComposerDraftSnapshot>\(\)/);
  assert.doesNotMatch(composer, /draftCacheRef/);
});

test("composer handles home drafts, deleted sessions, and async sends by key", () => {
  assert.match(composer, /pruneComposerDrafts\(\[/);
  assert.match(composer, /HOME_DRAFT_KEY,/);
  assert.match(composer, /const clearDraftForKey = \(key: string\)/);
  assert.match(composer, /deleteComposerDraft\(key\)/);
  assert.match(composer, /draftKeyForSession\(useAppStore\.getState\(\)\.activeSessionId\)/);
  assert.match(composer, /const submittedDraftKey = draftKey/);
  assert.match(composer, /clearDraftForKey\(submittedDraftKey\)/);
  assert.doesNotMatch(composer, /if \(accepted\) clearDraft\(\);/);
});

test("queue edit prefill waits for newer typing/attachments and applies only to its session", () => {
  const body = draftHook.match(/useEffect\(\(\) => \{\s*(if \(!composerPrefill[\s\S]*?)\n  \}, \[activeSessionId, composerPrefill/)[1];
  const apply = new Function("composerPrefill", "activeSessionId", "readLiveDraft", "activeFileReferences", "setValue", "setFileReferences", "clearComposerPrefill", "requestAnimationFrame", "createFileReferenceFromSnapshot", "markEdited", body);
  let invalidated = false;
  const queued = { sessionId: "s1", text: "queued draft", fileReferences: [{ path: "x.png" }], onlyWhenEmpty: true };
  let text = "new typing", refs = [], pending = queued;
  const run = (session = "s1") => apply(pending, session, () => text, refs,
    (value) => { text = value; }, (update) => { refs = update(refs); },
    () => { pending = null; }, () => {}, (reference, sessionId) => ({ ...reference, sessionId }),
    () => { invalidated = true; });
  run();
  assert.equal(text, "new typing");
  assert.equal(pending, queued);
  text = ""; refs = [{ path: "new.png", sessionId: "s1" }];
  run();
  assert.equal(refs[0].path, "new.png");
  assert.equal(pending, queued);
  refs = [];
  run("s2");
  assert.equal(pending, queued);
  assert.equal(invalidated, false, "deferred prefill keeps the draft owner");
  run();
  assert.equal(invalidated, true, "applying prefill invalidates old suggestion targets");
  assert.equal(pending, null);
  assert.equal(text, "queued draft");
  assert.deepEqual(refs, [{ path: "x.png", sessionId: "s1" }]);
  // Existing non-queue prefill/stop restoration keeps its original semantics.
  pending = { ...queued, onlyWhenEmpty: undefined, text: "existing restore" };
  run();
  assert.equal(text, "existing restore");
});
