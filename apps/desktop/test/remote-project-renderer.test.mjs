import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { IPC, PROTOCOL_VERSION } from "../../../packages/shared/src/protocol.ts";
import { en } from "../../../packages/i18n/src/locales/en/index.ts";

test("create, switch and restore a paired read-only workspace without local work", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: {
      "@asterdesk/shared": fileURLToPath(new URL("../../../packages/shared/src/index.ts", import.meta.url)),
    } },
  });
  t.after(() => server.close());
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } } });
  const { useAppStore: store } = await server.ssrLoadModule("/src/stores/app-store.ts");
  const { ProjectCreateDialog } = await server.ssrLoadModule("/src/components/ProjectCreateDialog.tsx");
  const { ChatSurface } = await server.ssrLoadModule("/src/components/ChatSurface.tsx");
  const { api } = await server.ssrLoadModule("/src/lib/api.ts");
  const get = store.getState;
  const initial = { ...store.getInitialState() };
  // React SSR reads Zustand's initial snapshot rather than the live browser snapshot.
  const render = (component) => {
    Object.assign(store.getInitialState(), get());
    return renderToStaticMarkup(createElement(component));
  };
  const local = { path: "/local", name: "Local" };
  const remote = { path: "remote-project:00000000-0000-4000-8000-000000000001", name: "Archive" };
  const binding = { hostKey: "paired", path: "/remote/files" };
  const group = { primaryPath: remote.path, name: remote.name, remote: binding };
  const i = IPC.invoke;
  const unexpected = [];
  const creates = [];
  const selections = [];
  let workspace = local;
  let pending;
  const replies = {
    [i.settingsGet]: {}, [i.appGetVersion]: { protocolVersion: PROTOCOL_VERSION },
    [i.appHealth]: { ok: true }, [i.appGetOnboarding]: {}, [i.providersList]: { providers: [] },
    [i.sessionList]: { sessions: [{ id: "prior", projectPath: local.path, title: "Previous" }] },
    [i.pluginList]: { plugins: [] }, [i.pluginViews]: [], [i.plansPending]: { plans: [] },
    [i.notificationList]: { notifications: [], unreadCount: 0 }, [i.assistantSnapshot]: { sessions: [] },
    [i.sidebarPreferencesSave]: {},
    [i.remoteHostList]: { hosts: [{ hostKey: binding.hostKey, label: "Paired host", connected: false }] },
  };
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  globalThis.window = { piDesktop: { async invoke(channel, input) {
    if (channel === i.sidebarPreferencesLoad) {
      return { ok: true, data: { preferences: input, dataDirectory: "test-only" } };
    }
    if (channel === i.projectGroupCreateRemote) {
      creates.push(input);
      if (pending) await pending.promise;
      return { ok: true, data: { group } };
    }
    if (channel === i.projectSet) {
      selections.push(input);
      workspace = [local, remote].find((item) => item.path === input);
    }
    if (channel === i.projectSet || channel === i.projectGet) return { ok: true, data: { workspace } };
    if (!Object.hasOwn(replies, channel)) unexpected.push(channel);
    return { ok: true, data: replies[channel] };
  } } };

  await get().bootstrap();
  assert.equal(get().error, null);
  store.setState({ activeSessionId: "prior", messages: [{ role: "user", content: "Local" }] });
  await get().openProject();
  assert.match(render(ProjectCreateDialog), /data-project-source="remote"/);
  const { hosts } = await api.listRemoteHosts();
  const input = { name: " Archive ", hostKey: hosts[0].hostKey, path: " /remote/files " };
  await get().createProjectFromRemote(input);
  assert.deepEqual(creates, [{ name: remote.name, ...binding }]);
  assert.deepEqual(selections, [remote.path]);
  assert.equal(get().createProjectDialogOpen, false);
  assert.deepEqual(get().workspace, remote);
  assert.equal(get().activeSessionId, undefined);
  assert.deepEqual(get().messages, []);
  assert.match(render(ChatSurface), /Read-only remote project/);
  await get().switchProjectPath(local.path);
  await get().openProjectPath(remote.path);
  assert.deepEqual(selections, [remote.path, local.path, remote.path]);
  store.setState(initial, true);
  await get().bootstrap();
  assert.equal(get().error, null);
  assert.deepEqual(get().workspace, remote);
  assert.equal(get().activeProjectPath, remote.path);
  assert.ok(get().openProjectPaths.includes(local.path));
  assert.ok(get().openProjectPaths.includes(remote.path));
  await get().newSession({ projectPath: remote.path });
  assert.equal(await get().sendPrompt("not a local prompt"), false);
  assert.equal(await get().moveSessionProject("prior", remote.path), false);
  assert.equal(get().activeSessionId, undefined);
  assert.deepEqual(get().sessions.map((session) => session.id), ["prior"]);

  pending = Promise.withResolvers();
  const creating = get().createProjectFromRemote(input);
  await get().switchProjectPath(local.path);
  pending.resolve();
  await creating;
  assert.deepEqual(get().workspace, local);
  assert.deepEqual(selections, [remote.path, local.path, remote.path, local.path]);
  assert.deepEqual(unexpected, []);
});
