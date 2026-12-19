import type { AgentActivity } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";

export function teamRunStatusKey(activity?: AgentActivity, typing = false) {
  if (activity?.phase === "retrying" || (activity?.phase === "waiting-model" && activity.retryAttempt !== undefined)) return "reconnecting";
  if (typing) return "typing";
  if (activity?.phase === "waiting-subagents") return "waitingMembers";
  if (activity?.phase === "compacting" || activity?.phase === "preparing" || activity?.phase === "recovering") return "preparingResponse";
  return "waitingModel";
}

export function TeamRunStatus({activity, typing=false}: {activity?: AgentActivity; typing?: boolean}) {
  const {t}=useTranslation();
  const phase=teamRunStatusKey(activity,typing);
  return <span className="team-live-status" role="status" aria-live="polite" data-testid="team-live-status" data-phase={phase}>
    <span className="team-live-dots" aria-hidden="true"><i/><i/><i/></span>
    <span>{t(`teamConversation.${phase}`)}</span>
  </span>;
}
