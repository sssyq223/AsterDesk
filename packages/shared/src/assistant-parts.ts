/** Provider-independent display positions. Never expose native signatures or wire data. */
import { hostedSearchRoundPositions, hostedSearchRounds } from "./native-web-search.js";
import type { AssistantMessagePart, UiMessage } from "./types.js";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Capture each semantic block, including empty streaming slots, without copying text. */
export function captureAssistantParts(content: unknown): AssistantMessagePart[] | undefined {
  if (typeof content === "string") return [{ type: "text", start: 0, end: content.length }];
  if (!Array.isArray(content)) return undefined;
  const searches = new Map(hostedSearchRoundPositions(content).map(({ id, index }) => [index, id]));
  const parts: AssistantMessagePart[] = [];
  let text = 0;
  let thinking = 0;
  let hasThinking = false;
  for (let index = 0; index < content.length; index++) {
    const block: unknown = content[index];
    if (!record(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      const end = text + block.text.length;
      parts.push({ type: "text", start: text, end });
      text = end;
    } else if (block.type === "thinking") {
      const value = typeof block.thinking === "string" ? block.thinking
        : typeof block.text === "string" ? block.text : "";
      if (value && hasThinking) thinking += 2;
      const end = thinking + value.length;
      parts.push({ type: "thinking", start: thinking, end });
      thinking = end;
      if (value) hasThinking = true;
    }
    const roundId = searches.get(index);
    if (roundId !== undefined) parts.push({ type: "hostedSearch", roundId });
  }
  return parts;
}

/** Validate all ranges/rounds atomically; never hide text behind stale metadata. */
function validatedParts(message: UiMessage, value: unknown): AssistantMessagePart[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16_384) return undefined;
  const parts: AssistantMessagePart[] = [];
  const rounds = hostedSearchRounds(message.hostedSearch);
  const roundIds = new Set(rounds.map((round) => round.id));
  const seen = new Set<string>();
  let text = 0;
  let thinking = 0;
  const reasoning = message.thinking ?? "";
  for (const part of value) {
    if (!record(part)) return undefined;
    if (part.type === "hostedSearch") {
      if (typeof part.roundId !== "string" || !roundIds.has(part.roundId) || seen.has(part.roundId)) return undefined;
      seen.add(part.roundId);
      parts.push({ type: "hostedSearch", roundId: part.roundId });
      continue;
    }
    if (part.type !== "text" && part.type !== "thinking") return undefined;
    const { start, end } = part;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) || start < 0 || end < start) return undefined;
    if (part.type === "text") {
      if (start !== text || end > message.content.length) return undefined;
      text = end;
    } else {
      if (start !== thinking && !(thinking > 0 && start === thinking + 2 &&
        reasoning.slice(thinking, start) === "\n\n")) return undefined;
      if (end > reasoning.length) return undefined;
      thinking = end;
    }
    parts.push({ type: part.type, start, end });
  }
  return text === message.content.length && thinking === reasoning.length && seen.size === roundIds.size
    ? parts : undefined;
}

/** Old rows can recover order only when replay exactly describes visible text and rounds. */
export function orderedAssistantParts(message: UiMessage): AssistantMessagePart[] | undefined {
  if (message.role !== "assistant") return undefined;
  if (message.assistantParts !== undefined) return validatedParts(message, message.assistantParts);
  const replay = message.providerReplay;
  if (!replay || replay.version !== 1 || !Array.isArray(replay.content)) return undefined;
  let text = "";
  const thinking: string[] = [];
  for (const block of replay.content) {
    if (!record(block)) return undefined;
    if (block.type === "text") {
      if (typeof block.text !== "string") return undefined;
      text += block.text;
    } else if (block.type === "thinking") {
      if (typeof block.thinking !== "string") return undefined;
      if (block.thinking) thinking.push(block.thinking);
    }
  }
  if (text !== message.content || thinking.join("\n\n") !== (message.thinking ?? "")) return undefined;
  return validatedParts(message, captureAssistantParts(replay.content));
}
