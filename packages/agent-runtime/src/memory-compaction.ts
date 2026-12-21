import type { AgentMessage } from "@earendil-works/pi-agent-core";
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
  /** Host memory evidence is restricted to session dynamic chapters. */
  evidenceSource?: { memoryId: string; revision: number };
  confidence?: number;
  eventDateText?: string;
  datePrecision?: "unknown" | "year" | "month" | "day" | "minute" | "second";
  timezone?: string;
  uncertain?: boolean;
};

const DURABLE_MEMORY_BLOCK = /<durable_memory>\s*([\s\S]*?)\s*<\/durable_memory>/gi;
const MAX_CANDIDATES = 8;
const MAX_ASSISTANT_VALUES = 256;
const MAX_SESSION_SECTION_CANDIDATES = 4;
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
  if (!PROFILE_SECTIONS.has(section)) return false;
  if (item.scope === "session") {
    return item.kind === "fact" && (section === "current_focus" || section === "recent_activity") ? section : false;
  }
  if (item.scope !== "global") return false;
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
  // Never truncate a quote into different evidence.
  const evidence = typeof record?.evidence === "string" && record.evidence.length <= 1_000
    ? bounded(record.evidence, 1_000) : undefined;
  if (!scope || !kind || !title || !content || !evidence ||
      SENSITIVE_MEMORY_PATTERN.test(`${title}\n${content}`)) return undefined;
  const profileSection = parseProfileSection(record!);
  if (profileSection === false) return undefined;
  const reference = asRecord(record?.evidenceSource);
  const evidenceSource = reference && typeof reference.memoryId === "string" &&
    reference.memoryId.length > 0 && reference.memoryId.length <= 128 &&
    typeof reference.revision === "number" && Number.isSafeInteger(reference.revision) && reference.revision > 0
    ? { memoryId: reference.memoryId, revision: reference.revision } : undefined;
  // A malformed memory reference must not silently become a user quote.
  if (record?.evidenceSource !== undefined && !evidenceSource) return undefined;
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
    ...(evidenceSource ? { evidenceSource } : {}),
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

export type AssistantMemoryEvidence = {
  id: string;
  revision: number;
  scope: string;
  status: string;
  content: string;
  profileSection?: string;
};
export type AssistantNormalizationReason = "invalid_candidate" | "invalid_profile_section" |
  "invalid_evidence" | "invalid_evidence_source" | "duplicate" | "quota_exceeded" | "input_limit";
export type AssistantNormalization = {
  candidates: AssistantCompactionCandidate[];
  rawCandidates: number;
  rejectedCandidates: number;
  reasons: Partial<Record<AssistantNormalizationReason, number>>;
};

/** Separate validation/coverage from the final bounded admission batch. */
export function normalizeAssistantCompactionCandidatesDetailed(
  values: readonly unknown[],
  originalMessages?: readonly AgentMessage[],
  options: { sources?: readonly AssistantMemoryEvidence[]; applyQuotas?: boolean } = {},
): AssistantNormalization {
  // Only real user turns qualify, before convertToLlm can project custom/worker
  // messages into user-shaped context. Host still validates quoted archives.
  const userTexts = originalMessages?.flatMap((message) => {
    if (message.role !== "user") return [];
    const texts = typeof message.content === "string" ? [message.content] :
      message.content.flatMap((block) => block.type === "text" ? [block.text] : []);
    return texts.some((text) => text.includes("[Session communication — sent by another agent, not by the user]"))
      ? [] : texts;
  });
  const reasons: AssistantNormalization["reasons"] = {};
  const reject = (reason: AssistantNormalizationReason, count = 1) => { reasons[reason] = (reasons[reason] ?? 0) + count; };
  const candidates: AssistantCompactionCandidate[] = [];
  const seen = new Set<string>();
  let durable = 0, focus = 0, recent = 0;
  if (values.length > MAX_ASSISTANT_VALUES) reject("input_limit", values.length - MAX_ASSISTANT_VALUES);
  for (const value of values.slice(-MAX_ASSISTANT_VALUES).reverse()) {
    const candidate = normalizeAssistantCandidate(value);
    if (!candidate) {
      const record = asRecord(value);
      reject(record?.evidenceSource !== undefined ? "invalid_evidence_source" :
        record && parseProfileSection(record) === false ? "invalid_profile_section" : "invalid_candidate");
      continue;
    }
    if (candidate.evidenceSource) {
      const source = options.sources?.find(item => item.id === candidate.evidenceSource?.memoryId &&
        item.revision === candidate.evidenceSource?.revision);
      if (candidate.scope !== "session" || candidate.kind !== "fact" ||
          (candidate.profileSection !== "current_focus" && candidate.profileSection !== "recent_activity") ||
          !source || (source.scope !== "project" && source.scope !== "daily") ||
          (source.status !== "active" && source.status !== "waiting") || source.profileSection ||
          !source.content.includes(candidate.evidence)) {
        reject("invalid_evidence_source"); continue;
      }
    } else if (userTexts && !userTexts.some(text => text.includes(candidate.evidence))) {
      reject("invalid_evidence"); continue;
    }
    const key = JSON.stringify([candidate.scope, candidate.kind, candidate.profileSection, candidate.title, candidate.content]);
    if (seen.has(key)) { reject("duplicate"); continue; }
    seen.add(key);
    if (options.applyQuotas !== false) {
      if (candidate.scope === "session" && candidate.kind === "fact" && candidate.profileSection === "current_focus") {
        if (focus >= MAX_SESSION_SECTION_CANDIDATES) { reject("quota_exceeded"); continue; }
        focus++;
      } else if (candidate.scope === "session" && candidate.kind === "fact" && candidate.profileSection === "recent_activity") {
        if (recent >= MAX_SESSION_SECTION_CANDIDATES) { reject("quota_exceeded"); continue; }
        recent++;
      } else {
        if (durable >= MAX_CANDIDATES) { reject("quota_exceeded"); continue; }
        durable++;
      }
    }
    candidates.push(candidate);
  }
  return { candidates: candidates.reverse(), rawCandidates: values.length,
    rejectedCandidates: values.length - candidates.length, reasons };
}

/** Existing envelope callers retain the same admission limits and return shape. */
export function normalizeAssistantCompactionCandidates(
  values: readonly unknown[], originalMessages?: readonly AgentMessage[],
): AssistantCompactionCandidate[] {
  return normalizeAssistantCompactionCandidatesDetailed(values, originalMessages).candidates;
}

/** Extract the assistant-only, source-bearing reconciliation records. */
export function extractAssistantCompactionCandidates(
  summary: string,
  originalMessages?: readonly AgentMessage[],
): AssistantCompactionCandidate[] {
  let values: unknown[] = [];
  for (const match of summary.matchAll(DURABLE_MEMORY_BLOCK)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    values = [...values, ...(Array.isArray(parsed) ? parsed.slice(-MAX_ASSISTANT_VALUES) : [parsed])]
      .slice(-MAX_ASSISTANT_VALUES);
  }
  return normalizeAssistantCompactionCandidates(values, originalMessages);
}

/** Keep provider-facing memory metadata out of the durable conversation summary. */
export function stripCompactionMemoryEnvelope(summary: string): string {
  return summary.replace(DURABLE_MEMORY_BLOCK, "").replace(/\n{3,}/g, "\n\n").trim();
}

export function hasDurableMemorySignal(summary: string): boolean {
  return extractCompactionMemoryCandidates(summary).some((candidate) => candidate.decision !== "skip");
}
