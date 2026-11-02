import { createHash } from "node:crypto";
import type { Entry } from "@earendil-works/pi-agent-core";
import type { ContextCompactionRecord } from "@asterdesk/shared";
import { isRecord } from "./agent-messages.js";

type Image = { type: "image"; mimeType: string; data: string };
type Source = { entryId: string; blockIndex: number; ref: string };
const REF = /^context-image:[a-f0-9]{64}$/;

function isImage(value: unknown): value is Image {
  return isRecord(value) && value.type === "image" &&
    typeof value.mimeType === "string" && typeof value.data === "string";
}

/** Hashes address recovery only; they never establish age or ownership. */
export function contextImageRef(image: Image): string {
  return `context-image:${createHash("sha256").update(image.mimeType).update("\0")
    .update(Buffer.from(image.data, "base64")).digest("hex")}`;
}

/** Undefined means an ordinary path. Malformed reserved schemes never reach fs. */
export function resolveContextImage(path: string, entries: readonly Entry[], maxBytes: number): Image | undefined {
  if (!/^\s*context-image(?:\s*:|$)/i.test(path)) return undefined;
  if (!REF.test(path)) throw new Error("Invalid context-image reference; expected context-image:<sha256>.");
  for (const entry of entries) {
    if (entry.type !== "message" || !("content" in entry.message) || !Array.isArray(entry.message.content)) continue;
    for (const block of entry.message.content) {
      if (!isImage(block) || contextImageRef(block) !== path) continue;
      const size = Buffer.byteLength(block.data, "base64");
      if (size > maxBytes) throw new Error(`Image is ${size} bytes; the viewing limit is ${maxBytes} bytes. Resize it first with Bash or Python.`);
      return structuredClone(block);
    }
  }
  throw new Error("Context image not found in this session's original transcript.");
}

function signature(message: Record<string, unknown>): string {
  // Usage is deliberately excluded: context projection clears assistant usage.
  // Durable attachment reconstruction may reorder block/argument properties.
  return JSON.stringify([message.role, message.timestamp, message.toolCallId, message.content],
    (_key, value: unknown) => isRecord(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}

function sources(checkpoint?: ContextCompactionRecord): Source[] {
  const details = checkpoint?.details;
  if (!isRecord(details) || !isRecord(details.imageRetention) || details.imageRetention.version !== 1 ||
      !Array.isArray(details.imageRetention.evictedSources)) return [];
  return details.imageRetention.evictedSources.filter((v): v is Source => isRecord(v) &&
    typeof v.entryId === "string" && Number.isInteger(v.blockIndex) && Number(v.blockIndex) >= 0 &&
    typeof v.ref === "string" && REF.test(v.ref));
}

/**
 * Installation-only, copy-on-write. Original entry order defines user turns;
 * unknown/truncated/ambiguous copies are retained, never guessed from a hash.
 * Previous source tombstones prevent fallback rebuilds from resurrecting images.
 */
export function retainCompactionImages(
  checkpoint: ContextCompactionRecord,
  fullEntries: readonly Entry[],
  throughId = checkpoint.throughMessageId,
  previous?: ContextCompactionRecord,
  activeUserId?: string,
): ContextCompactionRecord {
  const details = isRecord(checkpoint.details) ? checkpoint.details : {};
  const successful = details.summaryRequestMode === "cached_suffix" || details.summaryRequestMode === "text_fallback";
  const inherited = [...sources(previous), ...sources(checkpoint)];
  if (!successful && inherited.length === 0) return checkpoint;
  const boundaries = fullEntries.flatMap((entry, index) => entry.id === throughId ? [index] : []);
  if (boundaries.length !== 1) return checkpoint;
  const boundary = boundaries[0];
  const users = fullEntries.flatMap((entry, index) => entry.type === "message" && entry.message.role === "user" ? [index] : []);
  const protectedStart = users.at(-3) ?? users[0] ?? 0;
  const activeMatches = activeUserId === undefined ? users.slice(-1) : users.filter(index => fullEntries[index].id === activeUserId);
  // If an explicitly supplied active identity cannot be resolved uniquely, fail closed.
  const activeStart = activeMatches.length === 1 ? activeMatches[0] : 0;
  const signatures = new Map<string, number[]>();
  const idCounts = new Map<string, number>();
  const owner: Array<number | undefined> = [];
  let user: number | undefined;
  fullEntries.forEach((entry, index) => {
    idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1);
    if (entry.type !== "message") return;
    if (entry.message.role === "user") user = index;
    owner[index] = user;
    const key = signature(entry.message as unknown as Record<string, unknown>);
    signatures.set(key, [...(signatures.get(key) ?? []), index]);
  });
  const evicted = new Map(inherited.map(source => [JSON.stringify([source.entryId, source.blockIndex]), source]));
  let retainedCount = 0;
  let evictedCount = 0;
  let retainedBase64Bytes = 0;
  let evictedBase64Bytes = 0;
  const clean = (value: unknown): unknown => {
    if (!isRecord(value) || !Array.isArray(value.content)) return value;
    const matches = signatures.get(signature(value));
    const index = matches?.length === 1 ? matches[0] : undefined;
    const entry = index === undefined ? undefined : fullEntries[index];
    const known = index !== undefined && entry !== undefined && idCounts.get(entry.id) === 1 && index <= boundary;
    const old = known && owner[index!] !== undefined && index! < protectedStart && index! < activeStart;
    return { ...value, content: value.content.map((block: unknown, blockIndex: number) => {
      if (!isImage(block)) return block;
      const key = entry && JSON.stringify([entry.id, blockIndex]);
      const prior = key && evicted.get(key);
      const ref = known && ((successful && old) || prior) ? contextImageRef(block) : undefined;
      if (known && ref && ((successful && old) || (prior && prior.ref === ref))) {
        const source = { entryId: entry!.id, blockIndex, ref };
        evicted.set(key!, source);
        evictedCount++;
        evictedBase64Bytes += Buffer.byteLength(block.data, "utf8");
        return { type: "text", text: `[Archived image source entryId=${JSON.stringify(source.entryId)} blockIndex=${blockIndex}; image payload omitted from model context, original preserved. To inspect, call ViewImage with path ${JSON.stringify(ref)}.]` };
      }
      retainedCount++;
      retainedBase64Bytes += Buffer.byteLength(block.data, "utf8");
      return block;
    }) };
  };
  // Only retained copies are visited: never add images discarded by selectors,
  // rewrite summaries/reasoning, or touch the live post-snapshot suffix.
  return {
    ...checkpoint,
    ...(checkpoint.retainedTail ? { retainedTail: checkpoint.retainedTail.map(clean) } : {}),
    details: {
      ...details,
      ...(Array.isArray(details.retainedUserMessages) ? { retainedUserMessages: details.retainedUserMessages.map(clean) } : {}),
      imageRetention: {
        version: 1, throughMessageId: throughId, recentUserCount: 3,
        protectedUserIds: users.filter(index => index >= protectedStart || index >= activeStart).map(index => fullEntries[index].id),
        retainedCount, evictedCount, retainedBase64Bytes, evictedBase64Bytes,
        // Counts/bytes are per retained copy, not tokens or provider image cost.
        evictedSources: [...evicted.values()],
      },
    },
  };
}
