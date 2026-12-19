import type { TeamConversation, UiMessage } from "@asterdesk/shared";

export type LatestRequestGate = ReturnType<typeof createLatestRequestGate>;

export function createLatestRequestGate() {
  let current = 0;
  return {
    begin: () => ++current,
    invalidate: () => { current += 1; },
    isCurrent: (requestId: number) => current === requestId,
  };
}

export async function loadLatestTeam<T>(
  gate: LatestRequestGate,
  load: () => Promise<T>,
  onSuccess: (result: T) => void,
  onFailure: () => void,
): Promise<T> {
  const requestId = gate.begin();
  try {
    const result = await load();
    if (gate.isCurrent(requestId)) onSuccess(result);
    return result;
  } catch (error) {
    if (gate.isCurrent(requestId)) onFailure();
    throw error;
  }
}

export function teamInitials(name: string): string {
  const parts = name.trim().split(/\s+/u);
  const initials = parts.length > 1 && parts.every(part => /^[a-z]/i.test(part))
    ? parts[0][0] + parts[1][0]
    : Array.from(parts[0]).slice(0, 2).join("");
  return initials.toUpperCase() || "?";
}

export function teamIdentities(team: TeamConversation) {
  const members = [...team.members].sort((a, b) =>
    (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
  let index = 0;
  return new Map(members.map(member => {
    const leader = member.sessionId === team.id && Boolean(team.id);
    const tone = leader ? "leader" : String(index++ % 8);
    const trace = member.sessionId ? {
      teamSessionId: team.id, memberSessionId: member.sessionId,
      memberName: member.name, memberId: member.id, tone,
    } : undefined;
    return [member.id, { name: member.name, leader, tone, trace }] as const;
  }));
}

export type DiscussionRow = UiMessage & {
  teamProgress?: { team: TeamConversation; roundId: string };
  discussion?: {
    name?: string;
    leader: boolean;
    summary: boolean;
    recipients?: Array<{
      name: string;
      tone: string;
      trace?: import("../stores/app-state").TeamMemberTraceSelection;
      status: import("@asterdesk/shared").SessionMessageStatus;
    }>;
    replyTo?: { user: boolean; name?: string; text: string };
    tone?: string;
    trace?: import("../stores/app-state").TeamMemberTraceSelection;
  };
};

/** The leader transcript supplies immediate human input, files and failures.
 * Shared replies are standalone display rows, never editable agent turns. */
export function projectTeamDiscussion(messages: UiMessage[], team: TeamConversation | null): DiscussionRow[] {
  const visible = messages.filter(m => !m.parentToolCallId && !m.sessionMessage &&
    (m.role === "user" || m.status === "error" || m.status === "aborted" || m.status === "streaming"));
  if (!team) return visible;
  const identities = teamIdentities(team);
  const leader = [...identities.values()].find(identity => identity.leader);
  const inputs = new Map<string, UiMessage[]>();
  for (const message of visible) {
    if (message.role !== "user") continue;
    const key = message.content.trim();
    const matches = inputs.get(key) ?? [];
    matches.push(message);
    inputs.set(key, matches);
  }
  const rows: DiscussionRow[] = [...visible];
  const entries = new Map(team.entries.map(e => [e.id, e]));
  let question: DiscussionRow | undefined;
  for (const entry of team.entries) {
    const user = entry.speakerKind === "user";
    const recipients = entry.deliveries?.flatMap(d => {
      const identity = identities.get(d.memberId);
      return identity ? [{ ...identity, status: d.status }] : [];
    });
    if (entry.invitation) {
      if (entry.speakerKind === "leader" && question && recipients?.length) {
        question.discussion ??= { leader: false, summary: false };
        (question.discussion.recipients ??= []).push(...recipients);
      }
      continue;
    }
    const request = entry.replyToEntryId ? entries.get(entry.replyToEntryId) : undefined;
    const matched = user && !recipients?.length && inputs.get(entry.text.trim())?.shift();
    if (matched) {
      question = { ...matched };
      rows[rows.indexOf(matched)] = question;
      continue;
    }
    rows.push({
      id: "team:" + entry.id,
      role: user ? "user" : "system",
      content: entry.text,
      createdAt: entry.createdAt,
      discussion: {
        ...(entry.speakerMemberId ? identities.get(entry.speakerMemberId) : entry.speakerKind === "leader" ? leader : undefined),
        leader: entry.speakerKind === "leader",
        summary: entry.kind === "summary",
        recipients,
        replyTo: request && !request.invitation ? {
          user: request.speakerKind === "user",
          name: request.speakerMemberId ? identities.get(request.speakerMemberId)?.name : undefined,
          text: request.text,
        } : undefined,
      },
    });
    if (user) question = rows.at(-1);
  }
  return rows.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}


/** One display row per Host-owned dispatch root. Raw entries remain durable. */
export function projectTeamProgress(messages: UiMessage[], team: TeamConversation | null): DiscussionRow[] {
  const publicMessages = messages.filter(message => message.role !== "tool" &&
    (message.role !== "assistant" || Boolean(message.content.trim()) || Boolean(message.error)));
  const leader = team ? [...teamIdentities(team).values()].find(identity => identity.leader) : undefined;
  const rows = projectTeamDiscussion(publicMessages, team).filter(row =>
    (!row.discussion || row.role === "user" || row.discussion.leader) &&
    !(row.discussion?.leader && row.discussion.recipients?.length))
    .map(row => row.role === "assistant" && leader
      ? { ...row, role: "system" as const, discussion: { ...leader, summary: false } }
      : row.discussion ? { ...row, discussion: { ...row.discussion, recipients: undefined } } : row);
  if (!team) return rows;
  const rounds = new Map<string, string>();
  for (const delivery of team.activity ?? []) {
    if (!rounds.has(delivery.roundId)) rounds.set(delivery.roundId, delivery.createdAt);
  }
  for (const [roundId, createdAt] of rounds) rows.push({
    id: `team-progress:${roundId}`, role: "system", content: "", createdAt,
    teamProgress: { team, roundId },
  });
  return rows.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}


/** Prefer actual claimed execution over cancelled, unclaimed duplicate reports. */
export function teamMemberExecution(deliveries: NonNullable<TeamConversation["activity"]>) {
  return deliveries.findLast(item => item.status === "running")
    ?? deliveries.findLast(item => item.status === "queued")
    ?? deliveries.findLast(item => Boolean(item.startedAt))
    ?? deliveries.at(-1);
}


/** Associate a tracked run through durable dispatch IDs, never member names. */
export function teamRunsForRound(team: TeamConversation, roundId: string) {
  const ids=new Set((team.activity ?? []).filter(item=>item.roundId===roundId).map(item=>item.id));
  return (team.executionRuns ?? []).filter(run=>run.handoffs.some(h=>h.messageId&&ids.has(h.messageId)) ||
    team.planHistory?.some(plan=>plan.executionRunId===run.id&&plan.dispatchIds.some(id=>ids.has(id))));
}
