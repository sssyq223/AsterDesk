import type {
  ContextCompactionMark,
  HostedSearchRound,
  MessageUsage,
  UiMessage,
} from "@asterdesk/shared";
import { hostedSearchRounds } from "@asterdesk/shared";
import { isDelegationActivityItem } from "@asterdesk/chat-ui/transcript";
import { responseGenerationTokenCount } from "./context-usage";

export type AssistantActivityItem =
  | { kind: "thinking"; message: UiMessage }
  | {
      kind: "tool";
      message: UiMessage;
      /** Present on a `Task` call: what the delegate it spawned did. */
      delegate?: SubagentRun;
    }
  | {
      kind: "hostedSearch";
      message: UiMessage;
      /** One provider search round of the message; each round is a row. */
      round: HostedSearchRound;
    };

/** One row a delegate produced, in the order the delegate produced it. */
export type SubagentRunItem =
  | { kind: "thinking"; message: UiMessage }
  | { kind: "tool"; message: UiMessage }
  | { kind: "answer"; message: UiMessage };

/**
 * Everything one delegate did inside a single `Task` call (ADR 0062).
 *
 * Delegate rows arrive on the session stream interleaved with the parent's —
 * parallel delegates guarantee it — so they are collected by the `Task` call
 * that spawned them and rendered under it. That mirrors the model's view: the
 * parent only ever sees the report, never these rows.
 */
export type SubagentRun = {
  /** Definition name, when the runtime attributed the rows to one. */
  agentName?: string;
  items: SubagentRunItem[];
  /** Ordered task receipts, including every resume brief in this conversation. */
  tasks?: UiMessage[];
};

export type AssistantTurnPart =
  | { kind: "message"; message: UiMessage }
  | { kind: "compaction"; mark: ContextCompactionMark }
  | {
      kind: "activity";
      items: AssistantActivityItem[];
      endedAt?: string;
    };

export type AssistantTurnEntry = {
  kind: "assistant-turn";
  id: string;
  anchorId?: string;
  /** Frontend projection only: the first non-steering request owns the clock. */
  requestId?: string;
  startedAt?: number;
  parts: AssistantTurnPart[];
};

export type TranscriptEntry =
  | { kind: "message"; message: UiMessage }
  | { kind: "assistant-error"; message: UiMessage }
  | { kind: "compaction"; mark: ContextCompactionMark }
  | AssistantTurnEntry;

export function messageThinking(message: UiMessage): string {
  if (typeof message.thinking !== "string") return "";
  return message.thinking.trim() ? message.thinking : "";
}

function isVisibleMessage(message: UiMessage): boolean {
  return !(
    message.role === "assistant" &&
    message.status !== "streaming" &&
    message.status !== "aborted" &&
    message.status !== "error" &&
    !(message.content || "").trim() &&
    !messageThinking(message) &&
    !message.hostedSearch &&
    !message.error
  );
}

/** A `Task` start call belongs on the delegation card; parent thinking, workspace
 * tools, and lifecycle rows (TaskWait/TaskList/TaskStop) do not (D319).
 * A call the runtime rejected never spawned a delegate at all, so it is an
 * ordinary failed tool row: folding it into the card painted it as subagent
 * work and made one rejected attempt look like a delegate that failed. */
function isDelegationStartActivity(item: AssistantActivityItem): boolean {
  return item.kind === "tool" && isDelegationActivityItem(item);
}

/** Delegate rows grouped by the `Task` call that produced them, chains merged. */
function collectSubagentRuns(
  messages: readonly UiMessage[],
): Map<string, SubagentRun> {
  const latestCall = chainLatestCalls(messages);
  const runs = new Map<string, SubagentRun>();
  for (const message of messages) {
    if (message.role !== "tool" || !isDelegationStartActivity({ kind: "tool", message })) continue;
    const key = latestCall(message.toolCallId || message.id);
    let run = runs.get(key);
    if (!run) { run = { items: [], tasks: [] }; runs.set(key, run); }
    run.tasks!.push(message);
  }
  for (const message of messages) {
    const parent = message.parentToolCallId;
    if (!parent) continue;
    const key = latestCall(parent);
    let run = runs.get(key);
    if (!run) {
      run = { items: [] };
      runs.set(key, run);
    }
    if (message.agentName && !run.agentName) run.agentName = message.agentName;
    if (message.role === "tool") {
      run.items.push({ kind: "tool", message });
      continue;
    }
    // A delegate turn can carry reasoning and text at once, and both are worth
    // showing: the text is the only place its narration and report exist.
    const thinking = messageThinking(message);
    if (thinking) run.items.push({ kind: "thinking", message });
    if ((message.content || "").trim() || message.error) {
      run.items.push({ kind: "answer", message });
    }
  }
  // Panels resolve the latest accepted chain, but historical cards still need
  // the cumulative summary as it stood at their own launch/resume boundary.
  const cardRuns = new Map<string, SubagentRun>();
  for (const [key, run] of runs) {
    const tasks = run.tasks;
    if (!tasks?.length) {
      cardRuns.set(key, run);
      continue;
    }
    const calls = new Set<string>();
    for (const [index, task] of tasks.entries()) {
      if (!task.toolCallId) continue;
      calls.add(task.toolCallId);
      cardRuns.set(task.toolCallId, {
        ...run,
        tasks: tasks.slice(0, index + 1),
        items: run.items.filter(item =>
          !!item.message.parentToolCallId && calls.has(item.message.parentToolCallId)),
      });
    }
  }
  return cardRuns;
}

