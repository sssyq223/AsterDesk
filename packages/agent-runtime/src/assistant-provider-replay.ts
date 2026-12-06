/** Durable provider content, separate from the transcript's display projection. */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { hostedSearchReplayBlocks, type AssistantProviderReplay, type UiMessage } from "@asterdesk/shared";
import { assistantContent, isRecord } from "./agent-messages.js";

export const MAX_PROVIDER_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 16_384;

type ReplayIdentity = { providerId: string; api: string; model: string };
type ToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Bound traversal before serialization, and detach all data from the source. */
function boundedJson(value: unknown, captureContent = false): Json | undefined {
  let nodes = 0;
  let bytes = 0;
  const active = new Set<object>();
  const visit = (item: unknown, depth: number): Json => {
    if (++nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) throw new Error("JSON limit");
    if (typeof item === "string") {
      bytes += Buffer.byteLength(item, "utf8");
      if (bytes > MAX_PROVIDER_REPLAY_BYTES) throw new Error("JSON limit");
      return item;
    }
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || !item || active.has(item)) throw new Error("Invalid JSON");
    active.add(item);
    try {
      if (Array.isArray(item)) {
        if (item.length > MAX_JSON_NODES) throw new Error("JSON limit");
        const result: Json[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor || !("value" in descriptor)) throw new Error("Invalid JSON array");
          result.push(visit(descriptor.value, depth + 1));
        }
        return result;
      }
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new Error("Invalid JSON object");
      }
      const result: { [key: string]: Json } = Object.create(null);
      // On capture only, select durable block fields before traversing or sizing.
      // Never inspect scratch values (including accessors and cyclic buffers).
      const projectedBlock = captureContent && depth === 1;
      const keys = projectedBlock
        ? blockFields({ type: Object.getOwnPropertyDescriptor(item, "type")?.value })
        : Object.keys(item);
      for (const key of keys) {
        visit(key, depth + 1);
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor && projectedBlock) continue;
        if (!descriptor || !("value" in descriptor)) throw new Error("Invalid JSON property");
        // Optional pi fields often exist with an undefined value before persistence.
        if (descriptor.value !== undefined) result[key] = visit(descriptor.value, depth + 1);
      }
      return result;
    } finally {
      active.delete(item);
    }
  };
  try {
    const copy = visit(value, 0);
    return Buffer.byteLength(JSON.stringify(copy), "utf8") <= MAX_PROVIDER_REPLAY_BYTES ? copy : undefined;
  } catch {
    return undefined;
  }
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}
function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function blockFields(block: Record<string, unknown>): string[] {
  switch (block.type) {
    case "text": return ["type", "text", "textSignature"];
    case "thinking": return ["type", "thinking", "thinkingSignature", "redacted"];
    case "toolCall": return ["type", "id", "name", "arguments", "thoughtSignature", "namespace"];
    case "hostedSearch": return ["type", "phase", "blockId", "name", "input", "status", "isError", "wire"];
    default: return [];
  }
}
function validReasoningSignature(signature: unknown, api: string): boolean {
  if (signature === undefined || (api !== "openai-responses" && api !== "openai-codex-responses")) return true;
  if (typeof signature !== "string") return false;
  try {
    // Responses converters JSON.parse this field and insert it as a wire item.
    // Validate the hidden JSON too, but retain the original signed string.
    const item = boundedJson(JSON.parse(signature));
    return isRecord(item) && item.type === "reasoning";
  } catch {
    return false;
  }
}
function validBlock(block: unknown, api: string): boolean {
  if (!isRecord(block)) return false;
  const fields = blockFields(block);
  if (!fields.length || Object.keys(block).some((key) => !fields.includes(key))) return false;
  switch (block.type) {
    case "text":
      return typeof block.text === "string" && optionalString(block.textSignature);
    case "thinking":
      return typeof block.thinking === "string" && optionalString(block.thinkingSignature) &&
        validReasoningSignature(block.thinkingSignature, api) &&
        (block.redacted === undefined || typeof block.redacted === "boolean");
    case "toolCall":
      return nonEmpty(block.id) && nonEmpty(block.name) && isRecord(block.arguments) &&
        optionalString(block.thoughtSignature) && optionalString(block.namespace);
    case "hostedSearch":
      // Preserve the existing adapter wire blocks, not a lossy display summary.
      return nonEmpty(block.phase) && optionalString(block.blockId) && optionalString(block.name) &&
        optionalString(block.status) && (block.isError === undefined || typeof block.isError === "boolean") &&
        (block.wire === undefined || isRecord(block.wire));
    default:
      return false;
  }
}

