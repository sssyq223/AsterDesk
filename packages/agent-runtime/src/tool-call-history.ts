import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, SystemMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { toolCallKey, wireToolCallId } from "./tool-call-identity.js";

type Occurrence = { call: ToolCall; result?: ToolResultMessage };
type Batch = { assistant: AssistantMessage; calls: Occurrence[]; tail: (ToolResultMessage | SystemMessage)[]; repaired: boolean };

/** Only a contiguous open batch can own a result. Never use a global id -> result map. */
export function repairToolCallHistory(messages: AgentMessage[]): AgentMessage[] {
  const normalized: AgentMessage[] = [];
  const reserved = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") for (const block of message.content) {
      if (block?.type === "toolCall" && typeof block.id === "string") reserved.add(wireToolCallId(block.id));
    }
  }
  const used = new Set<string>();
  let serial = 0;
  const claim = (id: string) => {
    const wire = wireToolCallId(id);
    if (!used.has(wire)) { used.add(wire); return id; }
    let next: string;
    do { next = `call_history_${++serial}`; } while (reserved.has(next) || used.has(next));
    used.add(next);
    return next;
  };
  let pending: Batch | undefined;
  const flush = () => {
    if (!pending) return;
    const { assistant, calls } = pending;
    const complete = calls.filter((entry) => entry.result);
    const repaired = pending.repaired || complete.length !== calls.length;
    const ids = new Map<ToolCall, string>();
    for (const entry of complete) ids.set(entry.call, claim(entry.call.id));
    const emitted = new Set<ToolCall>();
    const content = assistant.content.flatMap<AssistantMessage["content"][number]>((block) => {
      if (block?.type !== "toolCall") return [block];
      const id = emitted.has(block) ? undefined : ids.get(block);
      emitted.add(block); // The same object may appear twice in a persisted snapshot.
      return id === undefined ? [] : [{ ...block, id }];
    }).flatMap<AssistantMessage["content"][number]>((block) => {
      if (!repaired) return [block];
      // Structural repairs invalidate replay signatures as a unit. Redacted
      // thinking has no usable content without its opaque signature payload.
      // Id-only remapping retains provider bytes.
      if (block.type === "thinking") {
        if (block.redacted) return [];
        const { thinkingSignature: _signature, ...rest } = block;
        return [rest];
      }
      if (block.type === "text") { const { textSignature: _signature, ...rest } = block; return [rest]; }
      const { thoughtSignature: _signature, ...rest } = block;
      return [rest];
    });
    if (content.length) normalized.push({ ...assistant, content, stopReason: complete.length ? "toolUse" : "stop" });
    for (const result of pending.tail) {
      if (result.role === "system") { normalized.push(result); continue; }
      const entry = complete.find((candidate) => candidate.result === result);
      if (entry) normalized.push({ ...result, toolCallId: ids.get(entry.call)! });
    }
    pending = undefined;
  };
  for (const message of messages) {
    if (message.role === "assistant") {
      const calls: Occurrence[] = [];
      const keys = new Set<string>();
      let repaired = false;
      for (const block of message.content) {
        if (block?.type !== "toolCall") continue;
        const key = toolCallKey(block);
        if (!key || keys.has(key)) { repaired = true; continue; }
        keys.add(key);
        calls.push({ call: block });
      }
      const snapshot = pending && pending.calls.every((entry) => !entry.result) && calls.length > 0 &&
        calls.length === pending.calls.length && calls.every((entry, i) => toolCallKey(entry.call) === toolCallKey(pending!.calls[i]!.call));
      if (!snapshot) flush();
      if (calls.length || message.content.some((block) => block?.type === "toolCall")) pending = {
        assistant: message, calls, tail: snapshot ? pending!.tail : [], repaired,
      };
      else normalized.push(message);
      continue;
    }
    if (message.role === "toolResult") {
      if (!pending || typeof message.toolCallId !== "string") continue;
      const open = pending.calls.filter((entry) => !entry.result && entry.call.name === message.toolName).reverse();
      const id = message.toolCallId;
      const owner = open.find((entry) => entry.call.id === id) ??
        open.find((entry) => wireToolCallId(entry.call.id) === wireToolCallId(id)) ??
        // Compatibility with old transcripts that stored only the Responses item id.
        open.find((entry) => entry.call.id.split("|").includes(id) || id.split("|").includes(entry.call.id));
      if (owner) { owner.result = message; pending.tail.push(message); }
      continue;
    }
    // System deltas do not close an assistant tool batch. Preserve their
    // chronological position while validating the surrounding call/result pair.
    if (message.role === "system" && pending) { pending.tail.push(message); continue; }
    flush();
    normalized.push(message);
  }
  flush();
  return normalized;
}
