import type { AgentStatus, ContextCompactionMark, SessionSummary, UiMessage } from "@asterdesk/shared";

// Display-only cache. Never restores turn state or drives compaction/scheduling.
const STORAGE_KEY = "asterdesk.context-estimates.v2";
const MAX_ENTRIES = 64;
export type ContextEstimate = Pick<AgentStatus, "contextTokens" | "contextWindow" | "contextGeneration" | "contextUsageState" | "contextDisplayTokens"> & { isRunning: false };
export type SnapshotIdentity = { sessionId: string; fingerprint: string; generation: number; modelId?: string };
type StoredEstimate = { fingerprint: string; generation: number; tokens: number; window: number; savedAt: number;
  usageState?: AgentStatus["contextUsageState"]; displayTokens?: number };
type StoragePort = Pick<Storage, "getItem" | "setItem">;

export function contextSnapshotIdentity(
  session: SessionSummary | undefined,
  messages: readonly UiMessage[],
  checkpoint: ContextCompactionMark | undefined,
  configuredWindow: number,
): SnapshotIdentity | undefined {
  const tail = messages.findLast((message) => !message.parentToolCallId);
  if (!session || !session.updatedAt || !session.modelId || !session.providerId || !tail || tail.role !== "assistant" || !["complete", "error", "aborted"].includes(tail.status ?? "")) return undefined;
  return {
    sessionId: session.id,
    modelId: session.modelId,
    generation: checkpoint?.generation ?? 0,
    // No transcript content is stored. Prepending older pages cannot change this
    // identity; edits, regenerate, model changes and new checkpoints must change it.
    fingerprint: JSON.stringify([session.updatedAt, session.messageCount,
      session.providerId, session.modelId, session.thinkingLevel, configuredWindow,
      tail.id, tail.createdAt, tail.status, checkpoint?.id ?? null, checkpoint?.generation ?? 0]),
  };
}

// Parent projection continuity: only an unchanged suffix through the old tail
// may survive prefix pagination/retirement with explicit pagination evidence.
export function contextParentTailAnchor(previous: readonly string[], next: readonly string[], maxRetiredParents = 0): number | undefined {
  // An authoritative empty-history estimate has no old tail to invalidate.
  if (!previous.length) return -1;
  if (!next.length) return undefined;
  const previousSet = new Set(previous);
  const nextStart = next.findIndex(id => previousSet.has(id));
  if (nextStart < 0) return undefined;
  const previousStart = previous.indexOf(next[nextStart]!);
  if (previousStart > 0 && nextStart > 0) return undefined;
  if (previousStart > maxRetiredParents) return undefined;
  const overlap = previous.slice(previousStart);
  if (!overlap.every((id, index) => next[nextStart + index] === id)) return undefined;
  const anchor = nextStart + overlap.length - 1;
  if (next.slice(anchor + 1).some(id => previousSet.has(id))) return undefined;
  return anchor;
}
export function hasContextEstimate(value: Pick<AgentStatus, "contextTokens" | "contextWindow"> | undefined): boolean {
  return typeof value?.contextTokens === "number" && Number.isFinite(value.contextTokens) && value.contextTokens >= 0 &&
    typeof value.contextWindow === "number" && Number.isFinite(value.contextWindow) && value.contextWindow > 0;
}
function storageOrDefault(storage?: StoragePort): StoragePort | undefined {
  // Privacy mode / denied storage must never break the composer.
  try { return storage ?? globalThis.localStorage; } catch { return undefined; }
}
function readEntries(storage: StoragePort): Record<string, StoredEstimate> {
  const value: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, StoredEstimate> : {};
}
export function readContextEstimate(identity: SnapshotIdentity | undefined, storage?: StoragePort): ContextEstimate | undefined {
  if (!identity) return undefined;
  try {
    const port = storageOrDefault(storage);
    if (!port) return undefined;
    const value = readEntries(port)[identity.sessionId];
    if (!value || value.fingerprint !== identity.fingerprint || value.generation !== identity.generation ||
      !Number.isFinite(value.savedAt) || !hasContextEstimate({ contextTokens: value.tokens, contextWindow: value.window })) return undefined;
    const usageState = value.usageState === "actual" || value.usageState === "awaiting" ? value.usageState : "estimated";
    const displayTokens = usageState !== "estimated" && typeof value.displayTokens === "number" &&
      Number.isFinite(value.displayTokens) && value.displayTokens >= 0 ? value.displayTokens : undefined;
    return { isRunning: false, contextTokens: value.tokens, contextWindow: value.window, contextGeneration: value.generation,
      contextUsageState: usageState, contextDisplayTokens: displayTokens };
  } catch { return undefined; }
}
export function writeContextEstimate(identity: SnapshotIdentity | undefined, status: AgentStatus | undefined, storage?: StoragePort): void {
  if (!identity || !status || status.sessionId !== identity.sessionId || status.isRunning || status.currentTurnId ||
    !hasContextEstimate(status) || (identity.modelId && status.modelId !== identity.modelId) || status.contextGeneration !== identity.generation) return;
  try {
    const port = storageOrDefault(storage);
    if (!port) return;
    let entries: Record<string, StoredEstimate>;
    try { entries = readEntries(port); } catch { entries = {}; }
    const value: StoredEstimate = { fingerprint: identity.fingerprint, generation: identity.generation,
      tokens: status.contextTokens!, window: status.contextWindow!, savedAt: Date.now(),
      usageState: status.contextUsageState ?? "estimated", displayTokens: status.contextDisplayTokens };
    const previous = entries[identity.sessionId];
    // A cold reader can reconstruct the new budget without knowing the old
    // confirmation. Preserve only an exact-identity awaiting display, not images.
    if (value.usageState === "awaiting" && value.displayTokens === undefined &&
      previous?.usageState === "awaiting" && previous.fingerprint === value.fingerprint &&
      previous.generation === value.generation && previous.window === value.window) {
      value.displayTokens = previous.displayTokens;
    }
    if (previous?.fingerprint === value.fingerprint && previous.generation === value.generation &&
      previous.tokens === value.tokens && previous.window === value.window &&
      previous.usageState === value.usageState && previous.displayTokens === value.displayTokens) return;
    entries[identity.sessionId] = value;
    const bounded = Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry && Number.isFinite(entry.savedAt))
      .sort((a, b) => b[1].savedAt - a[1].savedAt).slice(0, MAX_ENTRIES));
    port.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch { /* Display-only persistence cannot fail an agent turn. */ }
}
