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

/** Revalidate the warm pane without immediately dropping a recently added group. */
export function transcriptSelectionConversationLimit(messages: UiMessage[] | undefined): number {
  const groups = messages?.reduce(
    (count, message) => count + Number(message.role === "user" && !message.steering), 0,
  ) ?? 0;
  return Math.min(TRANSCRIPT_CONVERSATION_PAGE_SIZE * 2,
    Math.max(TRANSCRIPT_CONVERSATION_PAGE_SIZE, groups));
}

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

type TranscriptWindow = { messageStart: number; hasMoreBefore: boolean };

// Page RPCs return fresh JSON objects. Only share equal plain wire values;
// unusual extension objects and deeply nested payloads take the normal update path.
export function samePageValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || depth > 64) return false;
  const prototype = Object.getPrototypeOf(a);
  if (prototype !== Object.getPrototypeOf(b) ||
      (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null)) return false;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && samePageValue(left[key], right[key], depth + 1));
}

// Exact suffix emitted by host-core sessions::truncate_display_text.
const DISPLAY_TRUNCATION_MARKER = "\n\n[truncated for display; the full content remains in the transcript]";
// Renderer-only provenance: the aggregate flag can remain true after restoring
// just the body. Weak identity evidence survives repeated reads without retaining
// evicted rows or treating arbitrary incoming previews as complete bodies.
const hydratedPageBodies = new WeakSet<UiMessage>();
/** A bounded same-window read may reuse a proven complete body, never old rows.
 * All other metadata remains authoritative from the incoming page. Call only
 * for explicit content-limited page responses, not canonical edit/event writes.
 */
export function preserveHydratedPageBodies(
  incoming: UiMessage[],
  previous: UiMessage[],
  incomingStart: number | undefined,
  previousWindow?: TranscriptWindow,
): UiMessage[] {
  if (incomingStart === undefined || incomingStart !== previousWindow?.messageStart) return incoming;
  const byId = new Map(previous.map(message => [message.id, message]));
  const rows = incoming.map(message => {
    const full = byId.get(message.id);
    if (full && samePageValue(message, full)) return full;
    // Body completeness and whole-message completeness are separate. Keep the
    // aggregate flag when incoming non-body fields may still require hydration.
    const otherFieldsNeedHydration = message.role === "tool" || message.toolArgs != null || message.toolResult != null ||
      ("toolCalls" in message && message.toolCalls != null) ||
      message.thinking != null || message.error != null;
    // Strip only the complete, exact Host suffix; no trimming or fuzzy markers.
    const prefix = message.content.endsWith(DISPLAY_TRUNCATION_MARKER)
      ? message.content.slice(0, -DISPLAY_TRUNCATION_MARKER.length) : message.content;
    if (!message.id || !full || message.displayTruncated !== true ||
        (full.displayTruncated === true && !hydratedPageBodies.has(full)) ||
        full.status !== "complete" || message.status !== "complete" ||
        full.role !== message.role || full.activeRevision !== message.activeRevision ||
        full.revisionRootId !== message.revisionRootId ||
        !full.createdAt || full.createdAt !== message.createdAt ||
        !prefix || full.content.length <= prefix.length ||
        !full.content.startsWith(prefix)) return message;
    const hydrated = { ...message, content: full.content, displayTruncated: otherFieldsNeedHydration };
    if (hydratedPageBodies.has(full) && samePageValue(hydrated, full)) return full;
    hydratedPageBodies.add(hydrated);
    return hydrated;
  });
  return rows.length === previous.length && rows.every((row, i) => row === previous[i]) ? previous : rows;
}

/** Display membership comes from the pane; payloads come from the latest cache.
 * Reject missing identities rather than reviving a deleted retained row.
 */
export function currentDisplayedTranscript(displayed: UiMessage[], canonical: UiMessage[]): UiMessage[] {
  const byId = new Map(canonical.map(message => [message.id, message]));
  if (displayed.some(message => {
    const current = byId.get(message.id);
    return !current || current.role !== message.role || current.activeRevision !== message.activeRevision;
  })) return [];
  return displayed.map(message => byId.get(message.id)!);
}

/** Only a verified page replacement may shorten a complete row to its preview.
 * Ordinary edit/delete reconciliation deliberately keeps its stricter semantics.
 */
