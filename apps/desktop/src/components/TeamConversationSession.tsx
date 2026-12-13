import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamConversation } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { TeamConversationPanel, type TeamConversationEntry, type TeamConversationSpeaker } from "./TeamConversationPanel";
import { createLatestRequestGate, dispatchTeamMessage, loadLatestTeam, type PendingTeamMessage } from "./team-conversation-actions";

export function TeamConversationSession({ sessionId, active }: { sessionId: string; active: boolean }) {
  const { t } = useTranslation();
  const sendPrompt = useAppStore(state => state.sendPrompt);
  const openTeamMemberTrace = useAppStore(state => state.openTeamMemberTrace);
  const [team, setTeam] = useState<TeamConversation | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const loadGateRef = useRef(createLatestRequestGate());
  const teamRef = useRef<TeamConversation | null>(team);
  const pendingSend = useRef<PendingTeamMessage | null>(null);
  teamRef.current = team;

  const load = useCallback(async () => {
    return loadLatestTeam(
      loadGateRef.current,
      () => api.getTeamConversation(sessionId),
      result => {
        if (!mountedRef.current) return;
        setTeam(result.team);
        setLoading(false);
      },
      () => {
        if (!mountedRef.current) return;
        setTeam(null);
        setLoading(false);
      },
    ).then(result => result.team);
  }, [sessionId]);

  useEffect(() => {
    if (!active) return;
    let effectActive = true;
    mountedRef.current = true;
    loadGateRef.current.invalidate();
    setLoading(true);
    void load().catch(() => undefined);
    const offAgent = api.onAgentEvent(event => {
      if (event.event.type !== "agent_end") return;
      const current = teamRef.current;
      if (event.sessionId === sessionId || current?.members.some(member => member.sessionId === event.sessionId)) {
        void load().catch(() => undefined);
      }
    });
    const offSessions = api.onSessionsChanged(() => {
      void load().catch(() => undefined);
    });
    return () => {
      effectActive = false;
      mountedRef.current = false;
      loadGateRef.current.invalidate();
      offAgent();
      offSessions();
    };
  }, [sessionId, load, active]);

  const members = useMemo(() => (team?.members ?? []).map(member => ({
    id: member.id,
    kind: member.sessionId === team?.id ? "leader" as const : "member" as const,
    name: member.name,
    instructions: member.instructions,
    ...(member.role ? { role: member.role } : {}),
    ...(member.parentId ? { parentId: member.parentId } : {}),
  })), [team]);
  const entries = useMemo<TeamConversationEntry[]>(() => {
    const mapped: TeamConversationEntry[] = [];
    for (const entry of team?.entries ?? []) {
      const common = { id: entry.id, text: entry.text, createdAt: entry.createdAt };
      if (entry.kind === "summary") {
        const leaderId = team?.members.find(member => member.sessionId === team.id)?.id ?? entry.speakerMemberId ?? "";
        mapped.push({ ...common, kind: "summary", speaker: { kind: "leader", memberId: leaderId } });
        continue;
      }
      let speaker: TeamConversationSpeaker;
      if (entry.speakerKind === "user") {
        speaker = { kind: "user" };
      } else if (entry.speakerKind === "leader") {
        speaker = { kind: "leader", memberId: entry.speakerMemberId ?? "" };
      } else {
        speaker = { kind: "member", memberId: entry.speakerMemberId ?? "" };
      }
      mapped.push({ ...common, kind: "message", speaker });
    }
    return mapped;
  }, [team]);
  const submit = async (text: string) => {
    setSending(true);
    setSendFailed(false);
    try {
      let pending = pendingSend.current;
      if (!pending || pending.text !== text) {
        pending = { text, idempotencyKey: crypto.randomUUID(), accepted: false };
        pendingSend.current = pending;
      }
      await dispatchTeamMessage(
        sessionId,
        pending,
        api.appendTeamConversationMessage,
        load,
        (prompt, teamSessionId) => sendPrompt(prompt, undefined, teamSessionId),
      );
      pendingSend.current = null;
    } catch (error) {
      setSendFailed(true);
      throw error;
    } finally {
      setSending(false);
    }
  };

  const updateMember = async (memberId: string, update: { name: string; role: string; instructions: string }) => {
    await api.updateTeamConversationMember({ teamId: sessionId, memberId, ...update });
    await load();
  };

  return (
    <div className="team-conversation-session" data-testid="team-conversation-session">
      <TeamConversationPanel
        title={team?.title ?? t("nav.newTeamConversation")}
        entries={entries}
        members={members}
        selectedMemberId={selectedMemberId}
        loading={loading}
        sending={sending}
        sendFailed={sendFailed}
        status={team?.status}
        onSendMessage={submit}
        onUpdateMember={updateMember}
        onSelectMemberForTrace={memberId => {
          const member = team?.members.find(candidate => candidate.id === memberId);
          if (!member?.sessionId) return;
          setSelectedMemberId(memberId);
          openTeamMemberTrace({
            teamSessionId: sessionId,
            memberId,
            memberSessionId: member.sessionId,
            memberName: member.name,
          });
        }}
      />
    </div>
  );
}