// Every id issued on a chain resolves to its latest accepted call (ADR 0279).
// A resume may name any earlier run, not just its immediate predecessor.
function chainLatestCalls(
  messages: readonly UiMessage[],
): (toolCallId: string) => string {
  type Chain = { latestCall: string };
  const chainByDelegationId = new Map<string, Chain>();
  const chainByCall = new Map<string, Chain>();
  const childCalls = new Set(messages.flatMap(message =>
    message.parentToolCallId ? [message.parentToolCallId] : []));
  for (const message of messages) {
    if (message.role !== "tool" || !isDelegationStartActivity({ kind: "tool", message })) continue;
    const toolCallId = message.toolCallId;
    if (!toolCallId) continue;
    const result = message.toolResult;
    const details =
      result && typeof result === "object" && !Array.isArray(result)
        ? (result as { details?: unknown }).details
        : undefined;
    const delegationId =
      details && typeof details === "object" && !Array.isArray(details)
        ? (details as { delegationId?: unknown }).delegationId
        : undefined;
    const accepted = typeof delegationId === "string" && Boolean(delegationId);
    const args = message.toolArgs;
    const resume =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as { resume?: unknown }).resume
        : undefined;
    // Arguments express intent, not acceptance. Keep the original conversation
    // until a handle or the first child event confirms that this resume started.
    const prior = (accepted || childCalls.has(toolCallId)) && typeof resume === "string"
      ? chainByDelegationId.get(resume.trim()) : undefined;
    const chain = prior ?? { latestCall: toolCallId };
    chain.latestCall = toolCallId;
    chainByCall.set(toolCallId, chain);
    if (typeof delegationId === "string" && delegationId) {
      chainByDelegationId.set(delegationId, chain);
    }
  }
  return toolCallId => chainByCall.get(toolCallId)?.latestCall ?? toolCallId;
}

/**
 * Group provider-level assistant fragments and tool rows into user-level turns.
 * Providers end an assistant message before each tool call, but that transport
 * boundary is not a separate conversational response.
 *
 * Compaction marks are retained by the session for context accounting and are
 * also visible boundaries in the transcript. A rollover is a checkpoint in
 * the current processing block: it remains visible without creating a second
 * user-level turn or replacing the request clock.
 */
function assistantTurnHasCompletedAnswer(entry: AssistantTurnEntry): boolean {
  // Text before later tools is progress, not a successful final answer. A
  // terminal error must survive even when an earlier progress row completed.
  const last = entry.parts.findLast(part => part.kind !== "compaction" &&
    (part.kind !== "message" || part.message.role !== "user"));
  return last?.kind === "message" && last.message.role === "assistant" &&
    Boolean(last.message.content?.trim()) && last.message.status !== "streaming" &&
    last.message.status !== "aborted" && last.message.status !== "error" &&
    !last.message.error;
}