function pageSuffixWasRewritten(previous: UiMessage[], next: UiMessage[]): boolean {
  const byId = new Map(previous.map(message => [message.id, message]));
  return transcriptWasRewritten(previous, next.map(message => {
    const full = byId.get(message.id);
    return full && full.status === "complete" && message.status === "complete" &&
      message.role === full.role && message.activeRevision === full.activeRevision &&
      message.displayTruncated === true && full.content.startsWith(message.content)
      ? { ...message, content: full.content } : message;
  }));
}

/** Preserve a proven retired prefix, without deriving physical offsets from IDs. */
function preserveTranscriptPrefix(
  view: TranscriptView | undefined,
  previous: UiMessage[],
  next: UiMessage[],
  previousWindow: TranscriptWindow | undefined,
  nextStart?: number,
): TranscriptView | undefined {
  if (!next.length) return view;
  const boundary = previous.findIndex(message => message.id === next[0].id);
  if (boundary < 0 || pageSuffixWasRewritten(previous.slice(boundary), next)) return view;
  if (!view) {
    if (boundary === 0 || !previousWindow) return view;
    return {
      messages: [...previous.slice(0, boundary), next[0]],
      messageStart: previousWindow.messageStart,
      messageEnd: nextStart === undefined ? undefined : nextStart + 1,
      hasMoreBefore: previousWindow.hasMoreBefore,
      hasMoreAfter: false,
      focus: null,
      loading: null,
      preservedPageHead: next[0].id,
    };
  }
  if (view.focus || view.hasMoreAfter || view.loading === "target" || !view.messages.length) return view;
  const join = previous.findIndex(message => message.id === view.messages.at(-1)?.id);
  if (join < 0) return view;
  const canonical = new Map(previous.map(message => [message.id, message]));
  if (boundary < join) {
    // Ordinary paging retains the entire then-current tail, not just a shared
    // boundary. A newer latest page can start inside that already loaded range.
    // Prove every retiring row is still owned by the view before allowing the
    // one-shot page replacement; edits/deletes in the shared suffix stay strict.
    const retained = new Set(view.messages.map(message => message.id));
    if (!previous.slice(0, boundary).every(message => retained.has(message.id))) return view;
    return {
      ...view,
      messages: view.messages.map(message => canonical.get(message.id) ?? message),
      preservedPageHead: next[0].id,
    };
  }
  if (boundary === join && view.preservedPageHead === next[0].id) return view;
  return {
    ...view,
    messages: dedupeSessionMessages([
      ...view.messages.map(message => canonical.get(message.id) ?? message),
      ...previous.slice(join + 1, boundary), next[0],
    ]),
    messageEnd: nextStart === undefined ? undefined : nextStart + 1,
    preservedPageHead: next[0].id,
  };
}

/** A physical latest-page advance is evidence, not an expansion of model input. */
export function preserveTranscriptPageBridge(
  view: TranscriptView | undefined,
  previous: UiMessage[],
  next: UiMessage[],
  nextStart: number,
  previousWindow?: TranscriptWindow,
): TranscriptView | undefined {
  const start = view?.messageStart ?? previousWindow?.messageStart;
  if (start === undefined || nextStart <= start) return view;
  return preserveTranscriptPrefix(view, previous, next, previousWindow, nextStart);
}

/** A local conversation clamp proves only a logical suffix, never a new cursor.
 * Call before publishing paint-ahead, and only for an already retained pane.
 */
export function preserveTranscriptPaintAhead(
  view: TranscriptView | undefined,
  displayed: UiMessage[],
  canonical: UiMessage[],
  next: UiMessage[],
  previousWindow?: TranscriptWindow,
): TranscriptView | undefined {
  const boundary = canonical.indexOf(next[0]);
  if (!previousWindow || boundary <= 0 || next.length !== canonical.length - boundary ||
      !next.every((message, index) => message === canonical[boundary + index])) return view;
  return preserveTranscriptPrefix(view, currentDisplayedTranscript(displayed, canonical), next, previousWindow);
}

export function isPreservedPageAdvance(view: TranscriptView, previous: UiMessage[], next: UiMessage[]): boolean {
  if (!view.preservedPageHead || next[0]?.id !== view.preservedPageHead) return false;
  const first = previous.findIndex(row => row.id === view.preservedPageHead);
  if (first < 0) return false;
  const retained = new Set(view.messages.map(row => row.id));
  return !pageSuffixWasRewritten(previous.slice(first), next) &&
    previous.slice(0, first).every(row => retained.has(row.id));
}
