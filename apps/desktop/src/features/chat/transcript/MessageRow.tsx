import { TeamProgressCard } from "../../../components/TeamProgressCard";
import { TeamAvatar } from "../../../components/TeamAvatar";
import { MemberTraceContext } from "../../../lib/tool-detail-session-context";
import type { DiscussionRow } from "../../../components/team-conversation-actions";
import { AssistantTimeMarker, useConversationMessageSpacing } from "./AssistantTimeMarker";
import { CollapsibleMessageText } from "./CollapsibleMessageText";
import { AssistantPresentationContext } from "../../../lib/assistant-presentation";
import { MessageFrame, MessageImageRow } from "@asterdesk/chat-ui/transcript";
import {
  memo,
  useRef,
  useContext,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { splitChatText } from "../../../lib/chat-links";
import { useAppStore } from "../../../stores/app-store";
import { Markdown } from "../../../components/Markdown";
import { SessionReferenceText } from "../../sessions/SessionReferenceText";
import { ChatTimestamp } from "../../../components/ChatTimestamp";
import {
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconPencil,
  IconTrash,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { userMessageMenuItems } from "./menu-items";
import { SessionMessageOrigin } from "./SessionMessageOrigin";
import { useMessageDeleteConfirmation } from "./MessageDeleteDialog";
import { sessionMessageDisplayText } from "../../../lib/session-message-display";
import {
  CopyButton,
  FileRefChip,
  LinkifiedText,
  MessageAttachmentImage,
} from "./shared";
import {
  useChatTextActions,
  useTranscriptMenu,
} from "./TranscriptMenu";

function DiscussionSpeaker({ speaker }: { speaker: NonNullable<DiscussionRow["discussion"]> }) {
  const { t } = useTranslation();
  const openTrace = useAppStore(state => state.openTeamMemberTrace);
  const name = speaker.name || t(speaker.leader ? "teamConversation.leader" : "teamConversation.unknownMember");
  const trace = speaker.trace;
  const label = <>
    <TeamAvatar name={name} tone={speaker.tone ?? (speaker.leader ? "leader" : undefined)} />
    <span>{name}</span>
    {speaker.summary && <span className="team-summary-mark">{t("teamConversation.summary")}</span>}
  </>;
  return trace ? (
    <button type="button" className="team-discussion-speaker" data-testid="team-discussion-speaker"
      title={t("teamConversation.showMemberTrace", { name })} onClick={() => openTrace(trace)}>
      {label}
    </button>
  ) : <div className="team-discussion-speaker">{label}</div>;
}

function DeliveryRecipients({ discussion }: { discussion?: DiscussionRow["discussion"] }) {
  const { t } = useTranslation();
  const openTrace = useAppStore(state => state.openTeamMemberTrace);
  if (!discussion?.recipients?.length) return null;
  return <div className="team-recipients" data-testid="team-recipients">
    {discussion.recipients.map(({ name, tone, trace, status }, index) => (
      <button key={trace?.memberId ?? index} type="button" disabled={!trace} data-status={status}
        title={trace ? t("teamConversation.showMemberTrace", { name }) : undefined}
        onClick={() => trace && openTrace(trace)}>
        <TeamAvatar name={name} tone={tone} />
        <span>{name}</span>
        <span>{t(`teamConversation.${status}`)}</span>
      </button>
    ))}
  </div>;
}

export const MessageRow = memo(function MessageRow({
  message,
  isRunning,
}: {
  message: DiscussionRow;
  isRunning: boolean;
}) {
  const { t } = useTranslation();
  const openTranscriptMenu = useTranscriptMenu();
  const { copyText, copyTextWithImages, selectText } = useChatTextActions();
  const editUserMessage = useAppStore((s) => s.editUserMessage);
  const activateMessageRevision = useAppStore((s) => s.activateMessageRevision);
  const assistant = useContext(AssistantPresentationContext);
  const isUser = message.role === "user";
  const conversationBreak = useConversationMessageSpacing(message.id);
  const isSessionMessage = Boolean(message.sessionMessage);
  const displayContent = sessionMessageDisplayText(message.content || "", message.sessionMessage, (key) => t(key));
  const speaker = message.discussion;
  const inMemberTrace = useContext(MemberTraceContext);
  const editableUserMessage = isUser && !speaker && !inMemberTrace;
  const deletion = useMessageDeleteConfirmation(message, isRunning || Boolean(assistant) || !editableUserMessage);
  const workspaceRoot = useAppStore((s) => s.workspace?.path);
  const openFileRef = useOpenChatFileRef();
  // Human edits resend as a fresh human turn. Keep the original collaboration
  // receipt in its archived revision, and edit readable completion reports.
  // Slash prompts still edit their typed form for template re-expansion (D123).
  const editSeed =
    isSessionMessage ? displayContent : (editableUserMessage && message.command) || (message.content || "");
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(editSeed);
  const [editAttachments, setEditAttachments] = useState(message.attachments ?? []);
  const [retryingEdit, setRetryingEdit] = useState(false);
  const messageRowRef = useRef<HTMLDivElement>(null);
  const copyLabel = t("chat.copy");
  const editLabel = t("chat.editMessage");
  const deleteLabel = t("chat.deleteMessage");
  // Runtime chunks are already progressive. Rendering that source directly
  // avoids a second per-frame state loop while Markdown memoizes stable blocks.
  const displayed = displayContent;
  const hasAnswer = Boolean((message.content || "").trim());
  const revisionCount = message.revisionCount ?? 0;
  const activeRevision = message.activeRevision ?? revisionCount;
  const showRevisionPager = editableUserMessage && revisionCount > 1;
  const extraAttachments = useMemo(() => {
    const attachments = message.attachments;
    if (!attachments?.length) return [];
    const inline = new Set(
      splitChatText(String(message.content || ""), workspaceRoot)
        .filter((segment): segment is { kind: "target"; text: string; label: string; target: { kind: "file"; path: string } } => segment.kind === "target" && segment.target.kind === "file")
        .map((segment) => segment.target.path),
    );
    return attachments.filter((attachment) => !inline.has(attachment.ref));
  }, [message.attachments, message.content, workspaceRoot]);
  const imageAttachments = extraAttachments.filter(attachment => attachment.kind === "image");
  const fileAttachments = extraAttachments.filter(attachment => attachment.kind !== "image");
  const hasImageAttachment = Boolean(
    message.attachments?.some((attachment) => attachment.kind === "image"),
  );
  const beginEdit = () => {
    setEditValue(editSeed);
    setEditAttachments([...(message.attachments ?? [])]);
    setEditing(true);
  };
  const cancelEdit = () => {
    if (retryingEdit) return;
    setEditAttachments([...(message.attachments ?? [])]);
    setEditValue(editSeed);
    setEditing(false);
  };
  const retryEdit = async () => {
    const next = editValue.trim();
    if (!editableUserMessage || retryingEdit || (!next && !editAttachments.length)) return;
    setRetryingEdit(true);
    try {
      const saved = await editUserMessage(message.id, next, editAttachments);
      if (saved) setEditing(false);
    } finally {
      setRetryingEdit(false);
    }
  };
  /*
    The pointer path to the actions the hover row already offers. Only a human
    turn is owned here: an assistant answer belongs to its turn, so this row
    must not answer for one — it would offer Copy without the Regenerate and
    Branch items that live on the turn.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (assistant || !editableUserMessage) return;
    openTranscriptMenu(event, {
      label: t("chat.messageMenu"),
      items: userMessageMenuItems({
        t,
        text: displayContent,
        selectTarget:
          event.currentTarget.querySelector<HTMLElement>(".message-bubble") ??
          event.currentTarget.querySelector<HTMLElement>(".message-user-images"),
        editable: editableUserMessage,
        running: isRunning,
        revision: showRevisionPager
          ? { count: revisionCount, active: activeRevision }
          : null,
        actions: { copyText, copyTextWithImages: (text) => copyTextWithImages(text, messageRowRef.current), selectText },
        onEdit: beginEdit,
        onDelete: deletion.request,
        onActivateRevision: (index) =>
          void activateMessageRevision(message.id, index),
      }),
    });
  };
  if (message.teamProgress) return <TeamProgressCard {...message.teamProgress} messageId={message.id} />;

  return <><AssistantTimeMarker messageId={message.id} /><MessageFrame
    rowProps={{ ref: messageRowRef, className: `message-row ${isSessionMessage ? "session-message" : isUser ? "user" : speaker ? "assistant" : message.role}${conversationBreak ? " conversation-user-break" : ""}`,
      "data-minimap-id": message.id, "data-message-id": message.id, "data-row-role": isSessionMessage ? undefined : isUser ? "user" : "assistant",
      onContextMenu, role: "article", "aria-label": isSessionMessage ? t("sessionCollaboration.agentMessage") : isUser ? t("chat.userMessage") : t("chat.assistantMessage") }}
    bubbleProps={{
      "data-message-image-ref": message.attachments?.find(attachment => attachment.kind === "image")?.ref,
      "data-message-image-mime": message.attachments?.find(attachment => attachment.kind === "image")?.mimeType }}
    before={isUser && !editing && imageAttachments.length ? (
      <MessageImageRow aria-label={t("chat.messageAttachments")}>
        {imageAttachments.map((attachment, attachmentIndex) => (
          <MessageAttachmentImage
            key={`${message.id}:attachment:${attachmentIndex}`}
            attachment={attachment}
            onOpenFile={openFileRef}
            galleryId={`message-${message.id}`}
          />
        ))}
      </MessageImageRow>
    ) : null}
    showBubble={isUser ? Boolean(editing || message.content || fileAttachments.length) : Boolean(displayed)}
    content={editing && editableUserMessage ? (
              <form
                className="message-edit"
                aria-busy={retryingEdit || undefined}
                onSubmit={(event) => {
                  event.preventDefault();
                  void retryEdit();
                }}
              >
                {editAttachments.length ? (
                  <div className="message-attachments message-edit-attachments" role="list" aria-label={t("chat.messageAttachments")}>
                    {editAttachments.map((attachment, index) => (
                      <div className="message-edit-attachment" role="listitem" key={`${attachment.ref}:${index}`}>
                        {attachment.kind === "image" ? (
                          <MessageAttachmentImage attachment={attachment} onOpenFile={openFileRef} galleryId={`edit-${message.id}`} />
                        ) : (
                          <FileRefChip name={attachment.name} path={attachment.ref} kind={attachment.kind} onOpen={openFileRef} />
                        )}
                        <button type="button" className="copy-btn icon message-edit-attachment-remove"
                          disabled={retryingEdit}
                          aria-label={t("chat.removeFileReference", { name: attachment.name })}
                          title={t("chat.removeFileReference", { name: attachment.name })}
                          onClick={() => setEditAttachments((current) => current.filter((_, i) => i !== index))}>
                          <IconTrash size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <textarea
                  className="message-edit-input selectable"
                  value={editValue}
                  rows={Math.min(12, Math.max(3, editValue.split("\n").length))}
                  aria-label={editLabel}
                  autoFocus
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  disabled={retryingEdit}
                  onChange={(event) => setEditValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      cancelEdit();
                    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      void retryEdit();
                    }
                  }}
                />
                <div className="message-edit-actions">
                  <button
                    type="button"
                    className="icon-btn message-edit-cancel"
                    disabled={retryingEdit}
                    onClick={cancelEdit}
                  >
                    {t("chat.cancelEdit")}
                  </button>
                  <button
                    type="submit"
                    className="send-btn message-edit-submit"
                    disabled={retryingEdit || (!editValue.trim() && !editAttachments.length)}
                  >
                    {retryingEdit ? t("chat.retryingEdit") : t("chat.retryEdit")}
                  </button>
                </div>
              </form>
            ) : isUser ? (
              <>
                {fileAttachments.length ? (
                  <div className="message-attachments" role="list" aria-label={t("chat.messageAttachments")}>
                    {fileAttachments.map((attachment, attachmentIndex) => (
                      <span key={`${message.id}:file:${attachmentIndex}`} role="listitem">
                        <FileRefChip name={attachment.name} path={attachment.ref} kind={attachment.kind} onOpen={openFileRef} />
                      </span>
                    ))}
                  </div>
                ) : null}
                {message.content ? (
                  <CollapsibleMessageText key={`${message.id}:${activeRevision}`}>
                    {editableUserMessage && message.command ? (
                      // Slash invocations show the typed form as a chip; the
                      // expanded template body lives in `content` (hover reveals
                      // it) and is what regenerate/reseed replay (D123).
                      <code
                        className="chat-command-chip"
                        data-source-start={0}
                        data-source-end={message.content.length}
                        title={String(message.content || "")}
                      >
                        {message.command}
                      </code>
                    ) : (
                      <SessionReferenceText text={displayContent} renderText={(text, sourceOffset) =>
                        <LinkifiedText text={text} sourceOffset={sourceOffset} attachments={message.attachments} />} />
                    )}
                  </CollapsibleMessageText>
                ) : null}
                <DeliveryRecipients discussion={speaker} />
              </>
            ) : (
              <>
                {speaker && <DiscussionSpeaker speaker={speaker} />}
                {speaker?.replyTo && <div className="team-reply-context">
                  {t("teamConversation.replyTo", { name: speaker.replyTo.user
                    ? t("teamConversation.you") : speaker.replyTo.name ?? t("teamConversation.unknownMember") })}
                  <span>{speaker.replyTo.text}</span>
                </div>}
                <div className="prose-chat"><Markdown source={displayed} /></div>
                <DeliveryRecipients discussion={speaker} />
              </>
            )}
    actions={        !editing && (hasAnswer || hasImageAttachment || showRevisionPager) ? (assistant ? (
          <div className="message-meta-actions"><ChatTimestamp value={message.createdAt} kind={isUser ? "user" : "assistant"} className="message-action-timestamp" /></div>
        ) : (
          <div className="message-actions">
            {message.sessionMessage ? <SessionMessageOrigin origin={message.sessionMessage} /> : null}
            {showRevisionPager ? (
              <div className="message-revision-pager" role="group" aria-label={t("chat.revisions")}>
                <TooltipButton
                  className="copy-btn icon revision-nav"
                  tooltip={t("chat.revisionPrev")}
                  ariaLabel={t("chat.revisionPrev")}
                  disabled={isRunning || activeRevision <= 1}
                  onClick={() =>
                    void activateMessageRevision(message.id, Math.max(1, activeRevision - 1))
                  }
                >
                  <IconChevronLeft size={13} />
                </TooltipButton>
                <span className="message-revision-label">
                  {t("chat.revisionPager", {
                    current: activeRevision,
                    total: revisionCount,
                  })}
                </span>
                <TooltipButton
                  className="copy-btn icon revision-nav"
                  tooltip={t("chat.revisionNext")}
                  ariaLabel={t("chat.revisionNext")}
                  disabled={isRunning || activeRevision >= revisionCount}
                  onClick={() =>
                    void activateMessageRevision(
                      message.id,
                      Math.min(revisionCount, activeRevision + 1),
                    )
                  }
                >
                  <IconChevronRight size={13} />
                </TooltipButton>
              </div>
            ) : null}
            {isUser ? (
              <ChatTimestamp
                value={message.createdAt}
                kind="user"
                className="message-action-timestamp"
              />
            ) : null}
            {hasImageAttachment && isUser ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={copyLabel}
                ariaLabel={copyLabel}
                onClick={() => void copyTextWithImages(displayContent, messageRowRef.current)}
              >
                <IconCopy size={13} />
              </TooltipButton>
            ) : hasAnswer ? <CopyButton text={displayContent} label={copyLabel} /> : null}
            {editableUserMessage ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={editLabel}
                ariaLabel={editLabel}
                disabled={isRunning}
                onClick={beginEdit}
              >
                <IconPencil size={13} />
              </TooltipButton>
            ) : null}
            {editableUserMessage ? (
              <TooltipButton
                className="copy-btn icon danger"
                tooltip={deleteLabel}
                ariaLabel={deleteLabel}
                disabled={isRunning}
                onClick={deletion.request}
              >
                <IconTrash size={13} />
              </TooltipButton>
            ) : null}
          </div>
        )) : null} />{deletion.dialog}</>;
});