function parseReplay(value: unknown): AssistantProviderReplay | undefined {
  const copy = boundedJson(value);
  if (!isRecord(copy) || Object.keys(copy).some((key) => !["version", "providerId", "api", "model", "content"].includes(key)) ||
    copy.version !== 1 || !nonEmpty(copy.providerId) || !nonEmpty(copy.api) ||
    !nonEmpty(copy.model) || !Array.isArray(copy.content) || !copy.content.length) return;
  const api = copy.api;
  if (!copy.content.every((block) => validBlock(block, api))) return;
  return copy as AssistantProviderReplay;
}

/** Capture actual provider identity and signatures, never synthesize either. */
export function captureAssistantProviderReplay(
  message: AssistantMessage,
  display?: Pick<UiMessage, "content" | "thinking">,
): AssistantProviderReplay | undefined {
  if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "deferred") return;
  const content = boundedJson(message.content, true);
  if (!Array.isArray(content)) return;
  const replay = parseReplay({ version: 1, providerId: message.provider, api: message.api,
    model: message.model, content });
  if (!replay) return;
  const flattened = assistantContent(replay.content);
  if (display && (display.content !== flattened.text || (display.thinking ?? "") !== flattened.thinking)) return;
  let previousRank = -1;
  let thinking = 0;
  let text = 0;
  let required = false;
  for (const block of replay.content) {
    const rank = block.type === "thinking" ? 0 : block.type === "text" ? 1 : 2;
    if (rank < previousRank) required = true;
    previousRank = rank;
    if (block.type === "thinking") {
      if (++thinking > 1 || block.thinkingSignature || block.redacted) required = true;
    } else if (block.type === "text") {
      if (++text > 1 || block.textSignature) required = true;
    } else if (block.type === "hostedSearch" || block.thoughtSignature || block.namespace) required = true;
  }
  return required ? replay : undefined;
}

/** Object-key order is not part of JSON tool arguments; array order is. */
function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => equalJson(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) =>
    Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

/** Unknown legacy identities remain compatible; known fields must all agree. */
export function canRestoreLegacyHostedSearch(row: UiMessage, identity: ReplayIdentity): boolean {
  return (row.providerId === undefined || row.providerId === identity.providerId) &&
    (row.modelId === undefined || row.modelId === identity.model) &&
    (row.providerReplay?.providerId === undefined || row.providerReplay.providerId === identity.providerId) &&
    (row.providerReplay?.model === undefined || row.providerReplay.model === identity.model) &&
    (row.providerReplay?.api === undefined || row.providerReplay.api === identity.api);
}

/**
 * Apply only after transcript tool rows have been joined to their assistant.
 * Any mismatch rejects the whole replay, including signatures on tool calls.
 */
export function restoreAssistantProviderReplay(
  row: UiMessage,
  identity: ReplayIdentity,
  calls: readonly ToolCall[],
): AssistantMessage["content"] | undefined {
  if (row.role !== "assistant" || row.status === "error" || row.status === "aborted" ||
    row.isError || row.error) return;
  const replay = parseReplay(row.providerReplay);
  if (!replay || replay.providerId !== identity.providerId || replay.api !== identity.api || replay.model !== identity.model ||
    (row.providerId !== undefined && row.providerId !== replay.providerId) ||
    (row.modelId !== undefined && row.modelId !== replay.model)) return;
  const display = assistantContent(replay.content);
  if (display.text !== row.content || display.thinking !== (row.thinking ?? "")) return;
  const replayCalls = replay.content.filter((block) => block.type === "toolCall");
  const safeCalls = boundedJson(calls);
  if (!Array.isArray(safeCalls) || replayCalls.length !== safeCalls.length) return;
  const ids = new Set<string>();
  for (const call of replayCalls) {
    if (ids.has(call.id)) return;
    ids.add(call.id);
    const matching = safeCalls.filter((candidate) => isRecord(candidate) && candidate.id === call.id);
    if (matching.length !== 1 || !isRecord(matching[0]) || matching[0].name !== call.name ||
      (matching[0].namespace !== undefined && matching[0].namespace !== call.namespace) ||
      !equalJson(matching[0].arguments, call.arguments)) return;
  }
  if (row.hostedSearch?.replay !== undefined) {
    const search = boundedJson(row.hostedSearch.replay);
    if (!search || !equalJson(hostedSearchReplayBlocks(search), hostedSearchReplayBlocks(replay.content))) return;
  }
  // pi's public union omits the hosted-search blocks already supported at runtime.
  return replay.content as AssistantMessage["content"];
}
