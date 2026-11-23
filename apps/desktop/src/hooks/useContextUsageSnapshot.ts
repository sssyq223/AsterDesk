import { api } from "../lib/api";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentStatus, ContextCompactionMark, SessionSummary, UiMessage } from "@asterdesk/shared";
import { contextParentTailAnchor, hasContextEstimate, contextSnapshotIdentity, readContextEstimate, writeContextEstimate } from "../lib/context-usage-snapshot";

export function useContextUsageSnapshot(
  session: SessionSummary | undefined,
  messages: readonly UiMessage[],
  checkpoint: ContextCompactionMark | undefined,
  configuredWindow: number,
  status: AgentStatus | undefined,
  historyReady = true,
  sameSessionRunning = false,
  historyStart?: number,
) {
  const identity = historyReady ? contextSnapshotIdentity(session, messages, checkpoint, configuredWindow) : undefined;
  const [cold, setCold] = useState<{ key: string; scope: string; pendingHistory: boolean; status: AgentStatus }>();
  const bindings = useRef(new WeakMap<AgentStatus, { fingerprint: string | undefined; sessionId: string | undefined }>());
  const sessionId = identity?.sessionId;
  const fingerprint = identity?.fingerprint;
  const generation = identity?.generation;
  const modelId = identity?.modelId;
  const coldSessionId = session?.id;
  // Missing history is not proof of generation zero. Only fresh reads may
  // supply a generation before the selected transcript has been hydrated.
  const expectedGeneration = checkpoint?.generation ?? (historyReady ? 0 : undefined);
  const runtimeBusy = status?.sessionId === coldSessionId && !!(status?.isRunning || status?.currentTurnId);
  const busy = runtimeBusy || (!!coldSessionId && sameSessionRunning);
  const binding = status ? bindings.current.get(status) : undefined;
  const live = historyReady && !!coldSessionId && status?.sessionId === coldSessionId &&
    (!session?.modelId || status.modelId === session.modelId) &&
    hasContextEstimate(status) && (status.contextGeneration ?? 0) === expectedGeneration &&
    (runtimeBusy || !binding || binding.fingerprint === fingerprint);
  // A write made while live must be visible when that frame becomes unknown.
  // Memoizing only the transcript identity kept the initial cache miss forever.
  const restored = useMemo(() => readContextEstimate(
    sessionId && fingerprint && generation !== undefined ? { sessionId, fingerprint, generation } : undefined,
  ), [sessionId, fingerprint, generation, live]);
  useEffect(() => {
    // Do not permanently bind an early status to an incomplete identity.
    if (!status || !identity) return;
    if (!bindings.current.has(status)) {
      bindings.current.set(status, { fingerprint, sessionId });
    }
    const binding = bindings.current.get(status);
    if (!sessionId || !fingerprint || generation === undefined ||
      binding?.sessionId !== sessionId || binding.fingerprint !== fingerprint) return;
    if (!busy) writeContextEstimate({ sessionId, fingerprint, generation, modelId }, status);
  }, [sessionId, fingerprint, generation, modelId, status, busy]);
  const tail = messages.findLast((message) => !message.parentToolCallId);
  // Query eligibility is broader than cache eligibility. Turn transitions retire
  // in-flight reads too, even before the transcript/summary catches up.
  const coldKey = session ? JSON.stringify([session.id, session.updatedAt, session.messageCount,
    session.providerId, session.modelId, session.thinkingLevel, configuredWindow,
    tail?.id, tail?.createdAt, tail?.status, checkpoint?.id, expectedGeneration,
    busy, status?.currentTurnId, historyReady]) : undefined;
  const entryScope = session ? JSON.stringify([session.id, session.updatedAt, session.messageCount,
    session.providerId, session.modelId, session.thinkingLevel, configuredWindow,
    busy, status?.currentTurnId]) : undefined;
  const previousScope = useRef(entryScope);
  const entryHandoff = cold?.pendingHistory && cold.scope === entryScope && previousScope.current === entryScope;
  const currentCold = !live && cold && cold.scope === entryScope && previousScope.current === entryScope &&
    (cold.key === coldKey || entryHandoff) &&
    (expectedGeneration === undefined || (cold.status.contextGeneration ?? 0) === expectedGeneration)
    ? cold.status : undefined;
  useEffect(() => {
    // A live estimate supersedes even a completed cold read at the same key.
    // Retire it rather than letting a later unknown frame revive stale images
    // or letting pending-history adoption overwrite the newer live cache.
    if (live || previousScope.current !== entryScope) setCold(undefined);
    previousScope.current = entryScope;
    // Adopt a fresh entry result once against the fully loaded identity. Later
    // tail replacements must again invalidate it, even if metadata is unchanged.
    if (historyReady && currentCold && cold?.pendingHistory && coldKey && entryScope) {
      setCold({ key: coldKey, scope: entryScope, pendingHistory: false, status: currentCold });
      if (identity && !busy) writeContextEstimate(identity, currentCold);
    }
  }, [historyReady, currentCold, cold, coldKey, entryScope, busy, live]);
  // The token-only display cache cannot supply live image blocks. Refresh once
  // from the authoritative context reader even when cached tokens are visible.
  const available = live || !!currentCold;
  // Carry is display-only and never makes a fresh status request unnecessary.
  const continuityKey = session ? JSON.stringify([session.id, session.providerId,
    session.modelId, session.thinkingLevel, configuredWindow, checkpoint?.id,
    expectedGeneration]) : undefined;
  const lastObserved = useRef<{
    key: string; ids: string[]; latestIds: string[];
    knownStart: number | undefined; latestStart: number | undefined; messageCount: number | undefined;
    status: AgentStatus | NonNullable<typeof restored>;
  } | undefined>(undefined);
  const observed = live ? status : hasContextEstimate(currentCold) ? currentCold :
    !busy && hasContextEstimate(restored) ? restored : undefined;
  // Cache continuity may supply only the prior confirmed display, never the
  // current budget, generation or images. The fingerprint already pins scope.
  const known = observed?.contextUsageState === "awaiting" && observed.contextDisplayTokens === undefined &&
    restored?.contextUsageState === "awaiting" && observed.contextWindow === restored.contextWindow
    ? { ...observed, contextDisplayTokens: restored.contextDisplayTokens } : observed;
  const prior = lastObserved.current;
  const parents = messages.filter(message => !message.parentToolCallId);
  const ids = parents.map(message => message.id);
  // A raw history offset delta bounds retired parents (delegate rows may also
  // occupy that delta). Missing/invalid offsets never prove pagination.
  const retirementBudget = (previousStart: number | undefined) =>
    historyStart !== undefined && previousStart !== undefined &&
    Number.isInteger(historyStart) && historyStart >= 0 &&
    Number.isInteger(previousStart) && previousStart >= 0 && historyStart > previousStart
      ? historyStart - previousStart : 0;
  const anchor = prior ? contextParentTailAnchor(prior.ids, ids, retirementBudget(prior.knownStart)) : undefined;
  const countDecreased = prior?.messageCount !== undefined && session?.messageCount !== undefined &&
    session.messageCount < prior.messageCount;
  const continuous = !countDecreased && anchor !== undefined && prior !== undefined &&
    contextParentTailAnchor(prior.latestIds, ids, retirementBudget(prior.latestStart)) !== undefined;
  // Keep the known boundary so an assistant placeholder cannot hide the user
  // append, including the store commit before runningSessions is published.
  const appendedUser = anchor !== undefined && parents.slice(anchor + 1).some(message => message.role === "user");
  const sending = busy || (appendedUser && (tail?.role === "user" || tail?.status === "streaming"));
  const carried = prior && prior.key === continuityKey && continuous && sending
    ? prior.status : undefined;
  useEffect(() => {
    if (known && continuityKey) {
      lastObserved.current = { key: continuityKey, ids, latestIds: ids,
        knownStart: historyStart, latestStart: historyStart, messageCount: session?.messageCount, status: known };
    } else if (carried && prior) {
      lastObserved.current = { ...prior, latestIds: ids, latestStart: historyStart };
    } else {
      lastObserved.current = undefined;
    }
  });

  useEffect(() => {
    if (!coldSessionId || !coldKey || !entryScope || available) return;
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
          (!session?.modelId || result.status.modelId === session.modelId) &&
          (expectedGeneration === undefined || (result.status.contextGeneration ?? 0) === expectedGeneration)) {
          complete = true;
          setCold({ key: coldKey, scope: entryScope, pendingHistory: !historyReady, status: result.status });
          if (identity && !busy) writeContextEstimate(identity, result.status);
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
  }, [coldSessionId, coldKey, entryScope, expectedGeneration, available]);
  // A running/preparing flag is not an estimate. It blocks idle cache reuse,
  // but must not block an authoritative read (which may repair a stale flag).
  // Append-only token continuity is not evidence that old images remain loaded.
  return known ?? (carried ? { ...carried, contextImageCount: undefined } : undefined);
}
