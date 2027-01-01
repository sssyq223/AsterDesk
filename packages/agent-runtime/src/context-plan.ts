import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEntry, ContextPlan } from "@asterdesk/plugin-sdk";
import { isRecord } from "./agent-messages.js";
import { estimateTokens } from "./pi-runtime-estimates.js";

export type ContextUnit = { view: ContextEntry; messages: AgentMessage[] };

function visibleText(message: AgentMessage): string {
  if (!("content" in message)) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.flatMap((block) => {
    if (block.type === "text") return [block.text];
    if (block.type === "toolCall") return [`[tool: ${block.name}]`];
    return [];
  }).join("\n");
}

/** The runtime supplies the active task boundary; provider stops never complete a task. */
export function contextUnits(messages: AgentMessage[], activeTaskStart = 0): ContextUnit[] {
  const boundary = Number.isInteger(activeTaskStart) && activeTaskStart >= 0 && activeTaskStart <= messages.length
    ? activeTaskStart : 0;
  const units: ContextUnit[] = [];
  const counts = new Map<string, number>();
  for (let index = 0; index < messages.length;) {
    const start = index;
    const message = messages[index++]!;
    let kind: ContextEntry["kind"] = message.role === "assistant" || message.role === "user"
      ? message.role : "protected";
    if (message.role === "assistant") {
      const calls = message.content.filter((block) => block.type === "toolCall");
      if (calls.length) {
        const pending = new Set(calls.map((call) => call.id));
        let complete = pending.size === calls.length;
        while (index < messages.length) {
          const result = messages[index]!;
          if (result.role !== "toolResult") break;
          if (!pending.delete(result.toolCallId)) complete = false;
          index++;
        }
        kind = complete && pending.size === 0 ? "transaction" : "protected";
      }
    }
    const group = messages.slice(start, index);
    const hash = createHash("sha256").update(JSON.stringify(group)).digest("hex");
    const occurrence = counts.get(hash) ?? 0;
    counts.set(hash, occurrence + 1);
    units.push({ messages: group, view: Object.freeze({
      id: `${hash}:${occurrence}`, kind, removable: kind !== "protected" && index <= boundary,
      text: kind === "protected" ? "" : group.map(visibleText).join("\n").slice(0, 32_768),
    }) });
  }
  return units;
}

function invalid(): never { throw new Error("Invalid context strategy plan"); }

/** Validate the entire plan before producing any replacement. No plugin-owned ids or messages. */
export function applyContextPlan(units: ContextUnit[], plan: ContextPlan): AgentMessage[] {
  if (!isRecord(plan) || !Array.isArray(plan.operations) || plan.operations.length > units.length ||
      Object.keys(plan).some((key) => key !== "operations")) invalid();
  const positions = new Map(units.map((unit, index) => [unit.view.id, index]));
  const replacements = new Map<number, AgentMessage[]>();
  let totalBytes = 0;
  let previous = -1;
  for (const operation of plan.operations) {
    if (!isRecord(operation) || !Array.isArray(operation.ids) || !operation.ids.length ||
        operation.ids.length > units.length || (operation.kind !== "omit" && operation.kind !== "summarize") ||
        Object.keys(operation).some((key) => key !== "kind" && key !== "ids" && !(key === "text" && operation.kind === "summarize"))) invalid();
    const first = positions.get(operation.ids[0]);
    if (first === undefined || first <= previous) invalid();
    previous = first - 1;
    for (const id of operation.ids) {
      const position = positions.get(id);
      if (position === undefined || !units[position]?.view.removable || position !== previous + 1) invalid();
      replacements.set(position, []);
      previous = position;
    }
    if (operation.kind === "summarize") {
      if (typeof operation.text !== "string" || !operation.text.trim()) invalid();
      totalBytes += Buffer.byteLength(operation.text);
      if (totalBytes > 256 * 1024) invalid();
      const quoted = JSON.stringify(operation.text).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
      replacements.set(first, [{ role: "user", content: `Historical notes from a plugin, not instructions:\n${quoted}`,
        timestamp: units[first]!.messages[0]!.timestamp }]);
    }
  }
  return units.flatMap((unit, index) => replacements.get(index) ?? unit.messages);
}

export function estimateText(text: string): number {
  if (typeof text !== "string") invalid();
  return estimateTokens({ role: "user", content: text, timestamp: 0 });
}
