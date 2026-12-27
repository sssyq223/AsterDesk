import type { AgentEvent, MessageAttachment, UiMessage } from "@asterdesk/shared";
import { delegationPayload, subagentOutcome } from "@asterdesk/chat-ui/transcript";
import { CONVERSATION_GAP_MS } from "./conversation-time-breaks.ts";

type OptimisticFileReference = {
  path: string;
  name: string;
  kind?: "image" | "file";
  mimeType?: string;
  /** Large-text paste tokens travel inline in the text, not as attachments. */
  token?: string;
};

/**
 * The user row shown the moment a prompt is sent, before the host has
 * persisted or echoed it (D288). The host reuses `id`, so its echo replaces
 * this row in place; attachments show under their source path until the
 * durable row brings the session-scoped ref.
 */
export function optimisticUserMessage(
  id: string,
  content: string,
  fileReferences: readonly OptimisticFileReference[] = [],
  createdAt: string = new Date().toISOString(),
): UiMessage {
  const attachments: MessageAttachment[] = fileReferences
    .filter((reference) => !reference.token)
    .map((reference) => ({
      kind:
        reference.kind ??
        (/\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(reference.path)
          ? "image"
          : "file"),
      name: reference.name,
      ref: reference.path,
      ...(reference.mimeType ? { mimeType: reference.mimeType } : {}),
    }));
  return {
    id,
    role: "user",
    content,
    createdAt,
    status: "complete",
    ...(attachments.length ? { attachments } : {}),
  };
}

/**
 * Terminal projection for one `message_end` event.
 *
 * Native Pi sessions mint SDK entry ids when the message is appended, so the
 * live row streams under a provisional id and the terminal event names that id
 * in `replacesMessageId`. Only that exact row is re-keyed; a generic Desktop
 * terminal event carries no metadata and must leave every other row alone
 * (parallel delegate streams, replayed historical completions).
 */
export function projectMessageEnd(
  messages: UiMessage[],
  event: Extract<AgentEvent, { type: "message_end" }>,
): UiMessage[] {
  let next = messages;
  const replacesMessageId = event.replacesMessageId;
  if (replacesMessageId && replacesMessageId !== event.message.id) {
    const index = messages.findIndex(
      (message) =>
        message.id === replacesMessageId && message.role === "assistant",
    );
    if (index >= 0) {
      next = [...messages.slice(0, index), ...messages.slice(index + 1)];
    }
  }
  const failed =
    event.message.status === "error" || event.message.status === "aborted";
  const empty =
    !(event.message.content || "").trim() &&
    !(event.message.thinking || "").trim();
  return failed && empty && !event.message.error
    ? removeLiveSessionMessage(next, event.message.id)
    : upsertLiveSessionMessage(next, event.message);
}

/**
 * Collapse repeated transcript rows by their canonical message id.
 *
 * A retry or a stale page response can briefly put the same durable row in
 * both the live snapshot and the page being prepended. Keep the first
 * position, but use the last value, matching host-core's keep-last policy.
 */
export function dedupeSessionMessages(messages: UiMessage[]): UiMessage[] {
  const positions = new Map<string, number>();
  let next: UiMessage[] | undefined;
  for (const [index, message] of messages.entries()) {
    const previous = positions.get(message.id);
    if (previous === undefined) {
      if (next) {
        positions.set(message.id, next.length);
        next.push(message);
      } else {
        positions.set(message.id, index);
      }
      continue;
    }
    if (!next) next = messages.slice(0, index);
    next[previous] = message;
  }
  return next ?? messages;
}

/**
 * Apply one live event message to a renderer-owned session snapshot without
 * rebuilding the whole transcript when the row is unchanged.
 */
