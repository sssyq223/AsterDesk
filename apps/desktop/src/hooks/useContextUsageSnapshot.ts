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
    void api.getStatus(coldSessionId).then((result) => {
      if (cancelled || result.status.sessionId !== coldSessionId || !hasContextEstimate(result.status) || result.status.isRunning || result.status.currentTurnId) return;
      setCold({ key: coldKey, status: result.status });
      if (identity) writeContextEstimate(identity, result.status);
    }).catch(() => { /* Unknown stays unknown; never block the transcript. */ });
    return () => { cancelled = true; };
  }, [coldSessionId, coldKey, live, restored]);
  return live ? status : restored ?? (cold?.key === coldKey ? cold?.status : undefined);
}