export function buildTranscriptEntries(
  messages: UiMessage[],
  compactions: readonly ContextCompactionMark[] = [],
): {
  entries: TranscriptEntry[];
  visible: UiMessage[];
} {
  const runs = collectSubagentRuns(messages);
  // Delegate rows are not transcript rows of their own: they hang off their
  // `Task` call, so they stay out of the turn stream and the minimap.
  const visible = messages.filter(
    (message) => !message.parentToolCallId && isVisibleMessage(message),
  );
  const entries: TranscriptEntry[] = [];
  let turn: AssistantTurnEntry | undefined;
  let request: UiMessage | undefined;

  const ensureTurn = (message: UiMessage) => {
    if (turn) return turn;
    turn = {
      kind: "assistant-turn",
      id: message.id,
      requestId: request?.id,
      startedAt: request && Number.isFinite(Date.parse(request.createdAt))
        ? Date.parse(request.createdAt) : undefined,
      parts: [],
    };
    entries.push(turn);
    return turn;
  };

  const pushActivity = (item: AssistantActivityItem) => {
    const current = ensureTurn(item.message);
    const last = current.parts[current.parts.length - 1];
    // A delegation card is only the Task fan-out. Mixing the parent's later
    // Read/Grep/thinking into that group painted them as subagent work (D319).
    if (
      last?.kind === "activity" &&
      last.items.length > 0 &&
      isDelegationStartActivity(last.items[0]) === isDelegationStartActivity(item)
    ) {
      last.items.push(item);
      return;
    }
    current.parts.push({ kind: "activity", items: [item] });
  };

  const appendMessage = (message: UiMessage) => {
    if (message.role === "user" && message.steering && (turn || request)) {
      // Guidance can arrive before even the first empty assistant frame.
      // Keep it under the clock of the request it continues.
      ensureTurn(message).parts.push({ kind: "message", message });
      return;
    }
    if (message.role === "user" || message.role === "system") {
      if (!message.steering) {
        turn = undefined;
        request = message.role === "user" ? message : undefined;
      }
      entries.push({ kind: "message", message });
      return;
    }

    if (message.role === "tool") {
      const delegate = message.toolCallId
        ? runs.get(message.toolCallId)
        : undefined;
      pushActivity({
        kind: "tool",
        message,
        ...(delegate ? { delegate } : {}),
      });
      return;
    }

    if (message.error) {
      // Keep the structured error as a separate visible row, but retain the
      // current turn anchor. Providers can deliver a final thinking/tool frame
      // after the error; attaching that frame to a new turn would move the
      // running clock to the transcript tail (D402).
      const thinking = messageThinking(message);
      const current = ensureTurn(message);
      if (thinking || (message.content || "").trim()) {
        if (thinking) pushActivity({ kind: "thinking", message });
        if ((message.content || "").trim()) {
          current.parts.push({ kind: "message", message });
          if (!current.anchorId) current.anchorId = message.id;
        }
      } else {
        // Even a rejected request owns a clock and a compaction anchor. The
        // structured error card still renders separately, outside its process.
        current.parts.push({ kind: "message", message });
      }
      entries.push({ kind: "assistant-error", message });
      return;
    }

    const current = ensureTurn(message);
    const thinking = messageThinking(message);
    if (thinking) pushActivity({ kind: "thinking", message });
    for (const round of hostedSearchRounds(message.hostedSearch)) {
      pushActivity({ kind: "hostedSearch", message, round });
    }
    if ((message.content || "").trim() || !thinking) {
      current.parts.push({ kind: "message", message });
      if (!current.anchorId && (message.content || "").trim()) {
        current.anchorId = message.id;
      }
    }
    return;

  };
  for (const message of visible) {
    appendMessage(message);
  }


  for (const entry of entries) {
    if (entry.kind !== "assistant-turn") continue;
    for (let index = 0; index < entry.parts.length; index += 1) {
      const part = entry.parts[index];
      const next = entry.parts[index + 1];
      if (
        part.kind === "activity" &&
        next?.kind === "message" &&
        !part.items.some((item) => item.message.id === next.message.id)
      ) {
        part.endedAt = next.message.createdAt;
      }
    }
  }

  const projectedEntries = entries.filter((entry, index) => {
    if (entry.kind !== "assistant-error") return true;
    // A provider can emit a transient busy/error frame while the same turn is
    // already continuing. Once that turn has a real completed answer, the
    // standalone error would contradict the successful result. Keep errors for
    // turns with no completed answer.
    let currentTurn: AssistantTurnEntry | undefined;
    for (let cursor = index; cursor >= 0; cursor -= 1) {
      const candidate = entries[cursor];
      if (candidate.kind === "message") {
        if (candidate.message.role === "user" && !candidate.message.steering) break;
      } else if (candidate.kind === "assistant-turn") {
        currentTurn = candidate;
        break;
      }
    }
    if (currentTurn && assistantTurnHasCompletedAnswer(currentTurn)) return false;
    for (let cursor = index + 1; cursor < entries.length; cursor += 1) {
      const candidate = entries[cursor];
      if (candidate.kind === "message") {
        if (candidate.message.role === "user" && !candidate.message.steering) break;
      } else if (
        candidate.kind === "assistant-turn" &&
        assistantTurnHasCompletedAnswer(candidate)
      ) {
        return false;
      } else if (candidate.kind === "assistant-error") {
        // A manual retry continues the same user request. If that retry also
        // fails before producing an answer, keep only the newest structured
        // provider error; rendering every failed attempt as a separate card
        // makes one request look like several messages and leaves a stale
        // retry button above the current failure.
        const previousError = entry.message.error;
        const nextError = candidate.message.error;
        if (
          previousError &&
          nextError &&
          previousError.code === nextError.code &&
          (previousError.retriable === true || nextError.retriable === true)
        ) {
          return false;
        }
      }
    }
    return true;
  });
  const visibleErrors = new Set(projectedEntries.flatMap(entry =>
    entry.kind === "assistant-error" ? [entry.message.id] : [],
  ));
  for (const entry of projectedEntries) {
    if (entry.kind !== "assistant-turn") continue;
    // A recovered empty error no longer owns a card or a terminal clock. Do
    // not let its timing-only frame mark a successful retry as failed.
    entry.parts = entry.parts.filter(part => part.kind !== "message" ||
      !part.message.error || Boolean(part.message.content.trim()) ||
      Boolean(messageThinking(part.message)) || visibleErrors.has(part.message.id));
  }
  return {
    entries: insertCompactionRows(projectedEntries, compactions, messages),
    visible,
  };
}

