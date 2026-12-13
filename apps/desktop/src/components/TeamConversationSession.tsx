import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TeamConversation } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { TeamConversationPanel, type TeamConversationEntry, type TeamConversationSpeaker } from "./TeamConversationPanel";

export function TeamConversationSession({ sessionId, active }: { sessionId: string; active: boolean }) {
  const { t } = useTranslation();
  const sessions = useAppStore(state => state.sessions);
  const sendPrompt = useAppStore(state => state.sendPrompt);
  const openTeamMemberTrace = useAppStore(state => state.openTeamMemberTrace);
  const [team, setTeam] = useState<TeamConversation | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteSessionId, setInviteSessionId] = useState("");
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const teamRef = useRef<TeamConversation | null>(team);
  const pendingSend = useRef<{ text: string; idempotencyKey: string; accepted: boolean } | null>(null);
  teamRef.current = team;

  const load = useCallback(async () => {
    const result = await api.getTeamConversation(sessionId);
    if (mountedRef.current) {
      setTeam(result.team);
      setLoading(false);
    }
    return result.team;
  }, [sessionId]);

  useEffect(() => {
    if (!active) return;
    let effectActive = true;
    mountedRef.current = true;
    setLoading(true);
    void api.getTeamConversation(sessionId).then(result => {
      if (effectActive) setTeam(result.team);
    }).catch(() => {
      if (effectActive) setTeam(null);
    }).finally(() => {
      if (effectActive) setLoading(false);
    });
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
      offAgent();
      offSessions();
    };
  }, [sessionId, load, active]);

  const members = useMemo(() => (team?.members ?? []).map(member => ({
    id: member.id,
    kind: member.sessionId === team?.id ? "leader" as const : "member" as const,
    name: member.name,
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
  const existingMemberSessions = new Set((team?.members ?? []).flatMap(member => member.sessionId ? [member.sessionId] : []));
  const inviteCandidates = sessions.filter(session =>
    session.id !== sessionId && session.kind !== "team" && !existingMemberSessions.has(session.id),
  );

  const submit = async (text: string) => {
    setSending(true);
    setSendFailed(false);
    try {
      let pending = pendingSend.current;
      if (!pending || pending.text !== text) {
        pending = { text, idempotencyKey: crypto.randomUUID(), accepted: false };
        pendingSend.current = pending;
      }
      if (!pending.accepted) {
        const accepted = await sendPrompt(text, undefined, sessionId);
        if (!accepted) throw new Error("team prompt was not accepted");
        pending.accepted = true;
      }
      await api.appendTeamConversationMessage({ teamId: sessionId, text, idempotencyKey: pending.idempotencyKey });
      pendingSend.current = null;
      await load();
    } catch (error) {
      setSendFailed(true);
      throw error;
    } finally {
      setSending(false);
    }
  };

  const inviteSelected = async () => {
    const session = inviteCandidates.find(candidate => candidate.id === inviteSessionId);
    const leader = team?.members.find(member => member.sessionId === team.id);
    if (!session || !leader) return;
    await api.addTeamConversationMember({
      teamId: sessionId,
      sessionId: session.id,
      name: session.title || t("teamConversation.unknownMember"),
      parentId: leader.id,
    });
    setInviteSessionId("");
    setInviteOpen(false);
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
        onSendMessage={submit}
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
        onInviteMember={() => setInviteOpen(open => !open)}
      />
      {inviteOpen ? (
        <div className="team-conversation-invite" data-testid="team-conversation-invite">
          <select
            aria-label={t("teamConversation.inviteMember")}
            value={inviteSessionId}
            onChange={event => setInviteSessionId(event.currentTarget.value)}
          >
            <option value="">{t("teamConversation.inviteMember")}</option>
            {inviteCandidates.map(session => <option key={session.id} value={session.id}>{session.title || session.id}</option>)}
          </select>
          <button type="button" disabled={!inviteSessionId} onClick={() => void inviteSelected()}>{t("teamConversation.inviteMember")}</button>
        </div>
      ) : null}
    </div>
  );
}
