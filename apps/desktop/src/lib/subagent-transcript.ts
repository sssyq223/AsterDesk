import type { UiMessage } from "@asterdesk/shared";
import { buildTranscriptEntries, type AssistantActivityItem, type AssistantTurnEntry, type SubagentRun } from "./assistant-turns";
import { projectThinkingVisibility, projectTurnProcess, turnProcessStepCount } from "./turn-process";
import { delegationIdForMessage } from "./subagent-panel";
import { isDelegationActivityItem, type DelegationActivityItem } from "./subagent-topology";
import { summarizeSessionFileChanges } from "./workspace-review";

/** Every launch/resume entry opens the same latest conversation and status. */
export function findSubagentConversation(messages: UiMessage[], delegationId: string) {
  const candidates: { item: DelegationActivityItem; turnActivityItems: AssistantActivityItem[] }[] = [];
  for (const entry of buildTranscriptEntries(messages).entries) {
    if (entry.kind !== "assistant-turn") continue;
    const turnActivityItems = entry.parts.flatMap(part => part.kind === "activity" ? part.items : []);
    for (const item of turnActivityItems) {
      if (isDelegationActivityItem(item)) candidates.push({ item, turnActivityItems });
    }
  }
  return candidates.findLast(({ item }) => item.delegate?.tasks?.some(task =>
    delegationIdForMessage(task) === delegationId)) ?? candidates.find(({ item }) =>
    delegationIdForMessage(item.message) === delegationId) ?? null;
}

/** Project each resumed brief and its replies in order without changing durable
 * attribution. A reasoning + answer snapshot appears twice in run.items. */
export function subagentTranscriptEntries(run: SubagentRun) {
  const unique = new Map(run.items.map(({ message }) => [message.id, message]));
  const byCall = new Map<string, UiMessage[]>();
  for (const message of unique.values()) {
    const call = message.parentToolCallId ?? "";
    const messages = byCall.get(call) ?? [];
    messages.push(message);
    byCall.set(call, messages);
  }
  const ordered: UiMessage[] = [];
  for (const task of run.tasks ?? []) {
    const args = task.toolArgs as { task?: unknown } | undefined;
    if (typeof args?.task === "string" && args.task.trim()) {
      ordered.push({ id: `delegate-task-${task.id}`, role: "user", content: args.task,
        createdAt: task.createdAt, status: "complete" });
    }
    const call = task.toolCallId || task.id;
    ordered.push(...(byCall.get(call) ?? []));
    byCall.delete(call);
  }
  // Older or partially loaded history may not carry every launch receipt.
  for (const messages of byCall.values()) ordered.push(...messages);
  return buildTranscriptEntries(ordered.map((message) => {
    const { parentToolCallId: _parent, ...projected } = message;
    return projected;
  })).entries;
}

/** The card and detail count the same process; the final report is an answer. */
export function projectSubagentTurn(entry: AssistantTurnEntry, isActive: boolean, showThinking: boolean) {
  const { process: rawProcess, responses, trailingMessages } = projectTurnProcess(entry);
  const process = projectThinkingVisibility(rawProcess, showThinking);
  const responseStarted = responses.some(part => Boolean(part.message.content.trim()));
  const stepCount = turnProcessStepCount(process, "compact", isActive, responseStarted, showThinking);
  return { process, responses, trailingMessages, responseStarted, stepCount };
}

/** Sum every launch/resume turn from the actual transcript, never row receipts. */
export function subagentProcessStepCount(run: SubagentRun, isActive: boolean, showThinking: boolean): number {
  const entries = subagentTranscriptEntries(run);
  return entries.reduce((total, entry) => entry.kind === "assistant-turn"
    ? total + projectSubagentTurn(entry, isActive && entry === entries.at(-1), showThinking).stepCount
    : total, 0);
}

/**
 * File evidence a delegate produced on its own rows, scoped to one `Task` card.
 *
 * A delegate edits through the same built-in tools as the parent, so its tool
 * rows carry the same `details.changeStats` / `review` records the composer's
 * changes card aggregates. Reading them here keeps one ruler for both: a card
 * must never invent a count the session aggregate would disagree with, and a
 * delegate that has not written anything yet must report no evidence rather
 * than zero files. Rows are de-duplicated by id for the same reason the
 * transcript projection does — a snapshot can appear twice in `run.items`.
 */
export type SubagentFileChanges = {
  fileCount: number;
  additions: number;
  deletions: number;
  hasTextChanges: boolean;
  /** An edited file carried no recorded line stats (binary, truncated, or a
   * row without `changeStats`): totals are a floor and the surface says so. */
  countsIncomplete: boolean;
};

export function subagentFileChanges(run: SubagentRun, workspacePath?: string): SubagentFileChanges {
  const seen = new Set<string>();
  const messages: UiMessage[] = [];
  for (const item of run.items) {
    if (item.kind !== "tool" || seen.has(item.message.id)) continue;
    seen.add(item.message.id);
    messages.push(item.message);
  }
  const summary = summarizeSessionFileChanges(messages, workspacePath);
  return {
    fileCount: summary.fileCount,
    additions: summary.additions,
    deletions: summary.deletions,
    hasTextChanges: summary.hasTextChanges,
    countsIncomplete: summary.countsIncomplete,
  };
}
