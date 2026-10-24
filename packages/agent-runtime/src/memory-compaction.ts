export type MemoryCompactionDecision =
  | "skip"
  | "create"
  | "update"
  | "conflict";

export type MemoryCompactionScope = "project" | "global" | "session";

export type MemoryCompactionCandidate = {
  decision: MemoryCompactionDecision;
  scope: MemoryCompactionScope;
  title?: string;
  content?: string;
  kind?: "fact" | "preference" | "decision" | "procedure" | "constraint";
  confidence?: number;
  reason?: string;
  memoryId?: string;
  expectedRevision?: number;
};

const DURABLE_MEMORY_BLOCK = /<durable_memory>\s*([\s\S]*?)\s*<\/durable_memory>/gi;
const MAX_CANDIDATES = 8;
const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 12_000;
const SENSITIVE_MEMORY_PATTERN =
  /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret|private[_ -]?key|bearer\s+[a-z0-9._-]+)/i;

const DECISIONS = new Set<MemoryCompactionDecision>([
  "skip",
  "create",
  "update",
  "conflict",
]);
const SCOPES = new Set<MemoryCompactionScope>(["project", "global", "session"]);
const KINDS = new Set<NonNullable<MemoryCompactionCandidate["kind"]>>([
  "fact",
  "preference",
  "decision",
  "procedure",
  "constraint",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bounded(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, max)
    : undefined;
}

function parseConfidence(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;
}

function normalizeCandidate(value: unknown): MemoryCompactionCandidate | undefined {
  const record = asRecord(value);
  if (!record || typeof record.decision !== "string" || !DECISIONS.has(record.decision as MemoryCompactionDecision)) {
    return undefined;
  }
  const decision = record.decision as MemoryCompactionDecision;
  const scope = typeof record.scope === "string" && SCOPES.has(record.scope as MemoryCompactionScope)
    ? (record.scope as MemoryCompactionScope)
    : "project";
  const kind = typeof record.kind === "string" && KINDS.has(record.kind as NonNullable<MemoryCompactionCandidate["kind"]>)
    ? (record.kind as NonNullable<MemoryCompactionCandidate["kind"]>)
    : "decision";
  const title = bounded(record.title, MAX_TITLE_CHARS);
  const content = bounded(record.content, MAX_CONTENT_CHARS);
  if (decision !== "skip" && (!title || !content || SENSITIVE_MEMORY_PATTERN.test(`${title}\n${content}`))) {
    return undefined;
  }
  const memoryId = bounded(record.memoryId, 128);
  const expectedRevision = typeof record.expectedRevision === "number" && Number.isInteger(record.expectedRevision)
    ? record.expectedRevision
    : undefined;
  return {
    decision,
    scope,
    ...(title ? { title } : {}),
    ...(content ? { content } : {}),
    kind,
    ...(parseConfidence(record.confidence) === undefined ? {} : { confidence: parseConfidence(record.confidence) }),
    ...(bounded(record.reason, 500) ? { reason: bounded(record.reason, 500) } : {}),
    ...(memoryId ? { memoryId } : {}),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

/**
 * Parse the optional MemoryRefiner envelope emitted by a compaction summary.
 * The envelope is deliberately opt-in: ordinary summaries never become durable
 * memory just because they passed through the compaction model.
 */
export function extractCompactionMemoryCandidates(summary: string): MemoryCompactionCandidate[] {
  const candidates: MemoryCompactionCandidate[] = [];
  for (const match of summary.matchAll(DURABLE_MEMORY_BLOCK)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const values = Array.isArray(parsed) ? parsed : [parsed];
    for (const value of values) {
      const candidate = normalizeCandidate(value);
      if (candidate) candidates.push(candidate);
      if (candidates.length >= MAX_CANDIDATES) return candidates;
    }
  }
  return candidates;
}

/** Keep provider-facing memory metadata out of the durable conversation summary. */
export function stripCompactionMemoryEnvelope(summary: string): string {
  return summary.replace(DURABLE_MEMORY_BLOCK, "").replace(/\n{3,}/g, "\n\n").trim();
}

export function hasDurableMemorySignal(summary: string): boolean {
  return extractCompactionMemoryCandidates(summary).some((candidate) => candidate.decision !== "skip");
}
