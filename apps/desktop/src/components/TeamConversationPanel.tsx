import { useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { IconPlus, IconSend, IconSubagents } from "./icons";
import "./team-conversation-panel.css";

export type TeamConversationSpeaker =
  | { kind: "user" }
  | { kind: "leader"; memberId: string }
  | { kind: "member"; memberId: string };

type TeamConversationMessage = {
  id: string;
  kind: "message";
  speaker: TeamConversationSpeaker;
  text: string;
  createdAt: string;
};

type TeamConversationSummary = {
  id: string;
  kind: "summary";
  speaker: Extract<TeamConversationSpeaker, { kind: "leader" }>;
  text: string;
  createdAt: string;
};

export type TeamConversationEntry =
  | TeamConversationMessage
  | TeamConversationSummary;

export type TeamConversationMember = {
  id: string;
  kind: "leader" | "member";
  name: string;
  role?: string;
  /** Parent in the actual task tree. Missing parents are rendered at the root. */
  parentId?: string | null;
};

export type TeamConversationPanelProps = {
  title: string;
  entries: readonly TeamConversationEntry[];
  members: readonly TeamConversationMember[];
  selectedMemberId?: string | null;
  loading?: boolean;
  sending?: boolean;
  sendFailed?: boolean;
  onSendMessage(text: string): void | Promise<void>;
  onSelectMemberForTrace(memberId: string): void;
  /** Opens the host member picker. The parent adds the selected Agent session. */
  onInviteMember(): void;
};

type MemberNode = TeamConversationMember & { children: MemberNode[] };

export function buildTeamMemberTree(
  members: readonly TeamConversationMember[],
): MemberNode[] {
  const nodes = new Map<string, MemberNode>();
  for (const member of members) {
    if (!nodes.has(member.id)) nodes.set(member.id, { ...member, children: [] });
  }

  const roots: MemberNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (!parent || parent === node) roots.push(node);
    else parent.children.push(node);
  }

  // Malformed cycles should remain visible without recursing forever.
  const visited = new Set<string>();
  const collect = (node: MemberNode): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    node.children = node.children.filter(child => {
      if (visited.has(child.id)) return false;
      collect(child);
      return true;
    });
  };
  roots.forEach(collect);
  for (const node of nodes.values()) {
    if (visited.has(node.id)) continue;
    roots.push(node);
    collect(node);
  }
  return roots;
}

function initials(name: string): string {
  return Array.from(name.trim()).slice(0, 2).join("") || "?";
}

