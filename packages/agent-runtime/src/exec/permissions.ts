import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RuntimeHost } from "../host-client.js";

/** Maps native calls to Host-issued, invocation-scoped read capabilities. */
export class ExecPermissions {
  private readonly calls = new Map<string, string>();
  constructor(private readonly host: RuntimeHost, private readonly sessionId: string) {}

  scope(callId: string): string | undefined { return this.calls.get(callId); }

  async open(callId: string, code: string, signal?: AbortSignal) {
    const result = await this.host.call<{ scope?: unknown }>("tools.exec.begin", { sessionId: this.sessionId, toolCallId: callId, code });
    if (typeof result?.scope !== "string" || !result.scope) throw new Error("Host did not create an exec read scope.");
    const scope = result.scope;
    let closing: Promise<unknown> | undefined;
    const close = () => closing ??= this.host.call("tools.exec.end", { sessionId: this.sessionId, scope });
    const abort = () => { void close().catch(() => { /* Observed again by close() in finally. */ }); };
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
        signal?.removeEventListener("abort", abort);
        await close();
      },
    };
  }
}
