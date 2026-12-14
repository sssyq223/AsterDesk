import { describe, expect, it, vi } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

// Exercise the production reverse-RPC dispatcher, not a direct Runtime Host mock.
function proxyFixture() {
  const call = vi.fn(async () => ({ enabled: true, sessionIds: ["pilot"], active: true }));
  const write = vi.fn();
  const sidecar = Object.create(AgentSidecar.prototype) as any;
  Object.assign(sidecar, { host: { call }, child: { stdin: { write, writable: true, destroyed: false } } });
  return { sidecar, call, write };
}

describe("active memory through the real sidecar Host boundary", () => {
  it("forwards the read-only opt-in query and preserves the active result", async () => {
    const { sidecar, call, write } = proxyFixture();
    await sidecar.onLine(JSON.stringify({ jsonrpc: "2.0", id: "read", method: "host.proxy", params: {
      method: "memory.settings.get", params: { sessionId: "pilot" },
    } }));
    expect(call).toHaveBeenCalledWith("memory.settings.get", { sessionId: "pilot" });
    expect(JSON.parse(write.mock.calls[0][0])).toEqual({ jsonrpc: "2.0", id: "read", result: {
      enabled: true, sessionIds: ["pilot"], active: true,
    } });
  });

  it.each(["memory.profile.prepare", "memory.profile.submit", "memory.manage", "memory.settings.set", "memory.save", "memory.candidate.accept", "memory.autoSave", "memory.compactionSave"])(
    "keeps %s unavailable to the model sidecar", async (method) => {
      const { sidecar, call, write } = proxyFixture();
      await sidecar.onLine(JSON.stringify({ jsonrpc: "2.0", id: "blocked", method: "host.proxy", params: {
        method, params: { sessionId: "pilot", enabled: true },
      } }));
      expect(call).not.toHaveBeenCalled();
      expect(JSON.parse(write.mock.calls[0][0]).error.code).toBe(-32601);
    },
  );
});
