import { useEffect, useMemo, useState } from "react";
import type { AgentStatus } from "@asterdesk/shared";
import { api } from "../lib/api";
import type { AssistantActivityItem } from "../lib/assistant-turns";
import { collectDelegationStatuses, pendingDelegations, type SubagentOutcome } from "../lib/subagent-topology";
import { useAppStore } from "../stores/app-store";

export function useDelegationStatuses(
  items: readonly AssistantActivityItem[],
  sessionId: string | null | undefined,
  inherited?: ReadonlyMap<string, SubagentOutcome>,
) {
  const recorded = useMemo(() => inherited ?? collectDelegationStatuses(items), [inherited, items]);
  const pending = useMemo(() => pendingDelegations(items, recorded), [items, recorded]);
  const owner = pending.length ? sessionId : undefined;
  const busy = useAppStore(state => owner && state.runningSessions[owner]);
  const count = useAppStore(state => owner ? state.agentStatuses[owner]?.runningSubagents : undefined);
  // Only apply a fresh read to the exact handles it was requested for.
  const key = owner ? JSON.stringify([owner, pending]) : null;
  const [snapshot, setSnapshot] = useState<{ key: string; status: AgentStatus }>();
  useEffect(() => {
    if (busy || !owner || !key) return;
    let stale = false;
    void api.getStatus(owner).then(({ status }) => {
      if (!stale) setSnapshot({ key, status });
    }).catch(() => {
      if (!stale) console.warn("Could not verify background subagent status");
    });
    return () => { stale = true; };
  }, [owner, key, busy, count]);
  return useMemo(() => collectDelegationStatuses(items, {
    recorded, sessionId, status: snapshot?.key === key ? snapshot.status : undefined,
  }), [items, recorded, sessionId, snapshot, key]);
}