function entryContainsMessage(entry: TranscriptEntry, messageId: string): boolean {
  if (entry.kind === "message" || entry.kind === "assistant-error") {
    return entry.message.id === messageId;
  }
  if (entry.kind !== "assistant-turn") return false;
  return entry.parts.some((part) =>
    part.kind === "message"
      ? part.message.id === messageId
      : part.kind === "activity"
        ? part.items.some((item) => item.message.id === messageId)
        : false,
  );
}


function terminalCompactionAnchor(entry: AssistantTurnEntry, messageId: string): boolean {
  const lastPartIndex = entry.parts.length - 1;
  return entry.parts.some((part, partIndex) => {
    if (part.kind === "message") {
      return part.message.id === messageId && partIndex === lastPartIndex;
    }
    return part.kind === "activity" && partIndex === lastPartIndex &&
      part.items.at(-1)?.message.id === messageId;
  });
}

/**
 * The turn a checkpoint starts when its anchor is the prompt that opened it.
 *
 * A background compaction begins before the turn has produced its first frame,
 * so the durable tail is the prompt itself, which is a transcript entry of its
 * own. The row belongs to the turn that prompt starts, not beside the prompt.
 */
function turnAfterUserPrompt(
  entries: readonly TranscriptEntry[],
  sourceIndex: number,
): number | undefined {
  const source = entries[sourceIndex];
  if (source.kind !== "message" || source.message.role !== "user") return undefined;
  return entries[sourceIndex + 1]?.kind === "assistant-turn" ? sourceIndex + 1 : undefined;
}

function nextAssistantTurnForCompletedMark(
  entries: readonly TranscriptEntry[],
  sourceIndex: number,
  anchorId: string,
): number | undefined {
  const promptTurn = turnAfterUserPrompt(entries, sourceIndex);
  if (promptTurn !== undefined) return promptTurn;
  const source = entries[sourceIndex];
  if (source.kind !== "assistant-turn" || !terminalCompactionAnchor(source, anchorId)) {
    return undefined;
  }
  let targetIndex = sourceIndex + 1;
  // The error card is a separate projection of the terminal assistant frame,
  // not a new request boundary between this turn and its continuation.
  while (entries[targetIndex]?.kind === "assistant-error") targetIndex += 1;
  const next = entries[targetIndex];
  if (next?.kind === "message" && next.message.role === "user") {
    targetIndex += 1;
  }
  return entries[targetIndex]?.kind === "assistant-turn" ? targetIndex : undefined;
}

/** Keep internal and live checkpoints in the turn; completed tail rows stand alone. */
function insertCompactionPart(
  entry: AssistantTurnEntry,
  messageId: string,
  mark: ContextCompactionMark,
): AssistantTurnEntry | undefined {
  for (let partIndex = 0; partIndex < entry.parts.length; partIndex += 1) {
    const part = entry.parts[partIndex];
    if (part.kind === "message") {
      if (part.message.id !== messageId) continue;
      // A completed tail checkpoint must remain visible beside a collapsed
      // turn. Let the caller append it as a standalone transcript entry.
      if (mark.phase === undefined && partIndex === entry.parts.length - 1) {
        return undefined;
      }
      const parts = entry.parts.slice();
      parts.splice(partIndex + 1, 0, { kind: "compaction", mark });
      return { ...entry, parts };
    }
    if (part.kind !== "activity") continue;
    const itemIndex = part.items.findIndex((item) => item.message.id === messageId);
    if (itemIndex < 0) continue;
    if (
      mark.phase === undefined &&
      partIndex === entry.parts.length - 1 &&
      itemIndex === part.items.length - 1
    ) {
      return undefined;
    }
    const beforeItems = part.items.slice(0, itemIndex + 1);
    const afterItems = part.items.slice(itemIndex + 1);
    const replacement: AssistantTurnPart[] = [{
      kind: "activity",
      items: beforeItems,
      ...(afterItems.length === 0 && part.endedAt ? { endedAt: part.endedAt } : {}),
    }, { kind: "compaction", mark }];
    if (afterItems.length > 0) {
      replacement.push({
        kind: "activity",
        items: afterItems,
        ...(part.endedAt ? { endedAt: part.endedAt } : {}),
      });
    }
    const parts = entry.parts.slice();
    parts.splice(partIndex, 1, ...replacement);
    return { ...entry, parts };
  }
  return undefined;
}

