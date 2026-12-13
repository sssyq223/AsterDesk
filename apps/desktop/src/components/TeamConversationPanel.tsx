import { useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { IconSend, IconSubagents } from "./icons";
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
  instructions?: string;
  /** Parent in the actual task tree. Missing parents are rendered at the root. */
  parentId?: string | null;
};

export type TeamConversationMemberUpdate = {
  name: string;
  role: string;
  instructions: string;
};

export type TeamConversationPanelProps = {
  title: string;
  entries: readonly TeamConversationEntry[];
  members: readonly TeamConversationMember[];
  selectedMemberId?: string | null;
  loading?: boolean;
  sending?: boolean;
  sendFailed?: boolean;
  status?: "discussion" | "summary_complete";
  onSendMessage(text: string): void | Promise<void>;
  onSelectMemberForTrace(memberId: string): void;
  onUpdateMember(memberId: string, update: TeamConversationMemberUpdate): void | Promise<void>;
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
  status = "discussion",
  onSendMessage,
  onSelectMemberForTrace,
  onUpdateMember,
}: TeamConversationPanelProps) {
  const { t, i18n } = useTranslation();
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [localSendFailed, setLocalSendFailed] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [memberEdit, setMemberEdit] = useState<TeamConversationMemberUpdate>({ name: "", role: "", instructions: "" });
  const [savingMember, setSavingMember] = useState(false);
  const [memberSaveFailed, setMemberSaveFailed] = useState(false);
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
      <div className="team-conversation-member-row" data-depth={depth}>
        <button
          type="button"
          className={`team-conversation-member${selectedMemberId === member.id ? " is-selected" : ""}`}
          data-testid={`team-conversation-member-${member.id}`}
          data-member-id={member.id}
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
            {member.kind === "member" && member.instructions ? <span className="team-conversation-member-instructions">{member.instructions}</span> : null}
          </span>
          {member.kind === "leader" ? <span className="team-conversation-leader-mark">{t("teamConversation.leader")}</span> : null}
        </button>
        {member.kind === "member" ? (
          <button
            type="button"
            className="team-conversation-member-edit"
            data-testid={`team-conversation-edit-member-${member.id}`}
            aria-label={t("teamConversation.editMember", { name: member.name })}
            onClick={() => {
              setEditingMemberId(member.id);
              setMemberEdit({ name: member.name, role: member.role ?? "", instructions: member.instructions ?? "" });
              setMemberSaveFailed(false);
            }}
          >{t("teamConversation.edit")}</button>
        ) : null}
      </div>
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
          <div className="team-conversation-phase">{t(status === "summary_complete" ? "teamConversation.summaryComplete" : "teamConversation.discussion")}</div>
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
      {editingMemberId ? (
        <div className="team-conversation-editor-backdrop" data-testid="team-conversation-member-editor-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !savingMember) setEditingMemberId(null); }}>
          <form className="team-conversation-editor" data-testid="team-conversation-member-editor" role="dialog" aria-modal="true" aria-label={t("teamConversation.memberSettings")} onKeyDown={event => { if (event.key === "Escape" && !savingMember) setEditingMemberId(null); }} onSubmit={event => {
            event.preventDefault();
            if (savingMember || !memberEdit.name.trim() || !memberEdit.role.trim()) return;
            setSavingMember(true);
            setMemberSaveFailed(false);
            void Promise.resolve(onUpdateMember(editingMemberId, { ...memberEdit, name: memberEdit.name.trim(), role: memberEdit.role.trim() }))
              .then(() => setEditingMemberId(null))
              .catch(() => setMemberSaveFailed(true))
              .finally(() => setSavingMember(false));
          }}>
            <h2>{t("teamConversation.memberSettings")}</h2>
            <label>{t("teamConversation.memberName")}<input data-testid="team-conversation-member-name-input" value={memberEdit.name} maxLength={80} onChange={event => setMemberEdit(value => ({ ...value, name: event.currentTarget.value }))} /></label>
            <label>{t("teamConversation.memberRole")}<input data-testid="team-conversation-member-role-input" required value={memberEdit.role} maxLength={120} onChange={event => setMemberEdit(value => ({ ...value, role: event.currentTarget.value }))} /></label>
            <label>{t("teamConversation.memberInstructions")}<textarea data-testid="team-conversation-member-instructions-input" rows={6} maxLength={12000} value={memberEdit.instructions} onChange={event => setMemberEdit(value => ({ ...value, instructions: event.currentTarget.value }))} /></label>
            <p className="team-conversation-editor-hint">{t("teamConversation.memberInstructionsHint")}</p>
            {memberSaveFailed ? <div data-testid="team-conversation-member-save-error" role="alert" className="team-conversation-send-error">{t("teamConversation.memberSaveFailed")}</div> : null}
            <div className="team-conversation-editor-actions">
              <button type="button" disabled={savingMember} onClick={() => setEditingMemberId(null)}>{t("teamConversation.cancel")}</button>
              <button data-testid="team-conversation-member-save" type="submit" disabled={savingMember || !memberEdit.name.trim() || !memberEdit.role.trim()}>{savingMember ? t("teamConversation.saving") : t("teamConversation.save")}</button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
