import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamMemberTraceSelection } from "../stores/app-state";
import { useAppStore } from "../stores/app-store";
import { useTeamConversation } from "./use-team-conversation";
import { TeamCanvas } from "./TeamCanvas";
import { TeamConversationSession } from "./TeamConversationSession";
import { TeamMemberTracePanel } from "./workpanel/TeamMemberTracePanel";
import "./team-progress.css";

/** Both surfaces stay mounted so updates never steal selection or scroll. */
export function TeamWorkspace({ sessionId, selection }: { sessionId: string; selection?: TeamMemberTraceSelection | null }) {
  const { t } = useTranslation();
  const { team } = useTeamConversation(sessionId);
  const open = useAppStore(state => state.openTeamMemberTrace);
  const close = useAppStore(state => state.closeTeamMemberTrace);
  const [visited, setVisited] = useState<TeamMemberTraceSelection[]>([]);
  const [last, setLast] = useState<TeamMemberTraceSelection | null>(null);
  if (selection && last !== selection) {
    setLast(selection);
    setVisited(previous => previous.some(item=>item.memberSessionId===selection.memberSessionId)
      ? previous.map(item=>item.memberSessionId===selection.memberSessionId?selection:item) : [...previous,selection]);
  }
  return <section className="team-workspace" data-testid="team-workspace">
    <nav className="team-workspace-tabs" aria-label={t("teamConversation.views")}>
      <button type="button" aria-pressed={!selection} onClick={close}>{t("teamConversation.overview")} <span>{team?.members.length ?? 0}</span></button>
      <button type="button" aria-pressed={Boolean(selection)} disabled={!last} onClick={() => last && open(last)}>{t("teamConversation.fullConversation")}</button>
    </nav>
    <div className="team-workspace-surface" hidden={Boolean(selection)}>
      <TeamCanvas team={team} />
      <details className="team-workspace-settings"><summary>{t("teamConversation.memberSettings")}</summary><TeamConversationSession sessionId={sessionId} /></details>
    </div>
    {visited.map(member => <div key={member.memberSessionId} className="team-workspace-surface" hidden={selection?.memberSessionId !== member.memberSessionId}>
      <TeamMemberTracePanel selection={member} visible={selection?.memberSessionId === member.memberSessionId} />
    </div>)}
  </section>;
}