/** First and last durable position of everything one entry renders. */
function entryMessageBounds(
  entry: TranscriptEntry,
  order: ReadonlyMap<string, number>,
): { first: number; last: number } | undefined {
  let first = Number.POSITIVE_INFINITY;
  let last = -1;
  const consider = (id: string) => {
    const index = order.get(id);
    if (index === undefined) return;
    if (index < first) first = index;
    if (index > last) last = index;
  };
  if (entry.kind === "message" || entry.kind === "assistant-error") {
    consider(entry.message.id);
  } else if (entry.kind === "assistant-turn") {
    for (const part of entry.parts) {
      if (part.kind === "message") {
        consider(part.message.id);
      } else if (part.kind === "activity") {
        for (const item of part.items) consider(item.message.id);
      }
    }
  }
  return last < 0 ? undefined : { first, last };
}

/**
 * Index of the entry a mark precedes when neither of its anchors renders.
 *
 * Missing anchors mean the checkpoint is outside the loaded message window,
 * not that it belongs at index zero. Wait for its page instead of showing all
 * historical compactions above the current page. Folded-away anchors that ARE
 * loaded still use their real message order to resolve a visible boundary.
 */
function compactionInsertIndex(
  entries: readonly TranscriptEntry[],
  order: ReadonlyMap<string, number>,
  mark: ContextCompactionMark,
): number | undefined {
  const anchor =
    order.get(mark.throughMessageId) ??
    (mark.firstKeptMessageId ? order.get(mark.firstKeptMessageId) : undefined);
  if (anchor === undefined) return undefined;
  for (let index = 0; index < entries.length; index += 1) {
    const bounds = entryMessageBounds(entries[index], order);
    if (!bounds) continue;
    if (anchor < bounds.first) return index;
    if (anchor <= bounds.last) return index + 1;
  }
  return entries.length;
}

/**
 * Keep completed compactions visible at the point where their checkpoint ends.
 *
 * Row positions are resolved against the full message order, not only the
 * rendered rows. An asynchronous install can anchor a checkpoint to a frame the
 * transcript folds away (an empty assistant frame, a delegate row) or one a
 * bounded window cuts off; resolving those against rendered rows alone used to
 * leave the mark without any anchor and drop it at the very top of the
 * transcript, so a finished compaction showed up in the wrong place.
 *
 * Only checkpoints the loaded page can anchor become rows. The mark list spans
 * the whole session, so a paged transcript renders the compactions of its own
 * page and none of the rest; the session-level count lives outside the scroll
 * area instead of being drawn as history at the top of the page.
 */
