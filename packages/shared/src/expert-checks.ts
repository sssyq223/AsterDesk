export type ExpertConfirmationAction = {
  id: string;
  label: string;
  variant?: "primary" | "secondary" | "danger";
  allowNote?: boolean;
};
export type ExpertConfirmationSpec = {
  title: string;
  summary: string;
  previewFilePath?: string;
  actions: ExpertConfirmationAction[];
};
export type ExpertConfirmationReply = { confirmationId: string; actionId: string; note?: string };
export type ExpertBeforeTurnFinishDecision =
  | { action: "accept"; summary?: string; evidence?: string }
  | { action: "revise"; message: string; reason?: string; evidence?: string }
  | { action: "blocked"; reason: string; details?: string }
  | { action: "requestConfirmation"; confirmation: ExpertConfirmationSpec };
export type ExpertCheckAttemptSummary = {
  attempt: number;
  checkId: string;
  action: ExpertBeforeTurnFinishDecision["action"];
  reason?: string;
  evidence?: string;
  timestamp: number;
};
export type ExpertCheckSurface = "delivery" | "planDraft" | "goalStage";
export type ExpertCheckCandidate = {
  assistantText: string;
  candidateDigest: string;
  planTitle?: string;
  planMarkdown?: string;
  planQuestion?: string;
  stageSummary?: string;
  stageArtifacts?: Record<string, string>;
};

/** Stable, surface-separated input to SHA-256. Delivery keeps its original wire format. */
export function expertCheckDigestInput(
  surface: ExpertCheckSurface,
  candidate: Omit<ExpertCheckCandidate, "candidateDigest">,
): string {
  if (surface === "delivery") return `delivery\0${candidate.assistantText}\0\0\0\0`;
  const artifacts = candidate.stageArtifacts === undefined ? null
    : Object.entries(candidate.stageArtifacts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify([surface, candidate.assistantText, candidate.planTitle ?? null,
    candidate.planMarkdown ?? null, candidate.planQuestion ?? null,
    candidate.stageSummary ?? null, artifacts]);
}
export type ExpertBeforeTurnFinishContext = {
  sessionId: string;
  turnId: string;
  surface: ExpertCheckSurface;
  checkId: string;
  revisionCount: number;
  history: ExpertCheckAttemptSummary[];
  candidate: ExpertCheckCandidate;
  usage: { inputTokens: number; outputTokens: number; elapsedMs: number };
  confirmationReply?: ExpertConfirmationReply;
};

export type ExpertDeliveryCheck = {
  id: string;
  appliesTo: ExpertCheckSurface[];
  required?: boolean;
  timeoutMs?: number;
};
export type ExpertConfirmationCard = {
  sessionId: string;
  turnId: string;
  confirmationId: string;
  checkId: string;
  status: "pending" | "interrupted";
  confirmation: ExpertConfirmationSpec;
};

function invalid(): never {
  throw new Error("EXPERT_CHECK_FAILED: invalid expert decision");
}
function record(v: unknown, keys: string[]): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
    Object.keys(v).every(k => keys.includes(k));
}
function field(v: unknown, chars = 8192, bytes = 8192): string {
  if (typeof v !== "string" || !v.trim() || v.includes("\0") || v.length > 2 * chars || [...v].length > chars ||
      new TextEncoder().encode(v).length > bytes) invalid();
  return v;
}
function optional(v: unknown, key: string) {
  return v === undefined ? {} : { [key]: field(v) };
}
export function parseExpertConfirmation(v: unknown): ExpertConfirmationSpec {
  if (!record(v, ["title", "summary", "previewFilePath", "actions"]) ||
      !Array.isArray(v.actions) || v.actions.length < 1 || v.actions.length > 8) invalid();
  const ids = new Set<string>();
  const actions = Array.from(v.actions, (item: unknown): ExpertConfirmationAction => {
    if (!record(item, ["id", "label", "variant", "allowNote"])) invalid();
    const id = field(item.id, 64);
    const { variant, allowNote } = item;
    if (ids.has(id) || (variant !== undefined && variant !== "primary" && variant !== "secondary" && variant !== "danger") ||
        (allowNote !== undefined && typeof allowNote !== "boolean")) invalid();
    ids.add(id);
    return { id, label: field(item.label, 128), ...(variant !== undefined ? { variant } : {}),
      ...(allowNote !== undefined ? { allowNote } : {}) };
  });
  const spec: ExpertConfirmationSpec = { title: field(v.title, 256), summary: field(v.summary), actions };
  if (v.previewFilePath !== undefined) {
    const path = field(v.previewFilePath, 1024, 1024);
    if (path.includes(":") || Array.from(path).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
        path.split(/[\\/]/).some(part => !part || part === "." || part === ".." || /[. ]$/.test(part))) invalid();
    spec.previewFilePath = path;
  }
  return spec;
}

/** Rebuild untrusted output rather than forwarding plugin-defined fields. */
export function parseExpertDecision(v: unknown): ExpertBeforeTurnFinishDecision {
  if (record(v, ["action", "summary", "evidence"]) && v.action === "accept") {
    return { action: "accept", ...optional(v.summary, "summary"), ...optional(v.evidence, "evidence") };
  }
  if (record(v, ["action", "message", "reason", "evidence"]) && v.action === "revise") {
    return { action: "revise", message: field(v.message), ...optional(v.reason, "reason"), ...optional(v.evidence, "evidence") };
  }
  if (record(v, ["action", "reason", "details"]) && v.action === "blocked") {
    return { action: "blocked", reason: field(v.reason), ...optional(v.details, "details") };
  }
  if (record(v, ["action", "confirmation"]) && v.action === "requestConfirmation") {
    return { action: "requestConfirmation", confirmation: parseExpertConfirmation(v.confirmation) };
  }
  return invalid();
}
