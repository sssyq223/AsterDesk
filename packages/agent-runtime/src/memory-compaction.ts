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

export type AssistantProfileSection = "work_learning" | "personal" | "stable_preferences" | "current_focus" | "recent_activity";
export type AssistantCompactionCandidate = {
  scope: MemoryCompactionScope;
  kind: "fact" | "decision" | "preference" | "open_item";
  profileSection?: AssistantProfileSection;
  title: string;
  content: string;
  evidence: string;
  confidence?: number;
  eventDateText?: string;
  datePrecision?: "unknown" | "year" | "month" | "day" | "minute" | "second";
  timezone?: string;
  uncertain?: boolean;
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
const ASSISTANT_KINDS = new Set<AssistantCompactionCandidate["kind"]>([
  "fact",
  "decision",
  "preference",
  "open_item",
]);
const DATE_PRECISIONS = new Set<NonNullable<AssistantCompactionCandidate["datePrecision"]>>([
  "unknown",
  "year",
  "month",
  "day",
  "minute",
  "second",
]);
const PROFILE_SECTIONS = new Set<AssistantProfileSection>([
  "work_learning", "personal", "stable_preferences", "current_focus", "recent_activity",
]);

function parseProfileSection(item: Record<string, unknown>): AssistantProfileSection | false | undefined {
  if (item.profileSection === undefined) return undefined;
  const section = item.profileSection as AssistantProfileSection;
  if (!PROFILE_SECTIONS.has(section) || item.scope !== "global") return false;
  if (item.kind === "preference") return section === "stable_preferences" ? section : false;
  if (item.kind === "fact") return section !== "stable_preferences" ? section : false;
  if (item.kind === "decision") return section === "current_focus" || section === "recent_activity" ? section : false;
  return false;
}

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

function normalizeAssistantCandidate(value: unknown): AssistantCompactionCandidate | undefined {
  const record = asRecord(value);
  const scope = typeof record?.scope === "string" && SCOPES.has(record.scope as MemoryCompactionScope)
    ? (record.scope as MemoryCompactionScope)
    : undefined;
  const kind = typeof record?.kind === "string" && ASSISTANT_KINDS.has(record.kind as AssistantCompactionCandidate["kind"])
    ? (record.kind as AssistantCompactionCandidate["kind"])
    : undefined;
  const title = bounded(record?.title, 200);
  const content = bounded(record?.content, 2_000);
  const evidence = bounded(record?.evidence, 1_000);
  if (!scope || !kind || !title || !content || !evidence ||
      SENSITIVE_MEMORY_PATTERN.test(`${title}\n${content}`)) return undefined;
  const profileSection = parseProfileSection(record!);
  if (profileSection === false) return undefined;
  const datePrecision = typeof record?.datePrecision === "string" &&
      DATE_PRECISIONS.has(record.datePrecision as NonNullable<AssistantCompactionCandidate["datePrecision"]>)
    ? (record.datePrecision as NonNullable<AssistantCompactionCandidate["datePrecision"]>)
    : undefined;
  const confidence = parseConfidence(record?.confidence);
  const dateText = bounded(record?.eventDateText, 120);
  const eventDateText = dateText && evidence.includes(dateText) ? dateText : undefined;
  const timezone = eventDateText ? bounded(record?.timezone, 64) : undefined;
  return {
    scope,
    kind,
    ...(profileSection ? { profileSection } : {}),
    title,
    content,
    evidence,
    ...(confidence === undefined ? {} : { confidence }),
    ...(eventDateText ? { eventDateText } : {}),
    datePrecision: eventDateText ? datePrecision ?? "unknown" : "unknown",
    ...(timezone ? { timezone } : {}),
    ...(typeof record?.uncertain === "boolean" ? { uncertain: record.uncertain } : {}),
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

/** Extract the assistant-only, source-bearing reconciliation records. */
export function extractAssistantCompactionCandidates(summary: string): AssistantCompactionCandidate[] {
  const candidates: AssistantCompactionCandidate[] = [];
  for (const match of summary.matchAll(DURABLE_MEMORY_BLOCK)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const values = Array.isArray(parsed) ? parsed : [parsed];
    for (const value of values) {
      const candidate = normalizeAssistantCandidate(value);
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