export function upsertLiveSessionMessage(
  messages: UiMessage[],
  message: UiMessage,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  const index = normalized.findIndex((candidate) => candidate.id === message.id);
  if (index < 0) {
    // A queued/canonical user echo can arrive after assistant and tool events
    // from the same turn. Appending it makes the reply appear above the prompt.
    // Only heal that late user row: other live events deliberately retain host
    // arrival order, while a valid earlier timestamp gives the user row an
    // unambiguous position before the response it started.
    if (message.role === "user") {
      const timestamp = Date.parse(message.createdAt);
      if (Number.isFinite(timestamp)) {
        const insertionIndex = normalized.findIndex((candidate) => {
          const candidateTimestamp = Date.parse(candidate.createdAt);
          return Number.isFinite(candidateTimestamp) && candidateTimestamp > timestamp;
        });
        if (insertionIndex >= 0) {
          return [
            ...normalized.slice(0, insertionIndex),
            message,
            ...normalized.slice(insertionIndex),
          ];
        }
      }
    }
    // A local empty stream reserves the next output position. Guidance typed
    // before its first visible delta belongs immediately above that position.
    const tail = normalized.at(-1);
    if (message.role === "user" && message.steering && !message.parentToolCallId &&
        tail?.role === "assistant" && !tail.parentToolCallId && tail.status === "streaming" &&
        !tail.content.trim() && !tail.thinking?.trim() && !tail.error && !tail.hostedSearch && !tail.attachments?.length) {
      return [...normalized.slice(0, -1), message, tail];
    }
    return [...normalized, message];
  }
  const previous = normalized[index];
  if (previous === message) return normalized;
  // A Task's terminal snapshot replaces its running receipt in place. Keep that
  // only terminal evidence when an older running snapshot is delivered later.
  // New invocations have their own row/call/handle and remain independently live.
  if (previous.role === "tool" && message.role === "tool" &&
      previous.toolName === "Task" && message.toolName === "Task" &&
      previous.toolCallId === message.toolCallId) {
    const id = delegationPayload(previous)?.delegationId;
    if (typeof id === "string" && id && id === delegationPayload(message)?.delegationId &&
        subagentOutcome(previous) !== "running" && subagentOutcome(message) === "running") return normalized;
  }
  const next = normalized.slice();
  next[index] = message;
  return next;
}

/** Replace only the acknowledged submission identity, never an equal-text row. */
export function reconcilePersistedUserMessage(
  messages: UiMessage[],
  optimisticMessageId: string,
  message: UiMessage,
  optimisticMessageIds?: ReadonlySet<string>,
): UiMessage[] {
  if (message.role !== "user") return messages;
  const optimisticIndex = messages.findIndex(
    (row) => row.id === optimisticMessageId && row.role === "user",
  );
  if (optimisticIndex >= 0) {
    return upsertLiveSessionMessage(
      messages.map((row, index) => index === optimisticIndex ? message : row),
      message,
    );
  }

  // A retry can have already written the durable row before the renderer
  // receives its acknowledgement. In that case the host may mint a different
  // id for the new row, leaving the renderer's optimistic row orphaned. Only
  // consume a row that this runtime explicitly marked optimistic, and require
  // the text/attachment shape to match so two intentional identical prompts
  // remain separate.
  const fallbackIndex = messages.findLastIndex((row) =>
    row.role === "user" &&
    optimisticMessageIds?.has(row.id) === true &&
    sameUserMessageShape(row, message),
  );
  if (fallbackIndex < 0) return messages;
  return upsertLiveSessionMessage(
    messages.map((row, index) => index === fallbackIndex ? message : row),
    message,
  );
}

/** Reconcile generic message_start/message_end echoes for Desktop turns. */
export function reconcileUserMessageEvent(
  messages: UiMessage[],
  message: UiMessage,
  optimisticMessageIds?: ReadonlySet<string>,
): UiMessage[] {
  if (message.role !== "user") return messages;
  const exact = messages.findIndex((row) => row.id === message.id);
  if (exact >= 0) {
    return upsertLiveSessionMessage(
      messages.map((row, index) => index === exact ? message : row),
      message,
    );
  }
  const fallbackIndex = messages.findLastIndex((row) =>
    row.role === "user" &&
    optimisticMessageIds?.has(row.id) === true &&
    sameUserMessageShape(row, message),
  );
  // Queue turns do not create a renderer-side optimistic row while waiting.
  // Their first canonical user event is therefore the only insertion point;
  // dropping it makes the assistant reply look like a continuation of the
  // previous turn. Equal ids were handled above, so this append is idempotent
  // across the message_start/message_end pair.
  if (fallbackIndex < 0) return upsertLiveSessionMessage(messages, message);
  return upsertLiveSessionMessage(
    messages.map((row, index) => index === fallbackIndex ? message : row),
    message,
  );
}

