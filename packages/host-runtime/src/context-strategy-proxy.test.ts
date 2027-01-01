import { afterEach, expect, it, vi } from "vitest";
import type { SidecarHostLink } from "./agent-sidecar.js";
import { AgentSidecar } from "./agent-sidecar.js";

const sidecars: AgentSidecar[] = [];
afterEach(async () => { await Promise.all(sidecars.splice(0).map(sidecar => sidecar.dispose())); });

function fixture(sessionId?: string | null, host?: SidecarHostLink) {
  const source = `
    const pending = new Map(); let sequence = 0;
    const send = value => console.log(JSON.stringify(value));
    require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
      const request = JSON.parse(line);
      if (!request.method) { pending.get(request.id)?.(request); pending.delete(request.id); return; }
      const id = 'proxy-' + sequence++;
      const response = new Promise(resolve => pending.set(id, resolve));
      send({ id, method: 'host.proxy', params: request.params });
      send({ id: request.id, result: await response });
    });`;
  const sidecar = new AgentSidecar({ sessionId, launch: { command: process.execPath, args: ["-e", source] }, onStderr: () => {} });
  sidecars.push(sidecar);
  const call = vi.fn(async <T>(): Promise<T> => ({ ok: true }) as T);
  sidecar.setHost(host ?? { call, onNotification: () => () => {}, onExit: () => () => {} });
  const probe = (method: string, sessionId: unknown, sourceSessionId: unknown = sessionId) =>
    sidecar.call<{ result?: unknown; error?: { data?: { errorCode?: string } } }>("probe", {
      method, params: { sessionId, pluginId: "demo.notes", strategyId: "notes", sourceGeneration: Number.MAX_SAFE_INTEGER, leaseGeneration: 1, operationGeneration: 1 }, sourceSessionId,
    });
  return { call, probe, sidecar };
}

it.each(["contextStrategy.open", "contextStrategy.begin", "contextStrategy.cancel", "contextStrategy.close", "contextStrategy.read", "contextStrategy.validate", "contextStrategy.write", "contextStrategy.history"])(
  "forwards %s through the real proxy only for its bound local session", async method => {
    const valid = fixture("session");
    expect((await valid.probe(method, "session")).result).toEqual({ ok: true });
    expect(valid.call).toHaveBeenCalledWith(method, expect.objectContaining({ sessionId: "session", pluginId: "demo.notes", sourceGeneration: expect.any(Number) }));
    valid.call.mockClear();
    expect((await valid.probe(method, "other")).error?.data?.errorCode).toBe("PERMISSION_DENIED");
    expect((await valid.probe(method, "session", "other")).error?.data?.errorCode).toBe("PERMISSION_DENIED");
    expect(valid.call).not.toHaveBeenCalled();
    for (const bound of [undefined, null, "native-pi:session", "remote:session"]) {
      const invalid = fixture(bound);
      expect((await invalid.probe(method, bound ?? "session")).error?.data?.errorCode).toBe("PERMISSION_DENIED");
      expect(invalid.call).not.toHaveBeenCalled();
    }
  },
);


it("stamps source order before any request, overwrites worker claims, and retains a source across rebind", async () => {
  const requests: Record<string, unknown>[] = [];
  const host: SidecarHostLink = {
    call: async <T>(_method: string, params?: unknown): Promise<T> => {
      requests.push(params as Record<string, unknown>); return { ok: true } as T;
    }, onNotification: () => () => {}, onExit: () => () => {},
  };
  const old = fixture("session", host);
  const replacement = fixture("session", host);
  await replacement.probe("contextStrategy.open", "session");
  await old.probe("contextStrategy.open", "session");
  expect(requests[0].sourceGeneration).toBe(2);
  expect(requests[1].sourceGeneration).toBe(1);
  old.sidecar.setHost(host);
  await old.probe("contextStrategy.close", "session");
  expect(requests[2].sourceGeneration).toBe(1);
});
