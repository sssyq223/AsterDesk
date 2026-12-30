import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("real sidebar follows controller identity without opening the assistant", async t => {
  const previousDocument = globalThis.document;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  let identity;
  try {
    const { Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const { api } = await server.ssrLoadModule("/src/lib/api.ts");
    identity = await server.ssrLoadModule("/src/lib/assistant-presentation.ts");
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const date = new Date().toISOString();
    const sessions = ["assistant", "legacy", "worker", "project-worker", "same-title"].map(id => ({
      id, title: id === "same-title" ? "Personal assistant" : id,
      projectPath: id === "project-worker" || id === "legacy" ? "/project" : null,
      createdAt: date, updatedAt: date,
    }));
    const seed = {
      sessions, sessionMeta: { legacy: { pinned: true } }, projectMeta: { "/project": { collapsed: false } },
      openProjectPaths: ["/project"], openProjects: [], workspace: null,
      activeProjectPath: null, activeSessionId: null, selectingSessionId: null,
      page: "chat", projectCollapsed: {}, sessionView: { sort: "recent", archived: false },
      notifications: [],
    };
    const rows = () => {
      Object.assign(useAppStore.getInitialState(), seed);
      globalThis.document = { documentElement: { dataset: { theme: "light" } } };
      const html = renderToStaticMarkup(createElement(I18nextProvider, { i18n },
        createElement(Sidebar, {
          collapsed: false, onToggle() {}, sidebarWidth: 275,
          onWidthChange() {}, onWidthCommit() {},
        })));
      return [...html.matchAll(/data-sidebar-session-row="([^"]+)"/g)].map(match => match[1]).sort();
    };
    const snapshot = { primarySessionId: "assistant", sessions: [{ sessionId: "assistant" }, { sessionId: "legacy" }] };
    await t.test("bootstrap snapshot hides primary and retained identities in every group", () => {
      identity.resetAssistantPresentationCache();
      identity.syncAssistantSessionIds(snapshot);
      assert.deepEqual(rows(), ["project-worker", "same-title", "worker"]);
      assert.equal(sessions.length, 5, "filtering never deletes durable sessions");
    });
    await t.test("background refresh and verified open results update the real sidebar", async t => {
      identity.resetAssistantPresentationCache();
      t.mock.method(api, "assistantSnapshot", async () => snapshot);
      assert.ok(rows().includes("assistant"));
      await identity.refreshAssistantSessionIds();
      assert.deepEqual(rows(), ["project-worker", "same-title", "worker"]);
      identity.resetAssistantPresentationCache();
      identity.rememberAssistantSessionId("assistant");
      assert.ok(!rows().includes("assistant"), "no sidebar click is needed to receive a verified identity");
      assert.ok(rows().includes("worker"));
    });
    await t.test("a task/catalog invalidation during a pending request drains a fresh snapshot", async t => {
      identity.resetAssistantPresentationCache();
      identity.syncAssistantSessionIds({ primarySessionId: "assistant" });
      const old = deferred(), fresh = deferred(), freshStarted = deferred();
      let calls = 0;
      t.mock.method(api, "assistantSnapshot", () => {
        if (++calls === 1) return old.promise;
        freshStarted.resolve();
        return fresh.promise;
      });
      const refresh = identity.refreshAssistantSessionIds();
      assert.equal(typeof identity.invalidateAssistantSessionIds, "function");
      const invalidation = identity.invalidateAssistantSessionIds();
      old.resolve({ sessions: [] });
      await freshStarted.promise;
      assert.ok(!rows().includes("assistant"), "an invalidated old snapshot must not downgrade identity");
      fresh.resolve(snapshot);
      await Promise.all([refresh, invalidation]);
      assert.deepEqual(rows(), ["project-worker", "same-title", "worker"]);
      assert.equal(calls, 2);
    });
    await t.test("an older refresh cannot erase a newer verified open or restart", async t => {
      identity.resetAssistantPresentationCache();
      const old = deferred();
      t.mock.method(api, "assistantSnapshot", () => old.promise);
      const refresh = identity.refreshAssistantSessionIds();
      identity.rememberAssistantSessionId("assistant");
      old.resolve({ sessions: [] });
      await refresh;
      assert.ok(!rows().includes("assistant"));
      identity.syncAssistantSessionIds({ primarySessionId: "legacy" });
      assert.ok(rows().includes("assistant"), "a current authoritative replacement still removes obsolete identities");
      assert.ok(!rows().includes("legacy"));
    });
    await t.test("snapshot failure retains verified identity and reset fences late results", async t => {
      identity.resetAssistantPresentationCache();
      identity.syncAssistantSessionIds(snapshot);
      t.mock.method(api, "assistantSnapshot", async () => { throw Error("offline"); });
      await identity.refreshAssistantSessionIds();
      assert.deepEqual(rows(), ["project-worker", "same-title", "worker"]);
      const old = deferred();
      t.mock.method(api, "assistantSnapshot", () => old.promise);
      const refresh = identity.refreshAssistantSessionIds();
      identity.resetAssistantPresentationCache();
      identity.rememberAssistantSessionId("legacy");
      old.resolve({ primarySessionId: "assistant" });
      await refresh;
      assert.ok(rows().includes("assistant"));
      assert.ok(!rows().includes("legacy"));
    });
  } finally {
    identity?.resetAssistantPresentationCache();
    globalThis.document = previousDocument;
    await server.close();
  }
});