function insertCompactionRows(
  entries: TranscriptEntry[],
  marks: readonly ContextCompactionMark[],
  messages: readonly UiMessage[] = [],
): TranscriptEntry[] {
  if (marks.length === 0) return entries;
  // A manual retry can adopt an older progress slot. Project its receipt at
  // the completed boundary without changing the durable slot identity.
  const compactions = marks.map(mark => mark.manual && mark.contextThroughMessageId &&
    mark.contextThroughMessageId !== mark.throughMessageId
    ? { ...mark, throughMessageId: mark.contextThroughMessageId } : mark);
  const messageOrder = new Map<string, number>();
  messages.forEach((message, index) => {
    if (!messageOrder.has(message.id)) messageOrder.set(message.id, index);
  });
  // A covered frame may be absent from the rendered projection (for example,
  // an empty assistant frame between commands). Resolve its boundary to the
  // last rendered message at or before it, not to the end of the growing turn.
  // Keep the durable checkpoint unchanged; this map is presentation-only.
  const renderedIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "message" || entry.kind === "assistant-error") {
      renderedIds.add(entry.message.id);
    } else if (entry.kind === "assistant-turn") {
      for (const part of entry.parts) {
        if (part.kind === "message") renderedIds.add(part.message.id);
        else if (part.kind === "activity") {
          for (const item of part.items) renderedIds.add(item.message.id);
        }
      }
    }
  }
  const coveredIds = new Set(compactions.map((mark) => mark.throughMessageId));
  const renderedAnchors = new Map<string, string>();
  let previousRenderedId: string | undefined;
  for (const message of messages) {
    if (renderedIds.has(message.id)) previousRenderedId = message.id;
    if (previousRenderedId && coveredIds.has(message.id)) {
      renderedAnchors.set(message.id, previousRenderedId);
    }
  }
  const renderedAnchor = (mark: ContextCompactionMark) =>
    renderedAnchors.get(mark.throughMessageId) ?? mark.throughMessageId;
  const visibleThroughIds = new Set(
    compactions
      .filter((mark) =>
        entries.some((entry) => entryContainsMessage(entry, renderedAnchor(mark))),
      )
      .map((mark) => mark.throughMessageId),
  );
  const redirectedMarks = new Map<number, ContextCompactionMark[]>();
  const redirectedMarkIds = new Set<string>();
  for (const mark of compactions) {
    if (mark.manual) continue;
    const anchorId = renderedAnchor(mark);
    const sourceIndex = entries.findIndex((entry) => entryContainsMessage(entry, anchorId));
    if (sourceIndex < 0) continue;
    // A live mark stays in the turn it started in. When its anchor is the
    // prompt that opened that turn, that turn is the one right after it: the
    // row then sits inside the duration disclosure for the whole cycle instead
    // of standing above the header while it runs and only moving inside once
    // the checkpoint completes.
    const targetIndex = mark.phase === undefined
      ? nextAssistantTurnForCompletedMark(entries, sourceIndex, anchorId)
      : turnAfterUserPrompt(entries, sourceIndex);
    if (targetIndex === undefined) continue;
    const bucket = redirectedMarks.get(targetIndex);
    if (bucket) bucket.push(mark);
    else redirectedMarks.set(targetIndex, [mark]);
    redirectedMarkIds.add(mark.id);
  }
  for (const marks of redirectedMarks.values()) {
    marks.sort((left, right) =>
      (messageOrder.get(renderedAnchor(left)) ?? Number.POSITIVE_INFINITY) -
      (messageOrder.get(renderedAnchor(right)) ?? Number.POSITIVE_INFINITY),
    );
  }

  const result: TranscriptEntry[] = [];
  const insertedMarkIds = new Set<string>();
  const entryStart: number[] = [];
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    entryStart.push(result.length);
    // A bounded transcript can begin after the message that the checkpoint
    // covered. Anchor the row before the first retained message instead of
    // letting it fall through to the tail.
    for (const mark of compactions) {
      if (
        mark.firstKeptMessageId &&
        !visibleThroughIds.has(mark.throughMessageId) &&
        entryContainsMessage(entry, mark.firstKeptMessageId)
      ) {
        result.push({ kind: "compaction", mark });
        insertedMarkIds.add(mark.id);
      }
    }
    const anchoredMarks = compactions.filter((mark) =>
      !redirectedMarkIds.has(mark.id) && entryContainsMessage(entry, renderedAnchor(mark)),
    );
    let segments: TranscriptEntry[] = [entry];
    const rowsForTurn = redirectedMarks.get(entryIndex);
    if (entry.kind === "assistant-turn" && rowsForTurn?.length) {
      segments = [{
        ...entry,
        parts: [
          ...rowsForTurn.map((mark) => ({ kind: "compaction" as const, mark })),
          ...entry.parts,
        ],
      }];
      for (const mark of rowsForTurn) insertedMarkIds.add(mark.id);
    }
    // Insertion is immediately after the anchor; walk backwards so marks
    // sharing a rendered boundary keep their checkpoint order.
    for (const mark of anchoredMarks.reverse()) {
      if (insertedMarkIds.has(mark.id)) continue;
      const index = segments.findIndex((segment) =>
        entryContainsMessage(segment, renderedAnchor(mark)),
      );
      if (index < 0) continue;
      const segment = segments[index];
      if (mark.manual && segment.kind === "assistant-turn" &&
          entries[entryIndex + 1]?.kind === "assistant-error" &&
          entryContainsMessage(entries[entryIndex + 1], renderedAnchor(mark))) {
        // The same terminal frame is projected again as a separate error card.
        continue;
      }
      if (!mark.manual && segment.kind === "assistant-turn") {
        const withCheckpoint = insertCompactionPart(
          segment,
          renderedAnchor(mark),
          mark,
        );
        if (withCheckpoint) {
          segments.splice(index, 1, withCheckpoint);
          insertedMarkIds.add(mark.id);
          continue;
        }
      }
      segments.splice(index, 1, segment, { kind: "compaction", mark });
      insertedMarkIds.add(mark.id);
    }
    result.push(...segments);
  }
  entryStart.push(result.length);
  // Marks whose turn-internal anchor does not render still get a computed
  // position, so nothing is prepended just because it could not be anchored.
  // A mark this page cannot anchor is not a row of this page: `compactions`
  // spans the whole session while the transcript renders one bounded page, so
  // a long compacted session carries far more marks than the page can place.
  // Filling the unresolved ones in at index zero stacked a full column of
  // historical "context compacted" rows above the first message. The fact that
  // the session was compacted is reported by the context usage indicator
  // outside the scroll area, so an unanchored mark renders nothing here.
  const pending = new Map<number, ContextCompactionMark[]>();
  for (const mark of compactions) {
    if (insertedMarkIds.has(mark.id)) continue;
    const target = compactionInsertIndex(entries, messageOrder, mark);
    if (target === undefined) continue;
    const bucket = pending.get(target);
    if (bucket) bucket.push(mark);
    else pending.set(target, [mark]);
  }
  if (pending.size === 0) return result;
  const placed: TranscriptEntry[] = [];
  for (let index = 0; index <= entries.length; index += 1) {
    for (const mark of pending.get(index) ?? []) {
      placed.push({ kind: "compaction", mark });
    }
    if (index === entries.length) break;
    for (let cursor = entryStart[index]; cursor < entryStart[index + 1]; cursor += 1) {
      placed.push(result[cursor]);
    }
  }
  return placed;
}

