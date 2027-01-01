import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, getCurrentSystemMessage, getCurrentSystemPrompt, getCurrentTools,
  getToolStateChanges, toToolDeclaration, type SystemMessage, type Tool } from "@earendil-works/pi-ai";

export type RuntimePrompt = string | Readonly<Record<string, string>>;
const PREFIX = "asterdesk.prompt.";

/** Compare desktop ownership independently of extension/recovery additions. */
export function runtimeSystemPrompt(messages: readonly AgentMessage[]): string {
  const current = getCurrentSystemMessage(messages);
  const owned = Object.entries(current?.sections ?? {}).filter(([name]) => name.startsWith(PREFIX));
  return owned.length ? owned.map(([, value]) => value).filter(Boolean).join("\n\n")
    : getCurrentSystemPrompt(messages);
}

function timestamp(messages: readonly AgentMessage[]): number {
  return messages.reduce((value, message) => Math.max(value, message.timestamp + 1), Date.now());
}

function sections(prompt: RuntimePrompt): Record<string, string> {
  return typeof prompt === "string" ? { [PREFIX + "text"]: prompt }
    : Object.fromEntries(Object.entries(prompt).map(([name, value]) => [PREFIX + name, value]));
}

/** Generated state stays memory-only. Restart establishes a fresh authoritative baseline. */
export function initialSystemTranscript(prompt: RuntimePrompt, tools: readonly Tool[], history: AgentMessage[]): AgentMessage[] {
  return [{ role: "system", content: "", sections: sections(prompt),
    toolsAdded: tools.map(toToolDeclaration), timestamp: 0 }, ...history.filter(message => message.role !== "system")];
}

/** Only explicit checkpoints (or unanchorable replacement) fold the live journal. */
export function checkpointSystemTranscript(previous: readonly AgentMessage[], history: AgentMessage[], tools: readonly Tool[]): AgentMessage[] {
  const current = getCurrentSystemMessage(previous);
  const system: SystemMessage = { role: "system", content: "", ...current,
    sections: Object.fromEntries(Object.entries(current?.sections ?? {}).filter(([name]) => name !== "context_budget")),
    toolsAdded: tools.map(toToolDeclaration), timestamp: timestamp(previous) };
  return [system, ...history.filter(message => message.role !== "system")];
}

/** Sync only desktop-owned sections; extension and temporary recovery sections survive. */
export function syncSystemPrompt(messages: AgentMessage[], prompt: RuntimePrompt): AgentMessage[] {
  if (typeof prompt === "string" && prompt === getCurrentSystemPrompt(messages)) return messages;
  const desired = sections(prompt);
  const current = getCurrentSystemMessage(messages);
  // Legacy/plain Pi baselines contain append-only content. Replacing it needs
  // a new baseline; ordinary desktop prompts start with named sections instead.
  if (typeof prompt === "string" && contentText(current?.content ?? "")) {
    return initialSystemTranscript(prompt, getCurrentTools(messages), messages);
  }
  const changes: Record<string, string | null> = {};
  for (const name of new Set([...Object.keys(current?.sections ?? {}), ...Object.keys(desired)])) {
    if (typeof prompt !== "string" && !name.startsWith(PREFIX)) continue;
    const next = desired[name] ?? null;
    if ((current?.sections?.[name] ?? null) !== next) changes[name] = next;
  }
  return Object.keys(changes).length ? [...messages, {
    role: "system", content: "", sections: changes, timestamp: timestamp(messages),
  }] : messages;
}

export function syncTranscriptTools(messages: AgentMessage[], tools: readonly Tool[]): AgentMessage[] {
  const changes = getToolStateChanges(getCurrentTools(messages), tools);
  return changes.toolsAdded.length || changes.toolsRemoved.length ? [...messages, {
    role: "system", content: "", ...changes, timestamp: timestamp(messages),
  }] : messages;
}

function anchorKey(message: AgentMessage): string | undefined {
  if (!Number.isFinite(message.timestamp) || message.timestamp <= 0) return undefined;
  return JSON.stringify([message.role, message.timestamp,
    message.role === "toolResult" ? message.toolCallId : null]);
}

/** Reinsert only systems owned by the live state, never systems from imported history.
 * Unique semantic anchors handle request reduction cloning conversation objects.
 * Ambiguous/reordered history folds conservatively rather than inventing chronology. */
export function rebuildSystemTranscript(previous: readonly AgentMessage[], history: AgentMessage[], tools: readonly Tool[]): AgentMessage[] {
  const conversation = history.filter(message => message.role !== "system");
  const positions = new Map(conversation.map((message, index) => [message, index]));
  const keyed = new Map<string, number | null>();
  const counts = new Map<string, number>();
  conversation.forEach((message, index) => {
    const key = anchorKey(message);
    if (key) keyed.set(key, keyed.has(key) ? null : index);
  });
  for (const message of previous) {
    const key = anchorKey(message);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const anchors = previous.map(message => {
    if (message.role === "system") return undefined;
    const exact = positions.get(message);
    if (exact !== undefined) return exact;
    const key = anchorKey(message), position = key ? keyed.get(key) : undefined;
    if (!key || counts.get(key) !== 1 || position == null) return undefined;
    const candidate = conversation[position];
    // User/custom content is not reduced. Do not identify edited inputs as old turns.
    if (message.role !== "assistant" && message.role !== "toolResult" && !isDeepStrictEqual(message, candidate)) return undefined;
    return position;
  });
  const found = anchors.filter((value): value is number => value !== undefined);
  if (!found.length || found.some((value, index) => index > 0 && value <= found[index - 1])) {
    return checkpointSystemTranscript(previous, conversation, tools);
  }
  const buckets = new Map<number, SystemMessage[]>();
  let preceding: number | undefined;
  const following: (number | undefined)[] = new Array(previous.length);
  let next: number | undefined;
  for (let i = previous.length - 1; i >= 0; i--) {
    following[i] = next;
    if (anchors[i] !== undefined) next = anchors[i];
  }
  previous.forEach((message, index) => {
    if (message.role !== "system") { if (anchors[index] !== undefined) preceding = anchors[index]; return; }
    const position = index === 0 ? 0 : following[index] ?? (preceding === undefined ? 0 : preceding + 1);
    buckets.set(position, [...(buckets.get(position) ?? []), message]);
  });
  const result: AgentMessage[] = [];
  for (let i = 0; i <= conversation.length; i++) {
    result.push(...(buckets.get(i) ?? []));
    if (i < conversation.length) result.push(conversation[i]);
  }
  return syncTranscriptTools(result, tools);
}