export function TeamConversationPanel({
  title,
  entries,
  members,
  selectedMemberId,
  loading = false,
  sending = false,
  sendFailed = false,
  onSendMessage,
  onSelectMemberForTrace,
  onInviteMember,
}: TeamConversationPanelProps) {
  const { t, i18n } = useTranslation();
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [localSendFailed, setLocalSendFailed] = useState(false);
  const memberById = new Map(members.map(member => [member.id, member]));
  const memberTree = buildTeamMemberTree(members);
  const effectiveSending = sending || submitting;
  const showSendError = sendFailed || localSendFailed;

  const speakerName = (speaker: TeamConversationSpeaker): string => {
    if (speaker.kind === "user") return t("teamConversation.you");
    const member = memberById.get(speaker.memberId);
    if (member) return member.name;
    return speaker.kind === "leader"
      ? t("teamConversation.leader")
      : t("teamConversation.unknownMember");
  };

  const formatTime = (value: string): string => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  };

  const renderMember = (member: MemberNode, depth = 0): React.ReactNode => (
    <div className="team-conversation-member-group" key={member.id}>
      <button
        type="button"
        className={`team-conversation-member${selectedMemberId === member.id ? " is-selected" : ""}`}
        data-testid={`team-conversation-member-${member.id}`}
        data-member-id={member.id}
        data-depth={depth}
        aria-current={selectedMemberId === member.id ? "true" : undefined}
        aria-label={t("teamConversation.showMemberTrace", { name: member.name })}
        onClick={() => onSelectMemberForTrace(member.id)}
      >
        <span className={`team-conversation-avatar${member.kind === "leader" ? " is-leader" : ""}`} aria-hidden="true">
          {initials(member.name)}
        </span>
        <span className="team-conversation-member-copy">
          <span className="team-conversation-member-name">{member.name}</span>
          {member.role ? <span className="team-conversation-member-role">{member.role}</span> : null}
        </span>
        {member.kind === "leader" ? <span className="team-conversation-leader-mark">{t("teamConversation.leader")}</span> : null}
      </button>
      {member.children.length > 0 ? (
        <div className="team-conversation-member-children">
          {member.children.map(child => renderMember(child, depth + 1))}
        </div>
      ) : null}
    </div>
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || effectiveSending) return;
    setLocalSendFailed(false);
    try {
      const result = onSendMessage(text);
      if (result && typeof result.then === "function") {
        setSubmitting(true);
        void result.then(
          () => setDraft(current => current === text ? "" : current),
          () => setLocalSendFailed(true),
        ).finally(() => setSubmitting(false));
      } else {
        setDraft("");
      }
    } catch {
      setLocalSendFailed(true);
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  };

  return (
    <section className="team-conversation-panel" data-testid="team-conversation-panel" aria-label={title}>
      <aside className="team-conversation-roster" data-testid="team-conversation-roster" aria-label={t("teamConversation.members")}>
        <div className="team-conversation-roster-heading">
          <IconSubagents size={15} aria-hidden />
          <span>{t("teamConversation.members")}</span>
          <span className="team-conversation-member-count">{members.length}</span>
          <button
            type="button"
            className="team-conversation-invite"
            data-testid="team-conversation-invite-member"
            aria-label={t("teamConversation.inviteMember")}
            onClick={onInviteMember}
          >
            <IconPlus size={14} aria-hidden />
            <span>{t("teamConversation.inviteMember")}</span>
          </button>
        </div>
        {loading && members.length === 0 ? (
        <p className="team-conversation-roster-state" data-testid="team-conversation-roster-loading" role="status">
            {t("teamConversation.loading")}
          </p>
        ) : members.length === 0 ? (
          <p className="team-conversation-roster-state" data-testid="team-conversation-no-members">
            {t("teamConversation.noMembers")}
          </p>
        ) : (
          <div className="team-conversation-member-list">{memberTree.map(member => renderMember(member))}</div>
        )}
      </aside>

      <div className="team-conversation-thread">
        <header className="team-conversation-header">
          <div className="team-conversation-title">{title}</div>
          <div className="team-conversation-phase">{t("teamConversation.discussion")}</div>
        </header>

        <div className="team-conversation-timeline" data-testid="team-conversation-timeline" role="log" aria-live="polite" aria-label={t("teamConversation.discussion")} aria-busy={loading}>
          {loading && entries.length === 0 ? (
            <div className="team-conversation-state" data-testid="team-conversation-loading" role="status">{t("teamConversation.loading")}</div>
          ) : entries.length === 0 ? (
            <div className="team-conversation-state" data-testid="team-conversation-empty">
              <span className="team-conversation-empty-title">{t("teamConversation.emptyTitle")}</span>
              <span>{t("teamConversation.emptyDescription")}</span>
            </div>
          ) : entries.map(entry => {
            const name = speakerName(entry.speaker);
            const isUser = entry.speaker.kind === "user";
            const isSummary = entry.kind === "summary";
            return (
              <article
                key={entry.id}
                className={`team-conversation-entry${isSummary ? " is-summary" : ""}${isUser ? " is-user" : ""}`}
                data-testid={isSummary ? `team-conversation-summary-${entry.id}` : `team-conversation-entry-${entry.id}`}
                data-entry-kind={entry.kind}
              >
                <div className="team-conversation-entry-heading">
                  <span className="team-conversation-entry-speaker">{name}</span>
                  {isSummary ? <span className="team-conversation-summary-label">{t("teamConversation.summary")}</span> : null}
                  <time className="team-conversation-entry-time" dateTime={entry.createdAt}>{formatTime(entry.createdAt)}</time>
                </div>
                {isSummary ? <div className="team-conversation-summary-source">{t("teamConversation.summarySource", { name })}</div> : null}
                <p className="team-conversation-entry-text">{entry.text}</p>
              </article>
            );
          })}
        </div>

        {showSendError ? <div className="team-conversation-send-error" data-testid="team-conversation-send-error" role="alert">{t("teamConversation.sendFailed")}</div> : null}
        <form className="team-conversation-composer" data-testid="team-conversation-composer" onSubmit={handleSubmit}>
          <textarea
            data-testid="team-conversation-input"
            aria-label={t("teamConversation.inputLabel")}
            placeholder={t("teamConversation.inputPlaceholder")}
            value={draft}
            rows={2}
            disabled={effectiveSending}
            onChange={event => { setDraft(event.currentTarget.value); setLocalSendFailed(false); }}
            onKeyDown={handleInputKeyDown}
          />
          <div className="team-conversation-composer-footer">
            <span className="team-conversation-input-hint">{t("teamConversation.discussionHint")}</span>
            <button
              type="submit"
              className="team-conversation-send"
              data-testid="team-conversation-send"
              aria-label={t("teamConversation.send")}
              disabled={!draft.trim() || effectiveSending}
            >
              <IconSend size={15} aria-hidden />
              <span>{effectiveSending ? t("teamConversation.sending") : t("teamConversation.send")}</span>
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
