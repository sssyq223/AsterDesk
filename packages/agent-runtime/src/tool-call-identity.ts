import { randomUUID } from "node:crypto";
import type { AssistantMessage, AssistantMessageEvent, ToolCall } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";

export const wireToolCallId = (id: string): string => id.split("|", 1)[0]!;

/** Tool arguments must be JSON objects; pi owns tool-specific schema validation. */
export function toolCallKey(call: ToolCall): string | undefined {
  if (typeof call.id !== "string" || !wireToolCallId(call.id).trim() ||
      typeof call.name !== "string" || !call.name.trim() || !isRecord(call.arguments) || Array.isArray(call.arguments)) return undefined;
  let nodes = 0;
  const active = new Set<object>();
  const canonical = (value: unknown, depth: number): unknown => {
    if (++nodes > 16_384 || depth > 32) throw new Error("Tool arguments exceed JSON limits");
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "object" || !value || active.has(value)) throw new Error("Invalid tool JSON");
    active.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error("Invalid tool object");
      const out: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(value).sort()) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property || !("value" in property)) throw new Error("Invalid tool property");
        out[key] = canonical(property.value, depth + 1);
      }
      return out;
    } finally { active.delete(value); }
  };
  try { return JSON.stringify([wireToolCallId(call.id), call.name, canonical(call.arguments, 0), call.namespace, call.thoughtSignature]); }
  catch { return undefined; }
}

/** One owner per session, shared by the parent and its children (including fallback). */
export class ToolCallIdentity {
  private readonly used = new Set<string>();

  reserve(history: readonly unknown[]): void {
    for (const message of history) {
      if (!isRecord(message)) continue;
      if (typeof message.toolCallId === "string") this.used.add(wireToolCallId(message.toolCallId));
      const content = Array.isArray(message.content) ? message.content
        : isRecord(message.providerReplay) && Array.isArray(message.providerReplay.content) ? message.providerReplay.content : [];
      for (const block of content) {
        if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string") this.used.add(wireToolCallId(block.id));
      }
    }
  }

  claim(original: string): string {
    const wire = wireToolCallId(original);
    if (!this.used.has(wire)) { this.used.add(wire); return original; }
    let id: string;
    do { id = `call_${randomUUID().replaceAll("-", "")}`; } while (this.used.has(id));
    this.used.add(id);
    // A renamed execution is not the provider's original Responses item.
    return id;
  }
}

// Never let provider-authored text impersonate a runtime rejection.
const rejectedOnly = new WeakSet<AssistantMessage>();
export function rejectedAllToolCalls(message: AssistantMessage): boolean {
  return rejectedOnly.has(message);
}

/** Slots are response-local, not an id+arguments execution cache. Never mutate provider snapshots. */
export function createToolResponseNormalizer(identity: ToolCallIdentity) {
  const slots = new Map<number, { wire: string; id: string; remapped: boolean }>();
  // Completions repairs incomplete JSON while streaming, then discards the raw
  // buffer before toolcall_end. Keep event-owned bytes, not mutable snapshots.
  const rawArguments = new Map<number, string>();
  const completed = new Set<number>();
  const validRawArguments = (index: number, block: ToolCall, key: string): boolean => {
    const raw = rawArguments.get(index);
    if (raw === undefined) return true;
    try { return toolCallKey({ ...block, arguments: JSON.parse(raw) }) === key; }
    catch { return false; }
  };
  let terminal: AssistantMessage | undefined;
  const normalize = (message: AssistantMessage, final: boolean): { message: AssistantMessage; indices: Map<number, number> } => {
    const indices = new Map<number, number>();
    if (final && terminal) return { message: terminal, indices };
    const seen = new Set<string>();
    const content: AssistantMessage["content"] = [];
    let malformed = 0;
    for (const [index, block] of message.content.entries()) {
      if (!block || block.type !== "toolCall") { indices.set(index, content.length); content.push(block); continue; }
      const key = toolCallKey(block);
      // Partial arguments may be incomplete, but repaired/fabricated objects
      // must not become executable calls or suppress a valid sibling.
      if ((final || completed.has(index)) && (!key || !validRawArguments(index, block, key))) {
        if (final) malformed++;
        continue;
      }
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      if (typeof block.id !== "string" || !wireToolCallId(block.id).trim()) continue;
      let slot = slots.get(index);
      if (!slot) {
        const id = identity.claim(block.id);
        slot = { wire: wireToolCallId(block.id), id, remapped: id !== block.id };
        slots.set(index, slot);
      }
      // Responses may append the item id at toolcall_end. Preserve that real
      // item only for an untouched execution, never on a remapped call_id.
      const id = !slot.remapped && wireToolCallId(block.id) === slot.wire ? block.id : slot.id;
      indices.set(index, content.length);
      content.push({ ...block, id });
    }
    if (malformed) content.push({ type: "text", text: `[Malformed tool call: ${malformed} invalid call(s) were not executed. Re-issue with a non-empty id/name and JSON object arguments.]` });
    const normalized = { ...message, content };
    if (malformed && !content.some(block => block.type === "toolCall")) rejectedOnly.add(normalized);
    if (final) terminal = normalized;
    return { message: normalized, indices };
  };
  return {
    message: (message: AssistantMessage) => normalize(message, true).message,
    event: (event: AssistantMessageEvent): AssistantMessageEvent | undefined => {
      if (event.type === "done") return { ...event, message: normalize(event.message, true).message };
      if (event.type === "error") return { ...event, error: normalize(event.error, true).message };
      if (event.partial.api === "openai-completions") {
        if (event.type === "toolcall_start" && !rawArguments.has(event.contentIndex)) rawArguments.set(event.contentIndex, "");
        if (event.type === "toolcall_delta") rawArguments.set(event.contentIndex, (rawArguments.get(event.contentIndex) ?? "") + event.delta);
      }
      if (event.type === "toolcall_end") completed.add(event.contentIndex);
      const { message: partial, indices } = normalize(event.partial, false);
      if (!("contentIndex" in event)) return { ...event, partial };
      const contentIndex = indices.get(event.contentIndex);
      if (contentIndex === undefined) return undefined;
      if (event.type === "toolcall_end") {
        const toolCall = partial.content[contentIndex];
        return toolCall?.type === "toolCall" ? { ...event, partial, contentIndex, toolCall } : undefined;
      }
      return { ...event, partial, contentIndex };
    },
  };
}
