import { readAppSource, readStoreSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { register } from "node:module";
import { formatSessionLink, IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { hasTitlePlugin } = await import("../electron/main/services/plugin-auto-title.ts");
const { promptFallbackSessionTitle } = await import("../src/stores/runtime/session-title-runtime.ts");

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

test("automatic summary yields only to a ready, approved process in the session project", async () => {
  const handlers = new Map();
  const permissions = new Set(["session.autoTitle"]);
  const plugin = { manifest: { id: "demo.title" }, ready: true, child: {}, permissions };
  const scopes = new Map([[plugin.manifest.id, { mode: "projects", projects: ["/inside"] }]]);
  let projectPath = "/inside";
  const host = { async call(method) {
    if (method === "session.get") return { session: { id: "s", projectPath } };
    assert.equal(method, "settings.get");
    throw new Error("built-in path reached"); // Stop before resolving or calling any provider.
  } };
  registerAgentIpc({
    registrar: { handle: (key, fn) => handlers.set(key, fn) },
    getHost: () => host, getSidecar: () => null, getAgentHostBridge: () => null,
    pluginHandlesTitle: path => hasTitlePlugin({ listLoaded: () => [plugin] }, scopes, path),
  });
  const summarize = handlers.get(IPC.invoke.sessionSummarizeTitle);
  const req = { sessionId: "s", userPrompt: "prompt" };
  const automatic = () => summarize(req, { automatic: true });
  assert.deepEqual(await automatic(), { title: "" });
  await assert.rejects(summarize(req), /built-in path reached/);
  projectPath = "/outside";
  await assert.rejects(automatic(), /built-in path reached/);
  projectPath = "/inside";
  plugin.ready = false;
  await assert.rejects(automatic(), /built-in path reached/);
  plugin.ready = true;
  permissions.clear();
  await assert.rejects(automatic(), /built-in path reached/);
});

test("prompt fallback keeps the last Unicode scalar intact for the host CAS", () => {
  const title = "a".repeat(47) + "🌙";
  assert.equal(promptFallbackSessionTitle(title + " extra", "New task"), title);
});

test("prompt fallback strips raw session-reference Markdown link syntax", () => {
  const ref = formatSessionLink("905c1c4b-7ae2-4830-a211-a2ced7b7bde2", "查询AsterDesk额度与GPT模型调用问题（分支）");
  assert.equal(
    promptFallbackSessionTitle(`${ref}，这是什么bug`, "New task"),
    "查询AsterDesk额度与GPT模型调用问题（分支），这是什么bug",
  );
});
