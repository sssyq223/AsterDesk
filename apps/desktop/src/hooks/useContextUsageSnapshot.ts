import { api } from "../lib/api";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentStatus, ContextCompactionMark, SessionSummary, UiMessage } from "@asterdesk/shared";
import { hasContextEstimate, contextSnapshotIdentity, readContextEstimate, writeContextEstimate } from "../lib/context-usage-snapshot";

export function useContextUsageSnapshot(
  session: SessionSummary | undefined,
  messages: readonly UiMessage[],
  checkpoint: ContextCompactionMark | undefined,
  configuredWindow: number,
  status: AgentStatus | undefined,
) {
  const identity = contextSnapshotIdentity(session, messages, checkpoint, configuredWindow);
  const [cold, setCold] = useState<{ key: string; status: AgentStatus }>();
  const bindings = useRef(new WeakMap<AgentStatus, { fingerprint: string | undefined; sessionId: string | undefined }>());
  const sessionId = identity?.sessionId;
  const fingerprint = identity?.fingerprint;
  const generation = identity?.generation;
  const modelId = identity?.modelId;
  const restored = useMemo(() => readContextEstimate(
    sessionId && fingerprint && generation !== undefined ? { sessionId, fingerprint, generation } : undefined,
  ), [sessionId, fingerprint, generation]);
  useEffect(() => {
    if (!status) return;
    if (!bindings.current.has(status)) {
      bindings.current.set(status, { fingerprint, sessionId });
    }
    const binding = bindings.current.get(status);
    if (!sessionId || !fingerprint || generation === undefined ||
      binding?.sessionId !== sessionId || binding.fingerprint !== fingerprint) return;
    writeContextEstimate({ sessionId, fingerprint, generation, modelId }, status);
  }, [sessionId, fingerprint, generation, modelId, status]);
  // A running/preparing runtime never falls back to old cache data. The empty
  // idle status returned by agent.getStatus before runtime creation may do so.
  const live = hasContextEstimate(status) || status?.isRunning || !!status?.currentTurnId;
  const coldSessionId = session?.id;
  const tail = messages.findLast((message) => !message.parentToolCallId);
  // Query eligibility is broader than cache eligibility (empty/user-tail sessions
  // still have a context); cache writes retain their strict settled-tail guard.
  const coldKey = session ? JSON.stringify([session.id, session.updatedAt, session.messageCount,
    session.providerId, session.modelId, session.thinkingLevel, configuredWindow,
    tail?.id, tail?.createdAt, tail?.status, checkpoint?.id, checkpoint?.generation]) : undefined;
  useEffect(() => {
    if (!coldSessionId || !coldKey || live || hasContextEstimate(restored)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Entering a session races the runtime sidecar: the first status read can land
    // before the sidecar is up (main throws "sidecar unavailable"), or before it can
    // reconstruct a cold estimate. That used to be a single silent miss, so the meter
    // stayed blank until the user sent a message and live status took over. Retry on
    // a short bounded backoff; each attempt is cheap and the main process already
    // deduplicates concurrent cold reads per session.
    const RETRY_DELAYS_MS = [400, 1200, 3000, 6000];
    const scheduleRetry = (attempt: number) => {
      const delay = RETRY_DELAYS_MS[attempt];
      if (cancelled || delay === undefined) return;
      timer = setTimeout(() => read(attempt), delay);
    };
    const read = (attempt: number) => {
      void api.getStatus(coldSessionId).then((result) => {
        if (cancelled) return;
        // A settled estimate is the only thing worth publishing. Anything else is
        // transient (sidecar still warming up, session mid-turn) and gets retried.
        if (result.status.sessionId === coldSessionId && hasContextEstimate(result.status) &&
          !result.status.isRunning && !result.status.currentTurnId) {
          setCold({ key: coldKey, status: result.status });
          if (identity) writeContextEstimate(identity, result.status);
          return;
        }
        scheduleRetry(attempt + 1);
      }).catch(() => {
        // Unknown stays unknown; never block the transcript. Retrying is safe
        // because a missing estimate is never cached.
        scheduleRetry(attempt + 1);
      });
    };
    read(0);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // `identity` is intentionally not a dependency: it is a fresh object every
    // render, and `coldKey` already pins every input it is derived from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coldSessionId, coldKey, live, restored]);
  return live ? status : restored ?? (cold?.key === coldKey ? cold?.status : undefined);
}