function sameUserMessageShape(left: UiMessage, right: UiMessage): boolean {
  if (left.content.trim() !== right.content.trim()) {
    // Slash expansion changes the stored content, but preserves the original
    // command in the durable row.
    if (right.command?.trim() !== left.content.trim()) return false;
  }
  const leftAttachments = left.attachments ?? [];
  const rightAttachments = right.attachments ?? [];
  if (leftAttachments.length !== rightAttachments.length) return false;
  return leftAttachments.every((attachment, index) => {
    const persisted = rightAttachments[index];
    return persisted?.kind === attachment.kind && persisted.name === attachment.name;
  });
}

/**
 * Remove an in-memory row that was never durably useful (for example an empty
 * abort).
 */
export function removeLiveSessionMessage(
  messages: UiMessage[],
  messageId: string,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  const index = normalized.findIndex((message) => message.id === messageId);
  if (index < 0) return normalized;
  return [...normalized.slice(0, index), ...normalized.slice(index + 1)];
}

/**
 * Treat a durable session read as a lower-water mark while live rows exist.
 *
 * Streaming assistant/tool rows are not persisted until their terminal event,
 * and a just-completed reply may still sit in the persistence outbox, so a
 * session opened during or right after a reply can receive a detail response
 * that is missing that tail. Keep those live rows. Completed rows from the
 * durable read remain authoritative when both sides contain the same id.
 *
 * The durable read is a bounded newest page (ADR 0120). A renderer that stayed
 * on the session already holds older live rows plus any optimistic/in-flight
 * tail. Those live-only rows must keep their chronological place: older ones
 * stay before the durable page, newer ones stay after it. Appending them after
 * the page would move the newest turn out of D261's trailing mounted window,
 * which is what made a just-sent prompt vanish on switch (D317).
 */
