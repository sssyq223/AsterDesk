import {
  readMainModule,
  readStoreModule,
  readTranscriptSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [sessionRuntime, sessionSlice, sessionCoordination, events, sidebar, chatSurface, pane, panes, transcript, api, main, styles] =
  await Promise.all([
    readStoreModule("runtime/session-runtime.ts"),
    readStoreModule("slices/session-slice.ts"),
    readStoreModule("runtime/session-coordination.ts"),
    readStoreModule("slices/events-slice.ts"),
    read("../src/components/Sidebar.tsx"),
    read("../src/components/ChatSurface.tsx"),
    read("../src/components/SessionPane.tsx"),
    read("../src/lib/session-panes.ts"),
    readTranscriptSource(),
    read("../src/lib/api.ts"),
    readMainModule("ipc/session-ipc.ts"),
    loadStyles(),
  ]);
const store = [sessionRuntime, sessionSlice, sessionCoordination, events].join("\n");
const readingRuntime = await readStoreModule("runtime/transcript-reading-runtime.ts");
const readingView = await read("../src/hooks/use-transcript-view.ts");

test("session activation bounds complete groups and keeps search paging available", () => {
  assert.match(store, /SESSION_TRANSCRIPT_PAGE_SIZE = 100/);
  assert.match(store, /SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 \* 1024/);
  // The shared renderer reader owns history paging; canonical caches remain
  // exclusively live/action inputs. Behavioral coverage lives in transcript-reading.
  assert.match(readingRuntime, /loadTranscriptPage: async/);
  assert.match(readingRuntime, /messageBefore:\s*direction === "before"\s*\? view\.messageStart/);
  assert.doesNotMatch(readingRuntime, /sessionTranscriptCache|liveSessionTranscripts/);
  assert.match(api, /messageLimit\?: number/);
  assert.match(api, /contentLimit\?: number/);
  assert.match(main, /messageBefore\?: number/);
  assert.match(
    main,
    /host\.call<\{ session\?: RuntimeSession \| null \}>\("session\.get"/,
  );
  assert.match(transcript, /onLoadOlder\?: \(\) => Promise<void>/);
  // The near-top band is one named constant shared by the scroll check and the
  // D269 boundary observer, so the two triggers cannot drift apart.
  assert.match(transcript, /HISTORY_REVEAL_THRESHOLD_PX/);
  assert.match(
    transcript,
    /isHistoryRevealPosition\(el, pinnedRef\.current && !gesturing\)/,
  );
  // Paging is wired per retained pane (ADR 0137), so each pane requests its own
  // older pages rather than the surface requesting them for whichever session
  // happens to be active.
  assert.match(pane, /hasMoreBefore=\{transcript\.hasMoreBefore\}/);
  assert.match(pane, /onLoadOlder=\{\(\) => loadTranscriptPage\(sessionId, "before"\)\}/);
  const prefetch = sessionSlice.match(
    /prefetchSession: async \(id\)[\s\S]*?\n    \},\n\n    selectSession:/,
  )?.[0] ?? "";
  assert.match(prefetch, /loadSessionDetail\(id, \{\s*conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE,\s*contentLimit: 64 \* 1024,/);
  assert.doesNotMatch(prefetch, /messageLimit:/);
  const selection = sessionSlice.match(
    /selectSession: async[\s\S]*?\n    newSession: async/,
  )?.[0] ?? "";
  // Real cold/warm window behavior is exercised by sidebar-session-selection.
  assert.match(selection, /loadSessionDetail\(id, \{\s*conversationLimit: transcriptSelectionConversationLimit\(warmSelection/);
  assert.match(selection, /contentLimit: 64 \* 1024,\s*toolContentLimit: 4096,/);
  assert.doesNotMatch(selection, /messageLimit:/);
});

test("session reads are coalesced, bounded, and never globally serialized", () => {
  assert.match(store, /const SESSION_TRANSCRIPT_CACHE_LIMIT = 20/);
  assert.match(store, /const sessionDetailLoads = new Map/);
  assert.match(store, /const active = sessionDetailLoads\.get\(requestKey\)/);
  assert.match(sessionSlice, /const detailPromise = runtime\.loadSessionDetail\(id, \{/);
  assert.doesNotMatch(store, /sessionSelectionQueue/);
});

test("only the latest navigation may commit a loaded transcript", () => {
  const selection = sessionSlice.match(
    /selectSession: async[\s\S]*?\n    newSession: async/,
  )?.[0] ?? "";
  assert.match(selection, /set\(\{ selectingSessionId: warmSelection \? undefined : id, page: "chat", error: null, errorCode: null, errorRetriable: null \}\)/);
  assert.match(selection, /navigationIntentIsCurrent\(intent\)/);
  assert.match(
    selection,
    /commitSelection\(selectedMessages, false, historyWindow\)/,
  );
  assert.ok(
    selection.indexOf("const detailPromise = runtime.loadSessionDetail(id, {") <
      selection.indexOf("runtime.queueWorkspaceAlignment"),
    "the detail read must start before workspace alignment",
  );
  // Warm retained panes reuse their projection before any await. An evicted
  // cache may still need a local clamp; only the durable physical page retires
  // a warm canonical prefix into the existing reading range.
  assert.match(
    selection,
    /const paintAhead = warmSelection \? retainedMessages : boundTranscriptToConversationPage\(retainedMessages\)/,
  );
  assert.match(selection, /commitSelection\(paintAhead, true, undefined, retainedMessages\)/);
  assert.ok(
    selection.indexOf("const retainedMessages") <
      selection.indexOf("runtime.queueWorkspaceAlignment"),
    "the retained pane must be revealed before workspace alignment starts",
  );
  // A cold destination gets the same first-frame reveal: the previous
  // conversation must not linger while the full detail is read.
  assert.match(selection, /commitSelection\(\[\], true, EMPTY_SESSION_WINDOW\)/);
  assert.ok(
    selection.indexOf("commitSelection([], true, EMPTY_SESSION_WINDOW)") <
      selection.indexOf("runtime.queueWorkspaceAlignment"),
    "an empty destination must be revealed before workspace alignment starts",
  );
  // A cold destination also gets its pane immediately. The uncapped detail
  // read is deliberately allowed to finish in the background, while its
  // closed history boundary prevents a scroll gesture from opening a page.
  assert.match(selection, /runtime\.cacheSessionTranscript\(id, \[\], EMPTY_SESSION_WINDOW\)/);
  assert.ok(
    selection.indexOf("commitSelection([], true, EMPTY_SESSION_WINDOW)") <
      selection.indexOf("runtime.queueWorkspaceAlignment"),
    "cold sessions must reveal their pane before workspace alignment starts",
  );
  // Alignment must not be awaited: the host round-trip used to sit between the
  // reveal and the detail commit, so the composer stayed inert for its duration.
  assert.doesNotMatch(
    selection,
    /await runtime\.queueWorkspaceAlignment/,
    "workspace alignment must not gate the transcript commit",
  );
  assert.match(selection, /void runtime\.queueWorkspaceAlignment/);
});

test("sidebar owns feedback and prefetch while store owns workspace alignment", () => {
  assert.match(sidebar, /const selectedSessionId = selectingSessionId \?\? activeSessionId/);
  assert.match(sidebar, /onPointerEnter=\{\(\) => scheduleSessionPrefetch\(session\.id\)\}/);
  assert.match(sidebar, /onFocus=\{\(\) => void prefetchSession\(session\.id\)/);
  const projectSelection = sidebar.match(
    /const selectSessionRow[\s\S]*?\n  const selectProjectSession/,
  )?.[0] ?? "";
  assert.match(projectSelection, /await selectSession\(session\.id\)/);
  assert.doesNotMatch(projectSelection, /await selectProject\(|activateProject\(/);
});

test("each retained session keeps its own mounted pane", () => {
  // One pane per retained session, keyed by session id, so a switch reveals an
  // already-painted pane instead of re-pointing one transcript (ADR 0137).
  assert.match(
    chatSurface,
    /paneSessionIds\.map\(\(id\) => \(\s*<SessionPane\s*key=\{id\}\s*sessionId=\{id\}\s*visible=\{id === visibleSessionId\}/,
  );
  assert.match(chatSurface, /const visibleSessionId = retainedSessionIds\[0\]/);
  // The retention bound lives in a pure module, so eviction is unit-testable
  // (see session-panes.test.mjs) and other store paths can release a pane
  // without reaching into the component tree.
  assert.match(panes, /export const RETAINED_SESSION_PANE_LIMIT = 4/);
  assert.match(panes, /\.slice\(0, RETAINED_SESSION_PANE_LIMIT\)/);
  assert.match(panes, /export function retainSessionPane\(/);
  assert.match(panes, /export function releaseSessionPane\(/);
  assert.match(sessionSlice, /\.\.\.retainSessionPane\(state, id, messages\)/);
  // A pane reads the live projection only while it owns the active session.
  assert.match(
    readingView,
    /state\.activeSessionId === sessionId\s*\? state\.messages\s*:\s*\(?state\.retainedTranscripts\[sessionId\]/,
  );
  assert.doesNotMatch(chatSurface, /SessionLoadingSkeleton/);
  assert.doesNotMatch(styles, /session-loading-skeleton/);
});

test("hidden panes keep their layout box and stay inert", () => {
  // `display: none` would drop the layout box and reset every scroller inside
  // the pane, which is exactly the retention this relies on.
  const hidden =
    styles.match(/\.session-pane\[data-visible="false"\]\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(hidden, /position:\s*absolute/);
  assert.match(hidden, /visibility:\s*hidden/);
  assert.match(hidden, /content-visibility:\s*hidden/);
  assert.match(hidden, /pointer-events:\s*none/);
  assert.doesNotMatch(hidden, /display:\s*none/);
  assert.match(pane, /aria-hidden=\{visible \? undefined : true\}/);
  assert.match(pane, /inert=\{visible \? undefined : true\}/);
  // A hidden pane must not chase its stream; it re-anchors when revealed.
  assert.match(transcript, /if \(!paneVisibleRef\.current\) return;/);
});

test("a hidden pane does no reading work off screen", () => {
  // An unrendered scroller reports `scrollTop === 0`, which reads as "at the
  // top": without these gates a background session would page its own history
  // and measure row positions against a subtree the engine is not laying out.
  assert.match(transcript, /if \(!paneVisible\) return;\n\s*let frame = 0;/);
  assert.match(
    transcript,
    /const loadOlder = useCallback\(\(preparingEntry = false\) => \{[\s\S]*?if \(!paneVisibleRef\.current\) return;/,
  );
  assert.match(transcript, /<ConversationMinimap\s+active=\{paneVisible && !veilCovering\}/);
});

test("reopening a running session never lets durable detail erase its live tail", () => {
  assert.match(store, /const liveSessionTranscripts = new Set/);
  assert.match(store, /cacheBackgroundTranscriptEvent\(envelope\)/);
  assert.match(store, /const runningAtSelection = stateAtStart\.runningSessions\[id\] === true/);
  assert.match(store, /mergePagedSessionMessages\(detail\.session\.messages \?\? \[\], liveMessages\)/);
  // The detail reader itself must preserve a live cache: otherwise its promise
  // can erase the partial row before selectSession reaches its final commit.
  assert.match(store, /const liveTurn =\s*state\.runningSessions\[id\] === true \|\|\s*state\.agentStatuses\[id\]\?\.isRunning === true/);
  // A warm pane must not reveal one deferred frame from before the stream was
  // captured; its first visible render uses the selected live snapshot.
  assert.match(transcript, /const paneRevealed = paneVisible && !wasPaneVisibleRef\.current/);
  assert.match(
    transcript,
    /firstCommit \|\|\s*paneRevealed \|\|\s*isRunning \|\|\s*transcriptTailChanged[\s\S]*?\? messages\s*: deferredMessages/,
  );
});

test("reopening an idle session trusts durable detail instead of stale live cache", () => {
  const selectBlock =
    sessionSlice.match(/selectSession: async[\s\S]*?\n    newSession: async/)?.[0] ?? "";
  assert.match(
    selectBlock,
    /const liveTurn =\s*runningAtSelection \|\|\s*currentState\.runningSessions\[id\] === true \|\|\s*currentState\.agentStatuses\[id\]\?\.isRunning === true/,
  );
  assert.match(selectBlock, /durableCoversLiveSessionMessages\(/);
  assert.doesNotMatch(selectBlock, /runtime\.liveSessionTranscripts\.has\(id\)/);
  assert.match(store, /import \{\s*[\s\S]*durableCoversLiveSessionMessages,/);
  assert.match(
    store,
    /event\.type === "message_end" \|\|[\s\S]*?liveSessionTranscripts\.add\(envelope\.sessionId\)/,
  );
});

test("a cold switch keeps the visible pane legible instead of dimming it", () => {
  assert.match(chatSurface, /aria-busy=\{sessionSwitching\}/);
  assert.match(chatSurface, /session-switch-progress/);
  assert.match(
    chatSurface,
    /Boolean\(selectingSessionId\) && selectingSessionId !== visibleSessionId/,
  );
  // Only the composer goes inert, so a prompt cannot reach the session being
  // left. The transcript keeps full contrast: the dim was itself a visible flash.
  assert.match(
    styles,
    /\.chat-surface\.session-switching > \.composer-dock\s*\{\s*pointer-events: none;\s*\}/,
  );
  assert.doesNotMatch(styles, /session-switching[\s\S]{0,200}?opacity: 0\.82/);
  assert.match(chatSurface, /const sessionHydrating =/);
  assert.match(
    chatSurface,
    /const showEmptyState =\s*!hasTranscript &&\s*!sessionHydrating/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.session-switch-progress > span[\s\S]*?animation: none/,
  );
});

test("empty-session activation skips the history loading preview", () => {
  assert.match(chatSurface, /summary\.messageCount > 0/);
  assert.match(chatSurface, /const sessionHydrating = Boolean\(/);
  assert.match(pane, /navigationLoading=\{transcript\.loading\}/);
  assert.match(pane, /sessionLoading=\{sessionHydrating\}/);
  assert.match(pane, /if \(!summary\) return false/);
  assert.match(pane, /settleInitial=\{sessionHasHistory\}/);
  assert.match(transcript, /sessionLoading \|\| settleFirstCommit \|\| veilCovering/);
  assert.match(transcript, /settleInitialRef\.current/);
  assert.doesNotMatch(transcript, /TRANSCRIPT_SKELETON_ROWS|transcript-settle-veil/);
});
