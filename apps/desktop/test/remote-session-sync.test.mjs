import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await import("../electron/main/agent-host-bridge.ts");
const { bridgeOperations } = await import("../electron/main/remote-racp-host.ts");
const { IPC } = await import("@asterdesk/shared");

test("remote session mutations notify desktop renderer and desktop publishSessionChange fans out to mobile subscribers", async () => {
  const desktopNotices = [];
  const stored = new Map();
  let nextId = 1;
  const makeSession = (overrides = {}) => ({
    id: `s-${nextId++}`,
    title: "Test",
    mode: "agent",
    providerId: "p1",
    modelId: "cn:deepseek-v4.1-flash",
    thinkingLevel: "off",
    permissionMode: "ask",
    projectPath: null,
    createdAt: "2026-12-27T08:00:00Z",
    updatedAt: "2026-12-27T08:00:00Z",
    ...overrides,
  });

  const host = {
    async call(method, params = {}) {
      if (method === "session.create") {
        const session = makeSession(params);
        stored.set(session.id, session);
        return { session };
      }
      if (method === "session.get") {
        return { session: stored.get(params.id) ?? null, messages: [] };
      }
      if (method === "session.configure") {
        const current = stored.get(params.id);
        const updated = { ...current, ...params, id: current.id };
        stored.set(updated.id, updated);
        return { session: updated };
      }
      if (method === "session.fork") {
        const forked = makeSession({ title: params.title ?? "Fork" });
        stored.set(forked.id, forked);
        return { session: forked };
      }
      if (method === "session.rename") {
        const current = stored.get(params.id);
        stored.set(params.id, { ...current, title: params.title });
        return { ok: true };
      }
      if (method === "session.delete") {
        stored.delete(params.id);
        return { ok: true };
      }
      if (method === "projects.list") {
        return { projects: [] };
      }
      return {};
    },
  };

  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => false,
    onSessionsChange: (event) => desktopNotices.push(event.reason),
    log: () => {},
    invoke: async () => ({}),
  });

  const ops = bridgeOperations(bridge, async () => true);
  const created = await ops.sessions.create({ modelId: "cn:deepseek-v4.1-flash" }, DESKTOP_PRINCIPAL);
  await ops.sessions.configure(created.id, { modelId: "global:hy4flash-free", thinkingLevel: "low" });
  const forked = await ops.sessions.fork(created.id, { title: "Fork" });
  await ops.sessions.rename(created.id, "Renamed");
  await ops.sessions.delete(forked.id);

  assert.deepEqual(desktopNotices, [
    "remote.session.created",
    "remote.session.changed",
    "remote.session.created",
    "remote.session.changed",
    "remote.session.deleted",
  ]);

  const sessionEvents = [];
  const hostEvents = [];
  bridge.agentHost.subscribe(
    DESKTOP_PRINCIPAL,
    { scope: "session", sessionId: created.id },
    { deliver: (envelope) => sessionEvents.push(envelope), close: () => {} },
  );
  bridge.agentHost.subscribe(
    DESKTOP_PRINCIPAL,
    { scope: "host" },
    { deliver: (envelope) => hostEvents.push(envelope), close: () => {} },
  );

  stored.set(created.id, { ...stored.get(created.id), modelId: "gpt-6.3-astra", thinkingLevel: "high" });
  await bridge.publishSessionChange("session.changed", created.id);

  assert.equal(sessionEvents.length, 1);
  assert.equal(sessionEvents[0].kind, "session.changed");
  assert.equal(sessionEvents[0].payload.session.modelId, "gpt-6.3-astra");
  assert.equal(sessionEvents[0].payload.session.thinkingLevel, "high");
  assert.equal(hostEvents.length, 1);
  assert.equal(hostEvents[0].kind, "session.changed");
  assert.equal(hostEvents[0].payload.session.modelId, "gpt-6.3-astra");
});
