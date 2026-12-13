import {
  readAppSource,
  readStoreSource,
  readTranscriptModule,
  readTranscriptSource,
  readComposerSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [app, appShell, chatSurface, pane, transcript, toolRow, transcriptShared, minimap, composer, styles, store] =
  await Promise.all([
    readAppSource(),
    read("../src/features/app/AppShell.tsx"),
    read("../src/components/ChatSurface.tsx"),
    read("../src/components/SessionPane.tsx"),
    readTranscriptSource(),
    readTranscriptModule("ToolRow.tsx"),
    readTranscriptModule("shared.tsx"),
    read("../src/components/ConversationMinimap.tsx"),
    readComposerSource(),
    loadStyles(),
    readStoreSource(),
  ]);

test("streaming state stays inside the chat render boundary", () => {
  assert.match(app, /<ChatSurface \/>/);
  assert.doesNotMatch(app, /useAppStore\(\(s\) => s\.messages\)/);
  assert.doesNotMatch(app, /<ChatTranscript/);
  assert.match(chatSurface, /export const ChatSurface = memo/);
  assert.match(chatSurface, /const messages = useAppStore/);
  assert.match(chatSurface, /const StableComposer = memo\(Composer\)/);
});

test("chat configuration errors use the shared recovery destination", () => {
  assert.match(chatSurface, /assistantErrorRecovery\(errorCode\)/);
  assert.doesNotMatch(chatSurface, /retryLastPrompt|canRetry/);
  assert.match(chatSurface, /store\.setSettingsTab\(errorSettingsTab\)/);
  assert.match(chatSurface, /store\.setPage\("settings"\)/);
});

test("secondary destinations stay outside the initial shell bundle", () => {
  assert.match(appShell, /const SettingsPage = lazy/);
  assert.match(appShell, /import\("\.\.\/\.\.\/pages\/SettingsPage"\)/);
  assert.doesNotMatch(appShell, /import\("\.\.\/\.\.\/pages\/PluginsPage"\)/);
  assert.match(appShell, /<Suspense fallback=\{<RoutePending \/>\}>/);
});

test("bootstrap cannot replay navigation after destination state changes", () => {
  assert.match(app, /const bootstrapStartedRef = useRef\(false\);/);
  assert.match(
    app,
    /useEffect\(\(\) => \{\s*if \(bootstrapStartedRef\.current\) return;\s*bootstrapStartedRef\.current = true;[\s\S]*?void bootstrap\(\)\.finally\(\(\) => \{\s*void api\.menuRendererReady\(\)\.catch\(\(\) => undefined\);\s*\}\);\s*\}, \[bootstrap\]\);/,
  );
  const subscriptions =
    app.match(/useEffect\(\(\) => \{\s*const offEvent = api\.onAgentEvent[\s\S]*?\n  \}, \[/)?.[0] ?? "";
  assert.ok(subscriptions);
  assert.doesNotMatch(subscriptions, /bootstrap\(\)/);
});

test("stream rendering scopes buffered reveal to one owner and coalesces following", () => {
  assert.match(transcript, /const displayed = useStreamingText\(\s*message\.content \|\| "",\s*isActive && message\.status === "streaming",\s*animate,/);
  assert.match(transcript, /useContext\(StreamingRevealContext\) === message\.id/);
  assert.match(transcript, /<StreamingRevealContext\.Provider value=\{latestRevealMessageId\(messages, paneVisible && !readingWindow\)\}/);
  assert.doesNotMatch(transcript, /useTypewriter/);
  assert.doesNotMatch(transcript, /setVisibleLen/);
  assert.match(transcript, /const scheduleFollowScroll = useCallback/);
  assert.match(transcript, /followFrameRef\.current !== 0/);
  // The pane's own first commit is never deferred: its content has to be in the
  // commit that reveals it, or the reveal shows one empty frame (ADR 0137).
  assert.match(
    transcript,
    /const transcriptTailChanged =\s*messages\.length !== deferredMessages\.length[\s\S]*?const renderedMessages =\s*readingWindow \|\|\s*firstCommit \|\|\s*paneRevealed \|\|\s*isRunning \|\|\s*transcriptTailChanged/
  );
  assert.match(transcript, /const \{ entries, visible \} = useMemo/);
  assert.match(
    transcript,
    /buildTranscriptEntries\(renderedMessages, renderedCompactions\)/,
  );
  assert.match(transcript, /function useSettledTranscriptRows/);
  assert.match(transcript, /const TranscriptRow = memo/);
  assert.match(transcript, /function transcriptEntryEqual/);
  // Memoized on `entries`: a re-render that changed no message must hand
  // the settled row hook the same array so its memo bails on identity
  // instead of deep-walking every mounted row (D261).
  assert.match(
    transcript,
    /const allHistoryEntries = useMemo\([\s\S]*?entries\.slice\(0, Math\.max\(0, liveTailIndex\)\)/,
  );
  /* The settled-row hook now also receives the progress task id, so a receipt
     that belongs to the live turn is revealed with the same owner as the tail. */
  assert.match(transcript, /useSettledTranscriptRows\(historyEntries, transcriptRunning, currentProgressTaskId\)/);
  assert.match(transcript, /<TranscriptRow[\s\S]*?entry=\{tailEntry\}/);
  assert.match(transcript, /activityGroupPropsEqual/);
  assert.match(transcript, /assistantTurnPropsEqual/);
});

test("expanded live tool output stays local to the changed row", () => {
  // Running rows remain collapsed until the user asks to inspect output, so a
  // burst of Bash updates does not walk or render the cumulative payload for
  // every row in the activity group.
  assert.match(transcript, /const ToolRow = memo\(function ToolRow/);
  assert.match(transcript, /function toolRowPropsEqual\(/);
  assert.match(transcript, /if \(previous\.variant !== "topology"\) return true;/);
  // Tool rows remain collapsed during a live burst; only their action/status
  // header updates. The latest thinking row owns the automatic detail view.
  assert.match(transcript, /const disclosure = useAutomaticDisclosure\(false\)/);
  assert.match(
    transcript,
    /const blocks =\s*variant !== "topology" && open && hasDetails\s*\?\s*buildToolPresentation\(/,
  );
});

test("stream event bursts are coalesced until a paint or terminal event", () => {
  assert.match(store, /createFrameBatcher<AgentEventEnvelope>/);
  assert.match(store, /streamUpdates\.enqueue\(/);
  assert.match(store, /streamUpdates\.flushNow\(\)/);
  assert.match(store, /event\.type === "message_update"/);
  assert.match(store, /event\.type === "tool_update"/);
});

test("tool errors stay local to their rows instead of failing the activity group", () => {
  assert.doesNotMatch(toolRow, /const hasFailure = items\.some/);
  assert.doesNotMatch(toolRow, /processingFailedAfter/);
  assert.doesNotMatch(toolRow, /tool-activity-group[\s\S]*?failed/);
  // Failures remain visible in the row header, but their payload stays
  // collapsed until the user opens it.
  assert.match(toolRow, /const disclosure = useAutomaticDisclosure\(false\)/);
  assert.match(`${toolRow}\n${transcriptShared}`, /if \(userInteractedRef\.current\) return/);
  assert.match(toolRow, /status === "error"\s*\? t\("chat\.toolFailed"\)/);
});

test("manual upward scrolling cancels pending transcript follow work", () => {
  assert.match(transcript, /reduceTranscriptScroll/);
  assert.match(
    transcript,
    /if \(transition\.releasedFollow\) cancelFollowScroll\(\)/,
  );
  assert.match(transcript, /pinnedRef\.current = transition\.pinned/);
  assert.match(transcript, /setShowJump\(transition\.showJump && shouldShowJump\)/);
});

test("the latest jump control only renders for an off-latest transcript", () => {
  assert.match(transcript, /\{showJump && !veilCovering \?/);
  assert.doesNotMatch(transcript, /\(showJump \|\| readingWindow\) && !veilCovering/);
});

test("a new user turn reserves answer space before bottom follow", () => {
  const turnStartEffect = transcript.match(
    /\/\/ A new user turn starts with a Codex-style reading window[\s\S]*?useLayoutEffect\(\(\) => \{([\s\S]*?)\n  \}, \[[\s\S]*?\]\);/,
  )?.[1] ?? "";
  assert.match(turnStartEffect, /const turnStarted = insertedUser \|\| \(presentingTurn && !wasRunningRef\.current && !continuingQueuedTurn\) \|\| queuedTurnStarted/);
  assert.match(turnStartEffect, /const insertedUser = sameSession && previousStartup\.acceptingSubmission &&\s*!sessionLoading && !readingWindow && latestUserId !== undefined/);
  assert.match(turnStartEffect, /cancelFollowScroll\(\)/);
  assert.match(turnStartEffect, /submittedTurnActiveRef\.current = true/);
  assert.match(turnStartEffect, /pinnedRef\.current = false/);
  assert.match(turnStartEffect, /userReleasedFollowRef\.current = false/);
  assert.match(transcript, /if \(runway === 0 && !submittedMotionRef.current\) \{/);
  assert.match(transcript, /userReleasedFollowRef\.current = true/);
  assert.match(transcript, /positionSubmittedTurn/);
  assert.match(transcript, /--submitted-turn-runway/);
});

test("layout clamps after send cannot release transcript follow as a gesture", () => {
  assert.match(transcript, /const lastScrollGestureAtRef = useRef\(-Infinity\)/);
  assert.match(transcript, /markScrollGesture = useCallback/);
  // Input classification lives in the shared scroll helper (#324); the rules
  // themselves are unit-tested against `isScrollGestureInput`, so the
  // transcript only has to route real DOM events through it.
  assert.match(transcript, /readScrollInputContext\(/);
  assert.match(
    transcript,
    /isScrollGestureInput\(event\.type as ScrollInputType, input\)/,
  );
  assert.match(transcript, /el\.addEventListener\("wheel", markScrollGesture/);
  assert.match(transcript, /className=\{`thread-wrap\$\{assistant \? " assistant-conversation" : ""\}`\}\s+ref=\{wrapRef\}/);
  assert.match(transcript, /const gesturing = isRecentScrollGesture\(/);
  assert.match(
    transcript,
    /isRecentScrollGesture\(\s*performance\.now\(\),\s*lastScrollGestureAtRef\.current,\s*\)/,
  );
  assert.match(transcript, /if \(transition\.releasedFollow\) cancelFollowScroll\(\)/);
  assert.match(transcript, /if \(gesturing && transition\.releasedFollow\) \{/);
});

test("session activation pins the latest record before the first paint", () => {
  assert.match(
    chatSurface,
    /const activeSessionId = useAppStore\(\(state\) => state\.activeSessionId\);/,
  );
  assert.match(chatSurface, /<SessionPane\s*key=\{id\}\s*sessionId=\{id\}/);
  assert.match(pane, /sessionId=\{sessionId\}/);
  assert.doesNotMatch(chatSurface, /SessionLoadingSkeleton/);

  // A pane belongs to one session for its lifetime, so activation is its own
  // first layout: settle at the newest turn with no cross-session state to
  // unwind, before the first paint.
  const activationEffect = transcript.match(
    /useLayoutEffect\(\(\) => \{\s*releaseDisclosureAnchor\(\);([\s\S]*?)\n  \}, \[cancelFollowScroll, releaseDisclosureAnchor, scrollToBottom\]\);/,
  )?.[1];
  assert.ok(activationEffect);
  assert.match(activationEffect, /cancelFollowScroll\(\)/);
  assert.match(activationEffect, /pinnedRef\.current = true/);
  assert.match(activationEffect, /setShowJump\(false\)/);
  assert.match(activationEffect, /scrollToBottom\(\)/);
  assert.doesNotMatch(activationEffect, /smooth/);
});

test("a revealed pane restores its own scroll position in the layout phase", () => {
  // Captured on the way out and reapplied as the pane is revealed: a hidden
  // scroller can be clamped while its content grows off screen, and a passive
  // effect would leave one visible frame at the wrong offset (ADR 0137).
  const revealEffect = transcript.match(
    /useLayoutEffect\(\(\) => \{(\s*const el = scrollRef\.current;\s*const becameHidden =[\s\S]*?)\n  \}, \[cancelFollowScroll, clearSubmittedTurnRunway, paneVisible, presentingTurn, positionSubmittedTurn, readingWindow, releaseDisclosureAnchor, scrollToBottom\]\);/,
  )?.[1];
  assert.ok(revealEffect, "the reveal must restore position in a layout effect");
  assert.match(revealEffect, /retainedScrollTopRef\.current = lastLaidOutScrollTopRef\.current/);
  assert.match(revealEffect, /if \(!userReleasedFollowRef\.current && \(pinnedRef\.current \|\| submittedTurnActiveRef\.current\)\) \{/);
  assert.match(revealEffect, /clearSubmittedTurnRunway\(\);\s*pinnedRef\.current = true;\s*scrollToBottom\(\);/);
  assert.match(revealEffect, /el\.scrollTop = retained/);
  assert.match(revealEffect, /lastScrollTopRef\.current = retained/);
});

test("a pane mounts its complete loaded history in one stable projection", () => {
  assert.match(transcript, /const historyEntries = allHistoryEntries;/);
  assert.doesNotMatch(transcript, /windowSize|reduceTranscriptWindow|growTranscriptWindow/);
  assert.doesNotMatch(transcript, /hydrationBounded|boundedFirstCommitRef|transcript-hydration-spacer/);
  assert.match(transcript, /const minimapMessages = useMemo\(\(\) => visible, \[visible\]\);/);
});

test("a long pane enters from primary data without geometry polling or speculative paging", () => {
  assert.match(
    transcript,
    /const settleFirstCommit =\s*settleInitialRef\.current &&\s*!readingWindow &&\s*firstCommit;/,
  );
  assert.match(transcript, /if \(!veilCovering \|\| !paneVisible\) return;/);
  assert.match(transcript, /new TranscriptEntryPreparation\(\)\.step\(\{\s*loading: sessionLoading && entries\.length === 0,/);
  const preparation = transcript.match(/useLayoutEffect\(\(\) => \{\s*if \(!veilCovering \|\| !paneVisible\) return;[\s\S]*?\n  \}, \[/)?.[0];
  assert.ok(preparation, "primary-data entry is resolved in the layout phase");
  assert.doesNotMatch(preparation, /reduceTranscriptSettle|requestAnimationFrame|loadOlder|scrollHeight|clientHeight/);
  assert.match(preparation, /if \(action === "reveal"\) \{\s*setVeilPhase\("leaving"\);\s*finishColdEntry\(\)/);
  assert.doesNotMatch(transcript, /setHydrated\(|setWindowSize\(/);
});

test("minimap separates resize checks from message-position measurement", () => {
  assert.match(minimap, /buildConversationMinimapMarkers\(messages\)/);
  assert.match(minimap, /const markerIdentity = useMemo/);
  assert.match(minimap, /new ResizeObserver\(scheduleResize\)/);
  assert.match(minimap, /resizeRaf = requestAnimationFrame\(\(\) => \{/);
  assert.match(minimap, /recomputeOffsets\(\);[\s\S]*?updateOverflow\(\);/);
  assert.match(minimap, /addEventListener\("scroll", scheduleScroll/);
  assert.match(minimap, /behavior: reduceMotion \? "auto" : "smooth"/);
});

test("minimap hover magnification never measures geometry per dash", () => {
  // applyMagnify runs on every mousemove frame. Reading a dash's offsetTop in
  // the same loop that writes --magnify forces a synchronous layout per dash, so
  // hovering a long conversation's rail cost O(markers) layouts a frame. Centers
  // are measured once per layout instead, and the hover loop only writes.
  const applyMagnify = minimap.slice(
    minimap.indexOf("const applyMagnify"),
    minimap.indexOf("const handleMouseMove"),
  );
  const loopStart = applyMagnify.indexOf("for (const { id, center }");
  assert.ok(loopStart > 0, "applyMagnify must iterate the cached centers");
  const loopBody = applyMagnify.slice(loopStart, applyMagnify.indexOf("\n    }\n", loopStart));
  assert.doesNotMatch(
    loopBody,
    /\.(offsetTop|offsetHeight|clientHeight|clientWidth|getBoundingClientRect|scrollTop|scrollHeight)\b/,
    "the per-dash loop must not read layout geometry",
  );
  assert.match(loopBody, /style\.setProperty\("--magnify"/);

  // The measurement pass is read-only, so it cannot thrash either.
  const measure = minimap.slice(
    minimap.indexOf("const measureMagnifyCenters"),
    minimap.indexOf("/* Fresh offset query"),
  );
  assert.match(measure, /btn\.offsetTop \+ btn\.offsetHeight \/ 2/);
  assert.doesNotMatch(measure, /style\.setProperty/);

  // Centers move when the marker set changes and when the rail is resized (its
  // gap is marker-count dependent and its height follows the composer).
  assert.match(
    minimap,
    /\}, \[active, markerIdentity, measureMagnifyCenters, recomputeOffsets, updateOverflow, updateActive\]\)/,
  );
  const resize = minimap.slice(
    minimap.indexOf("const scheduleResize"),
    minimap.indexOf("// Initial/reveal measurements"),
  );
  assert.match(resize, /measureMagnifyCenters\(\)/);
});

test("minimap re-measures dash centers when the rail's own box changes", () => {
  // Pane layout can move the centered stack without changing its markers or
  // resizing the window. Observe the rail itself to keep hover centers current.
  assert.match(minimap, /new ResizeObserver\(\(\) => \{[\s\S]*?measureMagnifyCenters\)/);
  const railObserver = minimap.slice(
    minimap.indexOf("const rail = railRef.current;\n    if (!active || !rail || typeof ResizeObserver"),
    minimap.indexOf("const jumpTo = useCallback("),
  );
  assert.ok(railObserver.length > 0, "the rail must be observed for its own resizes");
  assert.match(railObserver, /observer\.observe\(rail\)/);
  assert.match(railObserver, /observer\.disconnect\(\)/);
  assert.match(railObserver, /cancelAnimationFrame\(frame\)/);
  // `overflows` gates whether the rail is mounted, so the observer must reattach.
  assert.match(railObserver, /\}, \[active, measureMagnifyCenters, overflows\]\)/);
});

test("motion feedback is composited, bounded, and accessible", () => {
  assert.match(styles, /@keyframes route-surface-in/);
  assert.match(styles, /@keyframes work-panel-in/);
  assert.match(styles, /@keyframes work-panel-out/);
  assert.match(styles, /min-width: var\(--work-panel-width\)/);
  assert.match(styles, /\.composer-shell:focus-within/);
  assert.match(styles, /\.app-shell:has\(\.app-scenic-backdrop\[data-active="true"\]\)[\s\S]*?backdrop-filter:\s*blur/);
  assert.match(styles, /\.chat-error-notice > span[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.route-surface,[\s\S]*?animation-duration:\s*0\.01ms !important/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.work-panel\.is-exiting[\s\S]*?animation-duration:\s*0\.01ms !important/,
  );
});
