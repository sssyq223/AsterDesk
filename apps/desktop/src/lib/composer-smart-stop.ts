export type ComposerDraftFileReference = {
  path: string;
  name: string;
  kind?: "image" | "file";
  mimeType?: string;
  /** Visible inline token for a generated large-text paste reference. */
  token?: string;
};

export type ComposerDraftSnapshot = {
  text: string;
  fileReferences: ComposerDraftFileReference[];
};

export type ComposerPrefill = ComposerDraftSnapshot & {
  sessionId: string;
  /** Queue edit may finish after the user resumes typing; defer, never replace it. */
  onlyWhenEmpty?: boolean;
  /** Append onto a non-empty draft instead of replacing text the user already typed. */
  appendIfNonEmpty?: boolean;
};

type AbortMessage = {
  role: string;
  content: string;
  thinking?: string;
  steering?: boolean;
};

type SubmittedDraft = {
  messageCountBeforeSend: number;
  draft: ComposerDraftSnapshot;
};

export function resolveComposerSmartStop<T extends AbortMessage>(
  messages: readonly T[],
  submitted?: SubmittedDraft,
):
  | { kind: "restore"; kept: T[]; draft: ComposerDraftSnapshot }
  | { kind: "settle" } {
  let lastUserIndex = -1;
  const userSearchFloor = submitted?.messageCountBeforeSend ?? 0;
  // The send-time count is an index into the window that was mounted at submit
  // time. A paging reload or a rebuilt window can replace it with a shorter one,
  // leaving the submitted row unaddressable. Searching from that stale index
  // would then find nothing, and the caller would treat the turn as unanswered
  // and push the draft back into the composer while the row is still on screen.
  // A window that already starts past the floor means the anchor is unreachable,
  // so there is nothing to undo.
  if (submitted && userSearchFloor > messages.length) return { kind: "settle" };
  for (let index = messages.length - 1; index >= userSearchFloor; index -= 1) {
    if (messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  // Rows past the floor with no submitted user row means the mounted window no
  // longer describes the submitted turn: trimming or a page reload moved the
  // anchor below the floor. Restoring there can only keep every row, which
  // leaves the message on screen while its draft returns to the composer, so
  // the same text renders twice. Nothing addressable is left to undo.
  if (submitted && lastUserIndex < 0 && messages.length > userSearchFloor) {
    return { kind: "settle" };
  }

  const tail = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];
  // The canonical user echo can arrive after the first assistant/tool frame.
  // Looking only after the last user row would then misclassify an already
  // started turn as unanswered and remove the user's message on stop. Include
  // the whole post-submission window as well; the floor is captured before the
  // optimistic row is inserted, so earlier turns are excluded.
  const submittedWindow = messages.slice(Math.min(userSearchFloor, messages.length));
  const replyStarted = [...tail, ...submittedWindow].some(
    (message) =>
      message.role === "tool" ||
      (message.role === "assistant" &&
        Boolean(message.content.trim() || message.thinking?.trim())),
  );
  if (
    (lastUserIndex < 0 && !submitted) ||
    replyStarted ||
    messages[lastUserIndex]?.steering
  ) {
    return { kind: "settle" };
  }

  return {
    kind: "restore",
    kept: lastUserIndex >= 0 ? messages.slice(0, lastUserIndex) : [...messages],
    draft: submitted?.draft ?? {
      text: lastUserIndex >= 0 ? messages[lastUserIndex].content : "",
      fileReferences: [],
    },
  };
}
