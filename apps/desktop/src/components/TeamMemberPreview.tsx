import { useMemberTranscript } from "./use-member-transcript";
import { useAppStore } from "../stores/app-store";
import { TeamRunStatus } from "./TeamRunStatus";

/** Actual streamed text; never reconstruct tokens or show an earlier task. */
export function TeamMemberPreview({sessionId,since}: {sessionId:string; since?:string|null}) {
  const {messages}=useMemberTranscript(sessionId);
  const activity=useAppStore(state=>state.agentStatuses[sessionId]?.activity);
  const latest=messages.findLast(row=>row.role==="assistant" && Boolean(row.content.trim()) &&
    (since ? Date.parse(row.createdAt)>=Date.parse(since) : row.status==="streaming"));
  return <span className="team-member-preview" data-testid="team-member-preview">
    <TeamRunStatus activity={activity} typing={latest?.status==="streaming"}/>
    {latest && <span className="team-member-preview-text">{Array.from(latest.content).slice(-240).join("")}</span>}
  </span>;
}
