import type { SessionDetail, UiMessage } from "@asterdesk/shared";
import { dedupeSessionMessages, mergeLiveSessionMessages } from "./session-transcript";

export type TranscriptSearchTarget = {
  sessionId: string;
  messageId: string;
  query: string;
  requestId: number;
};

/** One renderer reading range, shared by ordinary history and search navigation. */
export type TranscriptView = {
  messages: UiMessage[];
  /** Stable identity while a page is loading and its reading range grows. */
  pageRequest?: object;
  /** One-shot evidence for a bounded-page replacement, never an edit. */
  preservedPageHead?: string;
  messageStart: number;
  messageEnd?: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  parentMessage?: UiMessage;
  focus: TranscriptSearchTarget | null;
  loading: "target" | "before" | "after" | null;
};

export const EMPTY_TRANSCRIPT: UiMessage[] = [];
export const TRANSCRIPT_PAGE_SIZE = 100; // Explicit message/search windows only.
export const TRANSCRIPT_CONVERSATION_PAGE_SIZE = 10;
export const TRANSCRIPT_SEARCH_PAGE_SIZE = 60;
export const TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;

export function transcriptViewFromSession(
  session: SessionDetail,
  focus: TranscriptSearchTarget | null = null,
): TranscriptView {
  return {
    messages: session.messages,
    messageStart: session.messageStart ?? 0,
    messageEnd: session.messageEnd,
    hasMoreBefore: session.hasMoreBefore === true,
    hasMoreAfter: session.hasMoreAfter === true,
    parentMessage: session.navigationParent,
    focus,
    loading: null,
  };
}

/** Live output remains authoritative outside an explicit historical search. */
export function transcriptViewMessages(live: UiMessage[], view?: TranscriptView): UiMessage[] {
  if (!view) return live;
  const liveById = new Map(live.map((message) => [message.id, message]));
  const messages = view.focus
    ? view.messages
    : mergeLiveSessionMessages(view.messages, live)
        // A reading snapshot can contain an older streaming row. Its status must
        // never outrank the canonical row, including a just-completed reply.
        .map((message) => liveById.get(message.id) ?? message);
  const parent = view.parentMessage;
  if (!parent) return messages;
  const index = messages.findIndex((message) => message.id === parent.id);
  if (index < 0) return [parent, ...messages];
  if (messages[index] === parent) return messages;
  // A neighboring page may contain an earlier physical copy of the Task.
  return messages.map((message) => (message.id === parent.id ? parent : message));
}

export function extendTranscriptView(
  view: TranscriptView,
  session: SessionDetail,
  direction: "before" | "after",
): TranscriptView {
  const messages = dedupeSessionMessages(
    direction === "before"
      ? [...session.messages, ...view.messages]
      : [...view.messages, ...session.messages],
  );
  const focused = view.messages.find((message) => message.id === view.focus?.messageId);
  if (focused) messages[messages.findIndex((message) => message.id === focused.id)] = focused;
  return {
    ...view,
    messages,
    messageStart: Math.min(view.messageStart, session.messageStart ?? 0),
    messageEnd: Math.max(view.messageEnd ?? 0, session.messageEnd ?? 0),
    hasMoreBefore: direction === "before" ? session.hasMoreBefore === true : view.hasMoreBefore,
    hasMoreAfter: direction === "after" ? session.hasMoreAfter === true : view.hasMoreAfter,
    loading: null,
    pageRequest: undefined,
  };
}

/** Hydrating or appending is safe; a canonical rewrite invalidates older snapshots. */
export function transcriptWasRewritten(previous: UiMessage[], next: UiMessage[]): boolean {
  const current = new Map(next.map((message) => [message.id, message]));
  return previous.some((message) => {
    const replacement = current.get(message.id);
    if (!replacement || replacement.role !== message.role ||
        replacement.activeRevision !== message.activeRevision) return true;
    if (replacement.content === message.content) return false;
    // A final chunk or a full preview can arrive after the running flag clears.
    // Keep the reading range (and its pending page owner) for proven append-only
    // completion; an arbitrary idle edit must still retire the old snapshot.
    const completingAssistant = message.role === "assistant" &&
      (message.status === "streaming" || message.displayTruncated === true) &&
      (replacement.status === "streaming" || replacement.status === "complete") &&
      replacement.content.startsWith(message.content);
    return !completingAssistant;
  });
}

/**
 * Keep only the newest conversation groups: one prompt plus every row it
 * produced. A renderer can accumulate far more than a page while a turn runs
 * (and an aborted turn leaves all of it in `messages`), so a snapshot handed to
 * the transcript cache has to be clamped to the page the window describes —
 * otherwise the next reselect paints the entire history and the pager sees
 * nothing left to fetch. Steering prompts stay inside the group they steer.
 */
export function boundTranscriptToConversationPage(
  messages: UiMessage[],
  groups: number = TRANSCRIPT_CONVERSATION_PAGE_SIZE,
): UiMessage[] {
  if (groups <= 0 || messages.length === 0) return messages;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user" || message.steering) continue;
    seen += 1;
    if (seen === groups) return messages.slice(index);
  }
  return messages;
}

/** Preserve only an already-displayed bridge when a bounded latest page advances.
 * This is a reading-range update, not an expansion of the latest-page cache.
 * Unknown/disjoint ranges and explicit search views must never be guessed across.
 */
export function preserveTranscriptPageBridge(
  view: TranscriptView | undefined,
  previous: UiMessage[],
  next: UiMessage[],
  nextStart: number,
): TranscriptView | undefined {
  if (!view || view.focus || view.hasMoreAfter || view.loading === "target" ||
      view.messages.length === 0 || next.length === 0) return view;
  const boundary = previous.findIndex(message => message.id === next[0].id);
  const join = previous.findIndex(message => message.id === view.messages.at(-1)?.id);
  if (join < 0 || boundary <= join || nextStart <= view.messageStart) return view;
  const bridge = [...previous.slice(join + 1, boundary), next[0]];
  const canonical = new Map(previous.map(message => [message.id, message]));
  // Copy only the gap and one shared boundary, not the newest page. An older read
  // still uses the original start cursor; live rows remain authoritative.
  return {
    ...view,
    messages: dedupeSessionMessages([
      ...view.messages.map(message => canonical.get(message.id) ?? message), ...bridge,
    ]),
    messageEnd: nextStart + 1,
    preservedPageHead: next[0].id,
  };
}

export function isPreservedPageAdvance(view: TranscriptView, previous: UiMessage[], next: UiMessage[]): boolean {
  if (!view.preservedPageHead || next[0]?.id !== view.preservedPageHead) return false;
  const first = previous.findIndex(row => row.id === view.preservedPageHead);
  if (first <= 0) return false;
  const retained = new Set(view.messages.map(row => row.id));
  return !transcriptWasRewritten(previous.slice(first), next) &&
    previous.slice(0, first).every(row => retained.has(row.id));
}
