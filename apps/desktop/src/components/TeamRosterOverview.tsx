import type { TeamConversation } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import { teamIdentities } from "./team-conversation-actions";
import { TeamAvatar } from "./TeamAvatar";
import { TeamRunStatus } from "./TeamRunStatus";

export function TeamRosterOverview({team}: {team:TeamConversation}) {
  const {t}=useTranslation();
  const open=useAppStore(state=>state.openTeamMemberTrace);
  const statuses=useAppStore(state=>state.agentStatuses);
  const identities=teamIdentities(team);
  return <div className="team-roster-overview" data-testid="team-roster-overview">
    <div className="team-overview-empty"><strong>{t(team.members.length<2?"teamConversation.waitingForMembers":"teamConversation.discussionMode")}</strong>
      <p>{t(team.members.length<2?"teamConversation.discussionDefaultHint":"teamConversation.discussionCanvasHint")}</p></div>
    <div className="team-roster-list">{team.members.map(member=>{
      const identity=identities.get(member.id),status=member.sessionId?statuses[member.sessionId]:undefined;
      return <button type="button" key={member.id} disabled={!identity?.trace} onClick={()=>identity?.trace&&open(identity.trace)}>
        <TeamAvatar name={member.name} tone={identity?.tone}/><span className="team-roster-copy"><strong>{member.name}</strong><small>{member.role||t("teamConversation.memberReady")}</small></span>
        {status?.isRunning?<TeamRunStatus activity={status.activity}/>:<small>{t("teamConversation.memberReady")}</small>}
      </button>;
    })}</div>
  </div>;
}
