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
  const coldSessionId = session?.id;
  const expectedGeneration = checkpoint?.generation ?? 0;
  const busy = status?.sessionId === coldSessionId && !!(status?.isRunning || status?.currentTurnId);
  const binding = status ? bindings.current.get(status) : undefined;
  const live = !!coldSessionId && status?.sessionId === coldSessionId &&
    hasContextEstimate(status) && (status.contextGeneration ?? 0) === expectedGeneration &&
    (busy || !binding || binding.fingerprint === fingerprint);
  // A write made while live must be visible when that frame becomes unknown.
  // Memoizing only the transcript identity kept the initial cache miss forever.
  const restored = useMemo(() => readContextEstimate(
    sessionId && fingerprint && generation !== undefined ? { sessionId, fingerprint, generation } : undefined,
  ), [sessionId, fingerprint, generation, live]);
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
  const tail = messages.findLast((message) => !message.parentToolCallId);
  // Query eligibility is broader than cache eligibility. Turn transitions retire
  // in-flight reads too, even before the transcript/summary catches up.
  const coldKey = session ? JSON.stringify([session.id, session.updatedAt, session.messageCount,
    session.providerId, session.modelId, session.thinkingLevel, configuredWindow,
    tail?.id, tail?.createdAt, tail?.status, checkpoint?.id, expectedGeneration,
    busy, status?.currentTurnId]) : undefined;
  const currentCold = cold?.key === coldKey ? cold?.status : undefined;
  const available = live || !!currentCold || (!busy && hasContextEstimate(restored));
  useEffect(() => {
    if (!coldSessionId || !coldKey || available) return;
    let cancelled = false;
    let inFlight = false;
    let complete = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Fast startup retries then low-frequency recovery only while foreground and
    // unknown. A late backend/config recovery must not require a new prompt.
    const RETRY_DELAYS_MS = [400, 1200, 3000, 6000, 30000, 60000];
    const visible = () => document.visibilityState !== "hidden";
    const clearTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const read = async () => {
      clearTimer();
      if (cancelled || complete || inFlight || !visible()) return;
      inFlight = true;
      try {
        const result = await api.getStatus(coldSessionId);
        if (cancelled) return;
        if (result.status.sessionId === coldSessionId && hasContextEstimate(result.status) &&
          (result.status.contextGeneration ?? 0) === expectedGeneration) {
          complete = true;
          setCold({ key: coldKey, status: result.status });
          if (identity) writeContextEstimate(identity, result.status);
        }
      } catch {
        // Unknown stays unknown; neither errors nor historical usage become zero.
      } finally {
        inFlight = false;
        const delay = RETRY_DELAYS_MS[Math.min(attempt++, RETRY_DELAYS_MS.length - 1)];
        if (!cancelled && !complete && visible() && delay !== undefined) {
          timer = setTimeout(() => void read(), delay);
        }
      }
    };
    const resume = () => {
      if (cancelled || complete || inFlight || !visible()) return;
      attempt = 0;
      void read();
    };
    const visibilityChanged = () => {
      if (!visible()) clearTimer();
      else resume();
    };
    const offHostStatus = api.onHostStatus((event) => { if (event.ok) resume(); });
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", visibilityChanged);
    void read();
    return () => {
      cancelled = true;
      clearTimer();
      offHostStatus();
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
    // `identity` is intentionally not a dependency: `coldKey` pins its inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coldSessionId, coldKey, expectedGeneration, available]);
  // A running/preparing flag is not an estimate. It blocks idle cache reuse,
  // but must not block an authoritative read (which may repair a stale flag).
  return live ? status : currentCold ?? (!busy ? restored : undefined);
}
