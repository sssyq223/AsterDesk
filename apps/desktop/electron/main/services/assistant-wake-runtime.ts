import type { RuntimeProviderConfig } from "@asterdesk/agent-runtime";
import { parseAssistantWakeDispatchContext } from "@asterdesk/agent-runtime";
import { generateAssistantWake, type AssistantWakeInput, type AssistantWakeResult } from "./assistant-wake-model";
import type { WakeGenerationInput } from "./assistant-wake-schedule";

type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Sidecar = { call<T = unknown>(method: string, params?: unknown): Promise<T> };
export type AssistantWakeCurrent = {
  binding: RuntimeProviderConfig;
  persona?: string;
  refreshAuth?: () => Promise<void>;
};
/** Read ports must return small, authorized snapshots, never the full controller state. */
export type AssistantWakeReadPort = (host: Host, sessionId: string, signal: AbortSignal) => Promise<unknown>;
export type AssistantWakeRuntimeDependencies = {
  host(): Host | null;
  sidecar(): Sidecar | null;
  resolveCurrent(sessionId: string): Promise<AssistantWakeCurrent>;
  readTasks?: AssistantWakeReadPort;
  readReminders?: AssistantWakeReadPort;
};

// Keep headroom under the runtime's 64,000-character serialized request limit.
// Count JSON escaping, prompt, persona and envelope rather than raw content.
const CONTEXT_BUDGET = 60_000;
const refused = (error: AssistantWakeResult["error"]): AssistantWakeResult => ({
  text: null, error,
  accounting: { modelRequests: 0, responses: 0, readToolCalls: 0, unreportedRequests: 0 },
});

function recentMessages(input: { prompt: string; dispatchContext?: unknown; messages: readonly Pick<WakeGenerationInput["messages"][number], "role" | "content" | "status" | "displayTruncated">[] }, now: string, persona?: string): AssistantWakeInput["messages"] | undefined {
  const newestUser = input.messages.findLast(message => message.role === "user");
  // Never conceal an unfinished/truncated newest user decision by using older history.
  if (newestUser && (newestUser.status !== "complete" || newestUser.displayTruncated)) return;
  const complete = input.messages.filter(message => message.status === "complete" && !message.displayTruncated);
  let used = JSON.stringify({ now, wakePrompt: input.prompt, dispatchContext: input.dispatchContext, instructions: persona ?? "", originalConversation: [] }).length + 1024;
  if (used > CONTEXT_BUDGET) return;
  let start = complete.length;
  for (let index = complete.length - 1; index >= 0; index--) {
    const { role, content } = complete[index];
    const size = JSON.stringify({ role, content }).length + 1;
    if (used + size > CONTEXT_BUDGET) break;
    used += size;
    start = index;
  }
  if ((complete.length && start === complete.length) || (newestUser && complete.lastIndexOf(newestUser) < start)) return;
  return complete.slice(start).map(({ role, content }) => ({ role, content }));
}

/** Controller generateWake port. Resolves current state per dispatch; stages only. */
export function createAssistantWakeRuntime(deps: AssistantWakeRuntimeDependencies) {
  return async function generateWake(input: WakeGenerationInput, signal: AbortSignal): Promise<AssistantWakeResult> {
    const host = deps.host(), sidecar = deps.sidecar();
    const current = () => !signal.aborted && !!host && !!sidecar && deps.host() === host && deps.sidecar() === sidecar;
    if (!host || !sidecar || !current()) return refused("aborted");
    if (!input || typeof input.sessionId !== "string" || !input.sessionId || typeof input.prompt !== "string" ||
        !input.prompt.trim() || input.prompt.length > 4000 || !Number.isFinite(input.now) ||
        !Number.isFinite(new Date(input.now).getTime()) || !Array.isArray(input.messages) ||
        !input.messages.every(message => message && ["user", "assistant", "system", "tool"].includes(message.role) && typeof message.content === "string")) {
      return refused("invalid_input");
    }
    const dispatchContext = parseAssistantWakeDispatchContext(input.dispatchContext, input.sessionId, new Date(input.now).toISOString());
    if (input.dispatchContext !== undefined && !dispatchContext) return refused("invalid_input");
    // Capture only text and completeness metadata, never attachments or replay data.
    const data = { ...input, dispatchContext, messages: input.messages.map(({ role, content, status, displayTruncated }) =>
      ({ role, content, status, displayTruncated })) };
    const now = new Date(data.now).toISOString();
    const selected = await deps.resolveCurrent(data.sessionId);
    if (!current()) return refused("aborted");
    const { persona } = selected;
    const binding = { ...selected.binding };
    // The worker supplies its own session-scoped auth resolver; functions cannot
    // cross RPC. Never invoke the main-process resolveAuth as a fallback.
    delete binding.resolveAuth;
    if (persona !== undefined && (typeof persona !== "string" || persona.length > 16_000)) return refused("invalid_input");
    const messages = recentMessages(data, now, persona);
    if (!messages) return refused("input_budget");
    const readData: NonNullable<AssistantWakeInput["readData"]> = {};
    for (const [key, read] of [["tasks", deps.readTasks], ["reminders", deps.readReminders]] as const) {
      if (!read) continue;
      const snapshot = await read(host, data.sessionId, signal);
      if (!current()) return refused("aborted");
      const encoded = JSON.stringify(snapshot === undefined ? { available: false } : { available: true, snapshot });
      if (encoded.length > 16_000) return refused("input_budget");
      if (snapshot !== undefined) readData[key] = (JSON.parse(encoded) as { snapshot: unknown }).snapshot;
    }
    if (selected.refreshAuth) await selected.refreshAuth();
    if (!current()) return refused("aborted");
    const result = await generateAssistantWake(sidecar, binding, {
      sessionId: data.sessionId, wakePrompt: data.prompt, now, messages,
      ...(dispatchContext ? { dispatchContext } : {}),
      instructions: persona, ...(Object.keys(readData).length ? { readData } : {}),
    }, signal);
    return current() ? result : { ...result, text: null, error: "aborted" };
  };
}
