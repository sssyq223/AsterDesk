import { useEffect, useMemo, useRef } from "react";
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
  return status && (status.isRunning || hasContextEstimate(status) || status.contextGeneration !== undefined)
    ? status : restored;
}
