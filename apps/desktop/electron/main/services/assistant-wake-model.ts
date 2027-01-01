import { randomUUID } from "node:crypto";
import type { AssistantWakeInput, AssistantWakeResult } from "@asterdesk/agent-runtime/sidecar";
import type { RuntimeProviderConfig } from "@asterdesk/agent-runtime";

export type { AssistantWakeInput, AssistantWakeResult } from "@asterdesk/agent-runtime/sidecar";
type Sidecar = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

/** Stage a wake with the caller's freshly selected session model and context. */
export async function generateAssistantWake(
  sidecar: Sidecar,
  provider: RuntimeProviderConfig,
  input: AssistantWakeInput,
  signal: AbortSignal,
): Promise<AssistantWakeResult> {
  if (signal.aborted) return { text: null, nextWake: null, error: "aborted",
    accounting: { modelRequests: 0, responses: 0, readToolCalls: 0, unreportedRequests: 0 } };
  const wakeId = randomUUID();
  // The child owns the deadline and accounting; cancellation returns its staged
  // result rather than losing usage by racing the RPC in the parent.
  const cancel = () => { void sidecar.call("assistant.wake.cancel", { sessionId: input.sessionId, wakeId })
    .catch(() => { console.warn("Assistant wake cancellation transport failed"); }); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await sidecar.call<AssistantWakeResult>("assistant.wake", { sessionId: input.sessionId, wakeId, provider, input });
    // Even failed cancellation may not admit a stale draft. The provider counts
    // remain available; transport failure of the original RPC still rejects.
    if (signal.aborted) return { ...result, text: null, nextWake: null, error: "aborted" };
    return result;
  } finally { signal.removeEventListener("abort", cancel); }
}
