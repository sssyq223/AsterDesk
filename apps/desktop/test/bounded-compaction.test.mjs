import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");

for (const outcome of ["normal", "landed", "unchanged", "missing"]) {
  test(`manual compaction on an oversized session: ${outcome}`, async () => {
    const handlers = new Map();
    let sent = false;
    const host = { async call(method, params) {
      if (method === "settings.get") return {};
      assert.equal(method, "session.get");
      if (!params.summaryOnly) throw new Error("Host response exceeds the desktop string limit");
      assert.equal(params.id, "large");
      if (sent && outcome === "missing") return { session: null };
      const id = sent && outcome === "landed" ? "after" : "before";
      return { session: { id: "large", modelId: "changed", ...(params.includeCompactionId ? { compaction: { id } } : {}) } };
    } };
    const sidecar = { setProjectInstructionRoot() {}, async call(method, params) {
      assert.equal(method, "agent.compact");
      assert.equal(params.modelId, "changed");
      sent = true;
      if (outcome !== "normal") throw new Error("sidecar RPC timeout: agent.compact");
      return { accepted: true };
    } };
    registerAgentIpc({
      registrar: { handle: (key, fn) => handlers.set(key, fn) },
      getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => null,
      activeTurns: new Map(), logger: { app() {} },
      resolveAgentRuntimeLaunch: async (sessionId, session) => ({ sidecarParams: { sessionId, modelId: session.modelId } }),
    });
    const result = handlers.get(IPC.invoke.agentCompact)({ sessionId: "large" });
    if (outcome === "missing" || outcome === "unchanged") await assert.rejects(result, /sidecar RPC timeout/);
    else assert.deepEqual(await result, { accepted: true });
    assert.equal(sent, true);
  });
}
