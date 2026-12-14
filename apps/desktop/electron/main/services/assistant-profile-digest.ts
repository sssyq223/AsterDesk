import { summarizeAssistantProfile, type RuntimeProviderConfig } from "@asterdesk/agent-runtime";
import type { HostProcess } from "../host-process";
import type { TurnEndedPayload } from "../runtime/session-coordination";

type Host = Pick<HostProcess, "call">;
type Prepared = { providerId: string; modelId: string; messages: string[]; snapshot: string };
type Batch = {
  host: Host;
  sessionId: string;
  turnId: string;
  turnIds: string[];
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
};

/** One canonical assistant. Retain identifiers only while waiting for a quiet period. */
export function createAssistantProfileDigest(deps: {
  getHost: () => Host | null;
  resolveProvider: (providerId: string, modelId: string) => Promise<RuntimeProviderConfig | null>;
  notify: (notification: unknown) => void;
  warn: (stage: string) => void;
  summarize?: typeof summarizeAssistantProfile;
  timers?: {
    set(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
    clear(timer: ReturnType<typeof setTimeout>): void;
  };
}) {
  const timers = deps.timers ?? { set: setTimeout, clear: clearTimeout };
  let pending: Batch | undefined;
  let disposed = false;

  function cancel() {
    const batch = pending;
    pending = undefined;
    if (!batch) return;
    if (batch.timer) timers.clear(batch.timer);
    batch.controller.abort();
  }

  function started(host: Host, sessionId: string, turnId: string, eligible: boolean) {
    if (disposed || deps.getHost() !== host) return;
    const previous = pending?.host === host && pending.sessionId === sessionId ? pending.turnIds : [];
    cancel();
    if (eligible) pending = { host, sessionId, turnId, turnIds: previous, controller: new AbortController() };
  }

  function ended({ sessionId, turnId, reason }: TurnEndedPayload) {
    const batch = pending;
    if (!batch || batch.sessionId !== sessionId || batch.turnId !== turnId || batch.timer) return;
    if (reason !== "completed" || batch.host !== deps.getHost()) return cancel();
    batch.turnIds = [...batch.turnIds, turnId].slice(-6);
    batch.timer = timers.set(() => run(batch), 60_000);
    batch.timer.unref?.();
  }

  async function run(batch: Batch) {
    const { host, sessionId, turnIds, controller } = batch;
    const current = () => pending === batch && deps.getHost() === host && !controller.signal.aborted;
    const prepare = () => host.call<Prepared | null>("memory.profile.prepare", { sessionId, turnIds });
    let stage = "prepare";
    const timeout = timers.set(() => {
      if (current()) {
        cancel();
        deps.warn("timeout");
      }
    }, 45_000);
    timeout.unref?.();
    try {
      if (!current()) return;
      const input = await prepare();
      if (!input || !current()) return;
      stage = "provider";
      const provider = await deps.resolveProvider(input.providerId, input.modelId);
      if (!current()) return;
      if (!provider || provider.id !== input.providerId || provider.modelId !== input.modelId) {
        deps.warn(stage);
        return;
      }
      // Authorization or the transcript can change during a provider refresh.
      if ((await prepare())?.snapshot !== input.snapshot || !current()) return;
      stage = "summarize";
      const suggestions = await (deps.summarize ?? summarizeAssistantProfile)(provider, input.messages, controller.signal);
      if (!current() || !suggestions.length) return;
      stage = "submit";
      const result = await host.call<{ notifications: unknown[] } | null>("memory.profile.submit", {
        sessionId, turnIds, snapshot: input.snapshot, suggestions,
      });
      if (current()) for (const notification of result?.notifications ?? []) deps.notify(notification);
    } catch {
      // Provider and parser errors may include user text or authentication details.
      if (current()) deps.warn(stage);
    } finally {
      timers.clear(timeout);
      if (pending === batch) pending = undefined;
    }
  }

  return { started, ended, cancel, dispose() { disposed = true; cancel(); } };
}

export type AssistantProfileDigest = ReturnType<typeof createAssistantProfileDigest>;
