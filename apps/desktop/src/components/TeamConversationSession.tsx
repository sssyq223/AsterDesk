import { teamIdentities } from "./team-conversation-actions";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { teamToolsAvailable } from "../lib/team-tools";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { TeamConversationPanel } from "./TeamConversationPanel";
import { useTeamConversation } from "./use-team-conversation";

export function TeamConversationSession({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const openTeamMemberTrace = useAppStore(state => state.openTeamMemberTrace);
  const { team, reload } = useTeamConversation(sessionId);
  const toolsAvailable = useAppStore(state => teamToolsAvailable(
    state.plugins, state.sessions.find(session => session.id === sessionId)?.projectPath,
  ));
  const identities = useMemo(() => team && teamIdentities(team), [team]);
  const members = (team?.members ?? []).map(member => ({
    tone: identities?.get(member.id)?.tone,
    id: member.id,
    kind: member.sessionId === team?.id ? "leader" as const : "member" as const,
    name: member.name,
    instructions: member.instructions,
    ...(member.role ? { role: member.role } : {}),
    ...(member.parentId ? { parentId: member.parentId } : {}),
  }));
  const updateMember = async (memberId: string, update: { name: string; role: string; instructions: string }) => {
    await api.updateTeamConversationMember({ teamId: sessionId, memberId, ...update });
    await reload();
  };

  return (
    <TeamConversationPanel
      title={team?.title ?? t("nav.newTeamConversation")}
      members={members}
      toolsAvailable={toolsAvailable}
      loading={!team}
      onUpdateMember={updateMember}
      onSelectMemberForTrace={memberId => {
        const trace = identities?.get(memberId)?.trace;
        if (trace) openTeamMemberTrace(trace);
      }}
    />
  );
}
