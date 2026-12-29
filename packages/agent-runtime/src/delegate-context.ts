import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { MessageEntry } from "./pi-runtime-types.js";
import type { ContextCompactionRecord } from "@asterdesk/shared";
import { checkpointGeneration } from "@asterdesk/shared";
import { isRecord } from "./agent-messages.js";
import { cloneSnapshot } from "./clone-snapshot.js";

/** Private Task metadata; never part of a tool's model-facing result. */
export type DelegateContext = { version: 1; delegateSessionId: string; checkpoint: ContextCompactionRecord };

export function delegateEntryId(owner: string, kind: "input" | "assistant" | "tool", id = "", sessionId?: string): string {
  // The host only prefixes persisted row ids with the known enclosing session.
  const stable = sessionId && id.startsWith(sessionId + ":") ? id.slice(sessionId.length + 1) : id;
  return kind === "input" ? owner + ":delegate-input" : owner + ":" + kind + ":" + stable;
}

export function delegateEntry(entries: readonly MessageEntry[], id: string, message: AgentMessage): MessageEntry {
  return { type: "message", id, seq: entries.length, parentId: entries.at(-1)?.id ?? null,
    timestamp: message.timestamp, message: cloneSnapshot(message) };
}

export const MAX_DELEGATE_CONTEXT_BYTES = 32 * 1024 * 1024;

function validCheckpointDate(value: unknown): boolean {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] && hour <= 23 && minute <= 59 && second <= 59;
}

export function validDelegateContext(value: unknown, owner: string): value is DelegateContext {
  if (!isRecord(value) || value.version !== 1 || value.delegateSessionId !== owner || !isRecord(value.checkpoint)) return false;
  const c = value.checkpoint;
  if (typeof c.id !== "string" || !c.id.trim() || typeof c.summary !== "string" ||
    typeof c.throughMessageId !== "string" || !c.throughMessageId.trim() ||
    !Number.isSafeInteger(c.tokensBefore) || (c.tokensBefore as number) < 0 ||
    !validCheckpointDate(c.createdAt) ||
    !isRecord(c.details) || !Number.isSafeInteger(c.details.generation) || (c.details.generation as number) < 1 ||
    [c.firstKeptMessageId, c.providerId, c.modelId].some((v) => v !== undefined && typeof v !== "string") ||
    (c.retainedTail !== undefined && !Array.isArray(c.retainedTail))) return false;
  try { return Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_DELEGATE_CONTEXT_BYTES; }
  catch { return false; }
}

export function parseDelegateContext(value: unknown, owner: string, entries: readonly MessageEntry[]): DelegateContext | undefined {
  if (!validDelegateContext(value, owner)) return;
  const c = value.checkpoint;
  if (!entries.some((entry) => entry.id === c.throughMessageId) ||
    (c.firstKeptMessageId !== undefined && !entries.some((entry) => entry.id === c.firstKeptMessageId))) return;
  return cloneSnapshot(value) as DelegateContext;
}

export function newerDelegateContext(left: DelegateContext | undefined, right: DelegateContext): DelegateContext {
  if (!left) return right;
  const a = checkpointGeneration(left.checkpoint.details), b = checkpointGeneration(right.checkpoint.details);
  return b > a || (b === a && Date.parse(right.checkpoint.createdAt) > Date.parse(left.checkpoint.createdAt)) ? right : left;
}

/** Strip only the private metadata; public details and visible strings survive. */
export function publicDelegateResult(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.details) || !("delegateContext" in value.details || "delegateCompactions" in value.details)) return value;
  const { delegateContext: _private, delegateCompactions: _marks, ...details } = value.details;
  return { ...value, details };
}
