import type { UiMessage } from "@asterdesk/shared";
import { useContextUsageSnapshot } from "../hooks/useContextUsageSnapshot";
import { resolveContextWindow } from "../lib/context-usage";
import { latestTurnContextInspector } from "../lib/latest-turn-context";
import { useAppStore } from "../stores/app-store";
import { SessionContextUsageInspector } from "./ContextUsageInspector";

const EMPTY: UiMessage[] = [];

/** No active-session selectors: all accounting belongs to this child. */
export function SideAskContextUsage({ sessionId }: { sessionId: string }) {
  const session = useAppStore(s => s.sessions.find(row => row.id === sessionId));
  const messages = useAppStore(s => s.retainedTranscripts[sessionId] ?? EMPTY);
  const compactions = useAppStore(s => s.sessionCompactions[sessionId]);
  const providers = useAppStore(s => s.providers);
  const models = useAppStore(s => s.providerModels);
  const status = useAppStore(s => s.agentStatuses[sessionId]);
  const running = useAppStore(s => !!s.runningSessions[sessionId]);
  const history = useAppStore(s => s.sessionHistory[sessionId]);
  const snapshot = useContextUsageSnapshot(
    session, messages, compactions?.findLast(mark => !mark.phase),
    resolveContextWindow(session?.providerId, session?.modelId, models, providers),
    status, !!session && (messages.length > 0 || history !== undefined), running, history?.messageStart,
  );
  const inspector = latestTurnContextInspector(messages, models, providers, compactions, snapshot);
  return inspector ? <SessionContextUsageInspector sessionId={sessionId} {...inspector} /> : null;
}
