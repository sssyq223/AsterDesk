import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconSubagents } from "./icons";
import { TeamAvatar } from "./TeamAvatar";

export type TeamConversationMember = {
  id: string;
  kind: "leader" | "member";
  name: string;
  tone?: string;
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
  members: readonly TeamConversationMember[];
  selectedMemberId?: string | null;
  loading?: boolean;
  toolsAvailable?: boolean;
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

export function TeamConversationPanel({
  title,
  members,
  selectedMemberId,
  loading = false,
  toolsAvailable = true,
  onSelectMemberForTrace,
  onUpdateMember,
}: TeamConversationPanelProps) {
  const { t } = useTranslation();
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [memberEdit, setMemberEdit] = useState<TeamConversationMemberUpdate>({ name: "", role: "", instructions: "" });
  const [savingMember, setSavingMember] = useState(false);
  const [memberSaveFailed, setMemberSaveFailed] = useState(false);
  const memberTree = buildTeamMemberTree(members);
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
          <TeamAvatar name={member.name} tone={member.tone} />
          <span className="team-conversation-member-copy">
            <span className="team-conversation-member-name">{member.name}</span>
            {member.kind !== "leader" && member.role && member.role !== member.name ? <span className="team-conversation-member-role">{member.role}</span> : null}
          </span>
          {member.kind === "leader" && member.name !== t("teamConversation.leader") ? <span className="team-conversation-leader-mark">{t("teamConversation.leader")}</span> : null}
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

  return (
    <section className="team-conversation-panel" data-testid="team-conversation-panel" aria-label={title}>
      <aside className="team-conversation-roster" data-testid="team-conversation-roster" aria-label={t("teamConversation.members")}>
        <div className="team-conversation-roster-heading">
          <IconSubagents size={15} aria-hidden />
          <span>{t("teamConversation.members")}</span>
          <span className="team-conversation-member-count">{members.length}</span>
        </div>
        {!toolsAvailable && <p role="status" className="team-conversation-roster-state">{t("teamConversation.toolsRequired")}</p>}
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
            <label>{t("teamConversation.memberName")}<input data-testid="team-conversation-member-name-input" value={memberEdit.name} maxLength={80} onChange={({ currentTarget: { value } }) => setMemberEdit(previous => ({ ...previous, name: value }))} /></label>
            <label>{t("teamConversation.memberRole")}<input data-testid="team-conversation-member-role-input" required value={memberEdit.role} maxLength={120} onChange={({ currentTarget: { value } }) => setMemberEdit(previous => ({ ...previous, role: value }))} /></label>
            <label>{t("teamConversation.memberInstructions")}<textarea data-testid="team-conversation-member-instructions-input" rows={6} maxLength={12000} value={memberEdit.instructions} onChange={({ currentTarget: { value } }) => setMemberEdit(previous => ({ ...previous, instructions: value }))} /></label>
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
