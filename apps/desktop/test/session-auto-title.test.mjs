import { readAppSource, readStoreSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [store, sidebarPreferences, api, app, main, protocol, runtime] = await Promise.all([
  readStoreSource(),
  read("../src/lib/sidebar-preferences.ts"),
  read("../src/lib/api.ts"),
  readAppSource(),
  readMainSource(),
  read("../../../packages/shared/src/protocol.ts"),
  read("../../../packages/agent-runtime/src/session-title-summarize.ts"),
]);
const sidebarPreferenceTypes = await read("../../../packages/shared/src/sidebar-preferences.ts");

test("session title summarization is wired through the full desktop path", () => {
  assert.match(protocol, /sessionSummarizeTitle: "asterdesk\/session\/summarizeTitle"/);
  assert.match(api, /summarizeSessionTitle: \(req: SessionSummarizeTitleRequest\)/);
  assert.match(api, /IPC\.invoke\.sessionSummarizeTitle/);
  assert.match(main, /handle\(IPC\.invoke\.sessionSummarizeTitle/);
  assert.match(main, /resolveAgentRuntimeLaunch\(/);
  assert.match(main, /summarizeSessionTitle\(/);
  assert.match(main, /thinkingLevel: "off"/);
  assert.match(runtime, /completeOneShot\(/);
});

test("automatic title generation starts after prompt admission and retries after the first turn", () => {
  assert.match(store, /await api\.prompt\([\s\S]*fallbackTitlePromise[\s\S]*triggerAutoTitleSummarization\(startedIn\)/);
  assert.match(store, /event\.type === "agent_end"[\s\S]*triggerAutoTitleSummarization/);
  assert.match(store, /summarizingSessionIds\.has\(sessionId\)/);
  assert.match(store, /summarizingSessionIds\.delete\(sessionId\)/);
  assert.match(store, /summarizedSessionIds\.add\(sessionId\)/);
  assert.match(store, /retryAfterInFlightSessionIds\.add\(sessionId\)/);
  assert.match(store, /shouldRetry && !summarizedSessionIds\.has\(sessionId\)/);
  assert.match(store, /manualTitle/);
  assert.match(store, /!isDefaultSessionTitle\(session\.title\)/);
  assert.match(store, /promptFallbackSessionTitle\(firstUser\.content, ""\)/);
  assert.match(store, /initialSidebarPreferences\.sessionMeta/);
  assert.match(store, /manualTitle: true/);
  assert.match(sidebarPreferenceTypes, /manualTitle\?: boolean/);
  assert.match(sidebarPreferences, /raw\.manualTitle/);
  assert.match(store, /kind: "interactive"/);
  // Task outcomes retain their native kind, but delivery now belongs to Main
  // so a suspended renderer cannot lose the notification.
  assert.match(main, /function taskNotificationNotice\([\s\S]*?kind: "task"/);
  assert.match(main, /const notice = taskNotificationNotice\(notification, state\.updaterLocale\);\s*if \(notice\) void nativeNotifications\.show\(notice\);/);
  assert.match(app, /api\.onNotificationChanged\(\(notification\) => \{[\s\S]*?receiveNotification\(notification\)/);
  assert.match(main, /kind\?: "task" \| "interactive"/);
  assert.match(main, /shouldShowNativeNotification\(/);
});