/**
 * Whether two delegate runs render the same rows.
 *
 * `buildTranscriptEntries` rebuilds run objects on every message change, so
 * memoized activity groups cannot compare them by identity; without this a
 * delegate's rows would either never update or re-render on every tick.
 */
export function subagentRunsEqual(
  previous: SubagentRun | undefined,
  next: SubagentRun | undefined,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  if (
    previous.agentName !== next.agentName ||
    previous.items.length !== next.items.length
  ) {
    return false;
  }
  const previousTasks = previous.tasks ?? [];
  const nextTasks = next.tasks ?? [];
  if (previousTasks.length !== nextTasks.length ||
      previousTasks.some((message, index) => message !== nextTasks[index])) return false;
  return previous.items.every(
    (item, index) =>
      item.kind === next.items[index].kind &&
      item.message === next.items[index].message,
  );
}

export function reuseReadonlyMap<K, V>(
  previous: ReadonlyMap<K, V> | undefined,
  next: ReadonlyMap<K, V>,
  valuesEqual: (left: V, right: V) => boolean = Object.is,
): ReadonlyMap<K, V> {
  if (!previous || previous.size !== next.size) return next;
  for (const [key, value] of next) {
    if (!previous.has(key) || !valuesEqual(previous.get(key) as V, value)) {
      return next;
    }
  }
  return previous;
}

function reuseActivityItem(
  previous: AssistantActivityItem | undefined,
  next: AssistantActivityItem,
): AssistantActivityItem {
  if (!previous || previous.kind !== next.kind || previous.message !== next.message) {
    return next;
  }
  if (previous.kind === "tool" && next.kind === "tool") {
    if (subagentRunsEqual(previous.delegate, next.delegate)) return previous;
    if (!next.delegate || !previous.delegate) return next;
    const items = next.delegate.items.map((item, index) => {
      const prior = previous.delegate?.items[index];
      return prior && prior.kind === item.kind && prior.message === item.message
        ? prior
        : item;
    });
    const delegate =
      previous.delegate.agentName === next.delegate.agentName &&
      previous.delegate.items.length === items.length &&
      items.every((item, index) => item === previous.delegate!.items[index])
        ? previous.delegate
        : { ...next.delegate, items };
    return delegate === previous.delegate ? previous : { ...next, delegate };
  }
  return previous;
}

function reuseTurnPart(
  previous: AssistantTurnPart | undefined,
  next: AssistantTurnPart,
): AssistantTurnPart {
  if (!previous || previous.kind !== next.kind) return next;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return previous.mark === next.mark ? previous : next;
  }
  if (previous.kind === "activity" && next.kind === "activity") {
    if (previous.endedAt !== next.endedAt) {
      const items = next.items.map((item, index) =>
        reuseActivityItem(previous.items[index], item),
      );
      return { ...next, items };
    }
    const items = next.items.map((item, index) =>
      reuseActivityItem(previous.items[index], item),
    );
    if (
      items.length === previous.items.length &&
      items.every((item, index) => item === previous.items[index])
    ) {
      return previous;
    }
    return { ...next, items };
  }
  return next;
}

function reuseTranscriptEntry(
  previous: TranscriptEntry | undefined,
  next: TranscriptEntry,
): TranscriptEntry {
  if (!previous || previous.kind !== next.kind) return next;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "assistant-error" && next.kind === "assistant-error") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return previous.mark === next.mark ||
      (previous.mark.id === next.mark.id &&
        previous.mark.phase === next.mark.phase && previous.mark.attempt === next.mark.attempt &&
        previous.mark.throughMessageId === next.mark.throughMessageId &&
        previous.mark.firstKeptMessageId === next.mark.firstKeptMessageId &&
        previous.mark.generation === next.mark.generation &&
        previous.mark.summaryTokens === next.mark.summaryTokens &&
        previous.mark.summarized === next.mark.summarized &&
        previous.mark.fallback === next.mark.fallback)
      ? previous
      : next;
  }
  if (previous.kind === "assistant-turn" && next.kind === "assistant-turn") {
    if (previous.id !== next.id) return next;
    const parts = next.parts.map((part, index) =>
      reuseTurnPart(previous.parts[index], part),
    );
    if (
      previous.anchorId === next.anchorId &&
      previous.requestId === next.requestId &&
      previous.startedAt === next.startedAt &&
      parts.length === previous.parts.length &&
      parts.every((part, index) => part === previous.parts[index])
    ) {
      return previous;
    }
    return { ...next, parts };
  }
  return next;
}

/**
 * Keep object identity for unchanged transcript rows so memoized activity
 * groups can bail out when only the live tail token changed.
 */
