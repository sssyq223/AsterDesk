import type { AgentTool } from "@earendil-works/pi-agent-core";
import { waitForRead } from "./read-wait.js";
import type { RuntimeHost } from "../host-client.js";

/** Maps native calls to Host-issued, invocation-scoped read capabilities. */
export class ExecPermissions {
  private readonly calls = new Map<string, string>();
  constructor(private readonly host: RuntimeHost, private readonly sessionId: string) {}

  scope(callId: string): string | undefined { return this.calls.get(callId); }

  async open(callId: string, code: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const opening = this.host.call<{ scope?: unknown }>("tools.exec.begin", { sessionId: this.sessionId, toolCallId: callId, code });
    let result;
    try {
      result = await waitForRead(opening, signal);
    } catch (error) {
      if (signal?.aborted) {
        void opening.then((late) => {
          if (typeof late?.scope === "string" && late.scope) {
            return this.host.call("tools.exec.end", { sessionId: this.sessionId, scope: late.scope });
          }
        }, () => undefined).catch(() => console.warn("[exec] Late scope cleanup failed."));
      }
      throw error;
    }
    if (typeof result?.scope !== "string" || !result.scope) throw new Error("Host did not create an exec read scope.");
    const scope = result.scope;
    let closing: Promise<unknown> | undefined;
    const close = () => closing ??= this.host.call("tools.exec.end", { sessionId: this.sessionId, scope });
    const stopped = new AbortController();
    const abort = () => {
      if (stopped.signal.aborted) return;
      stopped.abort();
      void close().catch(() => console.warn("[exec] Cancelled scope cleanup failed."));
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    return {
      bind: (tool: AgentTool): AgentTool => ({ ...tool, execute: async (id, args, nestedSignal, onUpdate) => {
        this.calls.set(id, scope);
        nestedSignal?.addEventListener("abort", abort, { once: true });
        if (nestedSignal?.aborted) abort();
        try { return await tool.execute(id, args, nestedSignal, onUpdate); }
        finally { nestedSignal?.removeEventListener("abort", abort); this.calls.delete(id); }
      } }),
      close: async () => {
        try { await waitForRead(close(), stopped.signal); }
        catch (error) { if (!stopped.signal.aborted) throw error; }
        finally { signal?.removeEventListener("abort", abort); }
      },
    };
  }
}