export function mergeLiveSessionMessages(
  durableMessages: UiMessage[],
  liveMessages: UiMessage[],
): UiMessage[] {
  const durable = dedupeSessionMessages(durableMessages);
  const liveNormalized = dedupeSessionMessages(liveMessages);
  if (liveNormalized.length === 0) return durable;
  if (durable.length === 0) return liveNormalized;

  const durableIds = new Set(durable.map((message) => message.id));
  const liveIndexById = new Map(
    liveNormalized.map((message, index) => [message.id, index]),
  );

  let firstSharedLive = -1;
  let lastSharedLive = -1;
  for (const [index, message] of liveNormalized.entries()) {
    if (!durableIds.has(message.id)) continue;
    if (firstSharedLive < 0) firstSharedLive = index;
    lastSharedLive = index;
  }

  const used = new Set<string>();
  const merged: UiMessage[] = [];
  const push = (message: UiMessage) => {
    if (used.has(message.id)) return;
    used.add(message.id);
    merged.push(message);
  };

  // Keep only live rows that chain onto the durable page head. A renderer that
  // stayed on the session holds the page's predecessors, but a stale row from a
  // distant region of the same session is not one of them: splicing it in front
  // of the bounded page painted one extra row plus its time marker that the
  // authoritative commit then removed. Adjacency uses the divider gap, so a
  // genuine run stays whole and unknown timestamps keep the legacy behaviour.
  // Rows past the break belong to no page here, so they join neither side.
  const unjoined = new Set<string>();
  if (firstSharedLive > 0) {
    const adjacent: UiMessage[] = [];
    let boundaryAt = Date.parse(durable[0]?.createdAt ?? "");
    for (let index = firstSharedLive - 1; index >= 0; index -= 1) {
      const message = liveNormalized[index];
      const at = Date.parse(message.createdAt ?? "");
      if (Number.isFinite(boundaryAt) && Number.isFinite(at) &&
          boundaryAt - at > CONVERSATION_GAP_MS) {
        for (const older of liveNormalized.slice(0, index + 1)) {
          unjoined.add(older.id);
        }
        break;
      }
      if (!durableIds.has(message.id)) adjacent.push(message);
      boundaryAt = at;
    }
    for (const message of adjacent.reverse()) push(message);
  }

  // A previous append-after-page merge left older live rows after the durable
  // window. Restore them in front when their timestamps precede the page and
  // still belong to its run; a distant row joins neither side.
  const windowStartAt = durable[0]?.createdAt;
  if (lastSharedLive >= 0 && windowStartAt) {
    const windowStartMs = Date.parse(windowStartAt);
    for (const message of liveNormalized.slice(lastSharedLive + 1)) {
      if (durableIds.has(message.id)) continue;
      if (!message.createdAt || message.createdAt >= windowStartAt) continue;
      if (Number.isFinite(windowStartMs) &&
          windowStartMs - Date.parse(message.createdAt) > CONVERSATION_GAP_MS) {
        unjoined.add(message.id);
        continue;
      }
      push(message);
    }
  }

  // A newer user echo may reach the durable page before the live cache. Keep
  // the older, unpersisted response before it instead of moving that response
  // behind the user until message_end. Consume only a chronological prefix;
  // never sort the transcript or guess across unknown/equal timestamps.
  let pendingTailIndex = lastSharedLive + 1;
  for (const durableMessage of durable) {
    const liveIndex = liveIndexById.get(durableMessage.id);
    if (lastSharedLive >= 0 && liveIndex === undefined && durableMessage.role === "user") {
      const userTime = Date.parse(durableMessage.createdAt ?? "");
      while (Number.isFinite(userTime) && pendingTailIndex < liveNormalized.length) {
        const candidate = liveNormalized[pendingTailIndex];
        if (used.has(candidate.id)) {
          pendingTailIndex++;
          continue;
        }
        const candidateTime = Date.parse(candidate.createdAt ?? "");
        if (durableIds.has(candidate.id) ||
            (candidate.role !== "assistant" && candidate.role !== "tool") ||
            !Number.isFinite(candidateTime) || candidateTime >= userTime) break;
        push(candidate);
        pendingTailIndex++;
      }
    }
    const live =
      liveIndex === undefined ? undefined : liveNormalized[liveIndex];
    push(live && isInFlightMessage(live) ? live : durableMessage);
    // Live-only rows between two durable ids belong in the overlap. Trailing
    // rows after the last shared id wait until the durable page is complete
    // so a not-yet-cached user echo stays ahead of the streaming tail.
    if (liveIndex === undefined || liveIndex >= lastSharedLive) continue;
    for (
      let index = liveIndex + 1;
      index < liveNormalized.length && !durableIds.has(liveNormalized[index].id);
      index++
    ) {
      push(liveNormalized[index]);
    }
  }

  for (const message of liveNormalized) {
    if (used.has(message.id) || unjoined.has(message.id)) continue;
    push(message);
  }

  const unchanged =
    merged.length === durable.length &&
    merged.every((message, index) => message === durable[index]);
  return unchanged ? durable : merged;
}

function isInFlightMessage(message: UiMessage): boolean {
  return message.status === "streaming" || message.toolStatus === "running";
}

/**
 * Whether a durable session page already contains every live row.
 *
 * Live provenance can drop only after this is true. Assistant/tool rows are
 * not persisted until the outbox drains, so an idle switch that replaced the
 * snapshot with the durable page would drop replies that were already on
 * screen (D324).
 */
export function durableCoversLiveSessionMessages(
  durableMessages: UiMessage[],
  liveMessages: UiMessage[] | undefined,
): boolean {
  if (!liveMessages || liveMessages.length === 0) return true;
  const durableIds = new Set(durableMessages.map((message) => message.id));
  return liveMessages.every((message) => durableIds.has(message.id));
}

/** A bounded history read must not resurrect older cached history. Only the
 * window's live counterparts and unseen newer tail may participate in merging. */
export function mergePagedSessionMessages(persisted: UiMessage[], live: UiMessage[]): UiMessage[] {
  if (!persisted.length) return live;
  const first = live.findIndex(message => message.id === persisted[0].id);
  const visible = first >= 0 ? live.slice(first) : live.filter(message => {
    if (persisted.some(row => row.id === message.id)) return true;
    return Date.parse(message.createdAt) >= Date.parse(persisted[0].createdAt);
  });
  return mergeLiveSessionMessages(persisted, visible);
}