export function reuseTranscriptEntries(
  previous: readonly TranscriptEntry[] | undefined,
  next: TranscriptEntry[],
): TranscriptEntry[] {
  if (!previous || previous.length === 0) return next;
  const shared = next.map((entry, index) =>
    reuseTranscriptEntry(previous[index], entry),
  );
  if (
    shared.length === previous.length &&
    shared.every((entry, index) => entry === previous[index])
  ) {
    return previous as TranscriptEntry[];
  }
  return shared;
}

export function assistantTurnMessages(
  entry: AssistantTurnEntry,
): UiMessage[] {
  return entry.parts.flatMap((part) =>
    part.kind === "message" && part.message.role === "assistant" ? [part.message] : [],
  );
}

/**
 * The rows these entries actually render, in transcript order.
 *
 * The minimap resolves a click by finding the marker's `data-minimap-id` node in
 * the scroller, so it must be built from the mounted entries rather than from
 * every loaded message (D261). Fed the full set while the transcript window
 * withholds older rows, it would draw dashes whose click target does not exist
 * and jump nowhere.
 */
export function transcriptEntryMessages(
  entries: readonly TranscriptEntry[],
): UiMessage[] {
  return entries.flatMap((entry) => {
    if (entry.kind === "message") return [entry.message];
    if (entry.kind === "assistant-error") return [entry.message];
    if (entry.kind === "assistant-turn") return entry.parts.flatMap((part) =>
      part.kind === "message" ? [part.message] : [],
    );
    return [];
  });
}

export function assistantTurnTools(entry: AssistantTurnEntry): UiMessage[] {
  return entry.parts.flatMap((part) =>
    part.kind === "activity"
      ? part.items.flatMap((item) =>
          item.kind === "tool" ? [item.message] : [],
        )
      : [],
  );
}

export function assistantTurnResponseDuration(
  entry: AssistantTurnEntry,
): number | undefined {
  const durations = assistantTurnMessages(entry).flatMap((message) =>
    typeof message.responseDurationMs === "number" &&
    Number.isFinite(message.responseDurationMs) &&
    message.responseDurationMs > 0
      ? [message.responseDurationMs]
      : [],
  );
  if (durations.length === 0) return undefined;
  return durations.reduce((total, duration) => total + duration, 0);
}

/** Wall-clock duration for the whole assistant turn, including pauses and
 * intervening tool/thinking segments. Interruptions do not reset this timer. */
export function assistantTurnElapsedDuration(entry: AssistantTurnEntry): number | undefined {
  const messages = assistantTurnMessages(entry);
  const starts = messages.map((message) => Date.parse(message.createdAt)).filter(Number.isFinite);
  if (!starts.length) return undefined;
  const start = Math.min(...starts);
  const ends = messages.map((message) => {
    const created = Date.parse(message.createdAt);
    const response = typeof message.responseDurationMs === "number" && message.responseDurationMs > 0
      ? message.responseDurationMs
      : 0;
    return Number.isFinite(created) ? created + response : 0;
  }).filter((value) => value > 0);
  if (!ends.length || Math.max(...ends) <= start) return undefined;
  return Math.max(...ends) - start;
}

export function assistantTurnResponseGenerationTokens(
  entry: AssistantTurnEntry,
): number | undefined {
  const counts = assistantTurnMessages(entry).flatMap((message) => {
    const reported = message.usage ? responseGenerationTokenCount(message.usage) : 0;
    const value = reported > 0 ? reported : message.responseOutputTokens;
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? [value]
      : [];
  });
  if (counts.length === 0) return undefined;
  return counts.reduce((total, count) => total + count, 0);
}

export function assistantTurnResponseOutputIsEstimated(
  entry: AssistantTurnEntry,
): boolean {
  return assistantTurnMessages(entry).some(
    (message) =>
      (!message.usage || responseGenerationTokenCount(message.usage) <= 0) &&
      typeof message.responseOutputTokens === "number" &&
      message.responseOutputTokens > 0,
  );
}

export function assistantTurnContent(entry: AssistantTurnEntry): string {
  return assistantTurnMessages(entry)
    .map((message) => (message.content || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export function assistantTurnUsage(
  entry: AssistantTurnEntry,
): MessageUsage | undefined {
  const usages = assistantTurnMessages(entry).flatMap((message) =>
    message.usage ? [message.usage] : [],
  );
  if (usages.length === 0) return undefined;

  const sum = (field: keyof MessageUsage) =>
    usages.reduce((total, usage) => total + (usage[field] ?? 0), 0);
  const optionalSum = (
    field: "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens",
  ) =>
    usages.some((usage) => usage[field] !== undefined) ? sum(field) : undefined;
  const cacheReadTokens = optionalSum("cacheReadTokens");
  const cacheWriteTokens = optionalSum("cacheWriteTokens");
  const reasoningTokens = optionalSum("reasoningTokens");

  return {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    totalTokens: sum("totalTokens"),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}
