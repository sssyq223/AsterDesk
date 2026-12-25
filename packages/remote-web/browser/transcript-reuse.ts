import type { HistoryTurn } from "./history";

export type TranscriptMessage = { id: string; role: string; turnId?: string; displayTruncated?: boolean; text?: string; status?: string; error?: unknown; createdAt?: string; parentToolCallId?: string; toolCallId?: string; modelId?: string; providerId?: string; toolName?: string; toolArgs?: unknown; toolResult?: unknown; toolStatus?: string; isError?: boolean; thinking?: string; attachments?: { name?: string; id?: string; kind?: string; mimeType?: string; ref?: string }[]; sessionMessage?: { sourceSessionId: string; sourceTitle?: string } };
export type TranscriptGroup = { turnId?: string; request: TranscriptMessage | null; responses: TranscriptMessage[]; history?: HistoryTurn<TranscriptMessage>; metrics: { steps: number; durationMs: number } };

/**
 * Never compare against a live message reference: streaming mutates those objects.
 * Capture enumerable transport fields, retaining unchanged immutable branches.
 * Nested JSON payloads are captured too, including late tool/attachment metadata.
 */
export function snapshotTranscriptValue<T>(value: T, previous?: T): T {
 if (value === null || typeof value !== "object") return value;
 const array = Array.isArray(value);
 // Transport data is JSON. Preserve opaque values (e.g. an Error) by identity.
 if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
 const before = previous !== null && typeof previous === "object" && Array.isArray(previous) === array &&
  (array || Object.getPrototypeOf(previous) === Object.prototype || Object.getPrototypeOf(previous) === null) ? previous : undefined;
 const source = value as Record<string, unknown>;
 const prior = before as Record<string, unknown> | undefined;
 const keys = Object.keys(source);
 const copy = (): Record<string, unknown> => array
  ? [...((before as unknown[] | undefined) ?? [])] as unknown as Record<string, unknown>
  : { ...prior };
 let next = !prior || keys.length !== Object.keys(prior).length || (array && source.length !== prior.length) ? copy() : undefined;
 for (const key of keys) {
  const item = snapshotTranscriptValue(source[key], prior?.[key]);
  if (!prior || !Object.hasOwn(prior, key) || !Object.is(item, prior[key])) next ??= copy();
  if (next) Object.defineProperty(next, key, { value: item, enumerable: true, writable: true, configurable: true });
 }
 if (!next) return previous!;
 for (const key of Object.keys(next)) if (!Object.hasOwn(source, key)) delete next[key];
 if (array) next.length = source.length;
 return Object.freeze(next) as T;
}

export function transcriptGroupKey(group: TranscriptGroup): string {
 return group.turnId || group.request?.id || group.responses[0]?.id || "empty";
}

/** One cache per mounted root; a session change also discards disclosure state. */
export function createTranscriptGroupSnapshots() {
 let session: string | undefined;
 let previous = new Map<string, TranscriptGroup>();
 return (groups: TranscriptGroup[], sessionKey?: string): TranscriptGroup[] => {
  // Legacy callers without a session identity remain correct but do not reuse.
  if (sessionKey === undefined || session !== sessionKey) previous.clear();
  session = sessionKey;
  const next = new Map<string, TranscriptGroup>();
  const snapshots = groups.map(group => {
   const key = transcriptGroupKey(group);
   const snapshot = snapshotTranscriptValue(group, previous.get(key));
   next.set(key, snapshot);
   return snapshot;
  });
  previous = sessionKey === undefined ? new Map() : next;
  return snapshots;
 };
}

/** Page status affects only the disclosure of a turn with a missing prefix. */
export function sameTranscriptTurnProps<P extends { groups: TranscriptGroup[]; turnState: object }>(
 before: { group: TranscriptGroup; latest: boolean; props: P },
 after: { group: TranscriptGroup; latest: boolean; props: P },
): boolean {
 if (before.group !== after.group || before.latest !== after.latest) return false;
 if (after.latest && before.props.turnState !== after.props.turnState) return false;
 const keys = Object.keys(before.props) as (keyof P)[];
 if (keys.length !== Object.keys(after.props).length) return false;
 return keys.every(key => {
  if (key === "groups" || key === "turnState" || key === "historyLoadError") return true;
  if ((key === "loadingHistory" || key === "hasMoreHistory") && !after.group.history?.partialBefore) return true;
  return Object.is(before.props[key], after.props[key]);
 });
}
