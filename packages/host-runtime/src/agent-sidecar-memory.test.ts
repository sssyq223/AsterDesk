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

  it.each(["memory.manage", "memory.settings.set", "memory.save", "memory.candidate.accept", "memory.autoSave", "memory.compactionSave"])(
    "keeps %s unavailable to the model sidecar", async (method) => {
      const { sidecar, call, write } = proxyFixture();
      await sidecar.onLine(JSON.stringify({ jsonrpc: "2.0", id: "blocked", method: "host.proxy", params: {
        method, params: { sessionId: "pilot", enabled: true },
      } }));
      expect(call).not.toHaveBeenCalled();
      expect(JSON.parse(write.mock.calls[0][0]).error.code).toBe(-32601);
    },
  );

  // A report that arrives after Stop wakes the parent into a turn of its own.
  // The loop owns that row, so these two must stay reachable; blocking them
  // silently dropped the wake onto an id no ledger knows, and its messages
  // landed with no turn at all.
  it.each(["session.beginTurn", "session.endTurn"])(
    "lets the agent loop open and close its own turn through %s",
    async (method) => {
      const { sidecar, call, write } = proxyFixture();
      await sidecar.onLine(JSON.stringify({ jsonrpc: "2.0", id: "turn", method: "host.proxy", params: {
        method, params: { sessionId: "pilot", turnId: "turn-1" },
      } }));
      expect(call).toHaveBeenCalledWith(method, { sessionId: "pilot", turnId: "turn-1" });
      expect(JSON.parse(write.mock.calls[0][0]).error).toBeUndefined();
    },
  );
});
