import { createHash } from "node:crypto";
import { expertCheckDigestInput, parseExpertConfirmation, parseExpertDecision, type ExpertCheckCandidate, type ExpertCheckSurface, type ExpertConfirmationReply,
  type ExpertConfirmationSpec, type ExpertDeliveryCheck } from "@asterdesk/shared";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function count(v: unknown) { return typeof v === "number" && Number.isSafeInteger(v) && v >= 0; }
function invalid(): never { throw new Error("EXPERT_CHECK_FAILED"); }

function candidateFor(surface: ExpertCheckSurface, input: Record<string, unknown>): ExpertCheckCandidate {
  const fields = surface === "planDraft" ? ["planTitle", "planMarkdown", "planQuestion"]
    : surface === "goalStage" ? ["stageSummary", "stageArtifacts"] : [];
  if (Object.keys(input).some(key => !["assistantText", "candidateDigest", ...fields].includes(key)) ||
      typeof input.assistantText !== "string" || typeof input.candidateDigest !== "string") invalid();
  const candidate: ExpertCheckCandidate = { assistantText: input.assistantText, candidateDigest: input.candidateDigest };
  for (const key of ["planTitle", "planMarkdown", "planQuestion", "stageSummary"] as const) {
    if (Object.hasOwn(input, key)) {
      if (typeof input[key] !== "string") invalid();
      candidate[key] = input[key];
    }
  }
  if (Object.hasOwn(input, "stageArtifacts")) {
    if (!object(input.stageArtifacts) || Object.values(input.stageArtifacts).some(value => typeof value !== "string")) invalid();
    candidate.stageArtifacts = Object.fromEntries(Object.entries(input.stageArtifacts).map(([key, value]) => [key, String(value)]));
  }
  return candidate;
}

/** Only a decision made by this invocation can create a card or consume its reply. */
export class ExpertDelivery {
  private ticket?: { surface: ExpertCheckSurface; checkId: string; digest: string; confirmation?: ExpertConfirmationSpec };
  private reply?: { surface: ExpertCheckSurface; checkId: string; digest: string; value: ExpertConfirmationReply };
  private revisions = 0;

  async check(sessionId: string, turnId: string, checks: ExpertDeliveryCheck[], input: unknown,
    invoke: (context: object, timeout: number) => Promise<unknown>) {
    if (!object(input) || !["delivery", "planDraft", "goalStage"].includes(String(input.surface)) || input.turnId !== turnId || input.sessionId !== sessionId ||
        !object(input.candidate) || typeof input.candidate.assistantText !== "string" ||
        !Array.isArray(input.history) || input.history.length > 32 || !count(input.revisionCount) ||
        !object(input.usage) || !count(input.usage.inputTokens) || !count(input.usage.outputTokens) || !count(input.usage.elapsedMs)) invalid();
    const check = checks.find(c => c.id === input.checkId);
    const surface = input.surface as ExpertCheckSurface;
    if (!check || !check.appliesTo.includes(surface) || check.id === "revision_loop_guard") invalid();
    const candidate = candidateFor(surface, input.candidate);
    const digest = createHash("sha256").update(expertCheckDigestInput(surface, candidate)).digest("hex");
    if (digest !== input.candidate.candidateDigest) invalid();
    const previous = this.reply;
    this.reply = this.ticket = undefined;
    if (input.confirmationReply !== undefined && (!previous || previous.surface !== surface || previous.checkId !== check.id || previous.digest !== digest ||
        !object(input.confirmationReply) || input.confirmationReply.confirmationId !== previous.value.confirmationId)) invalid();
    const { inputTokens, outputTokens, elapsedMs } = input.usage;
    const history = input.history.map((row: unknown) => {
      if (!object(row) || !count(row.attempt) || !count(row.timestamp) || !checks.some(c => c.id === row.checkId) ||
          typeof row.action !== "string" || !["accept", "revise", "blocked", "requestConfirmation"].includes(row.action)) invalid();
      return { attempt: row.attempt, checkId: row.checkId, action: row.action, timestamp: row.timestamp,
        ...(typeof row.reason === "string" ? { reason: [...row.reason].slice(0, 512).join("") } : {}),
        ...(typeof row.evidence === "string" ? { evidence: [...row.evidence].slice(0, 512).join("") } : {}) };
    });
    const timeout = check.timeoutMs ?? 30_000;
    if (!count(timeout) || timeout < 1 || timeout > 120_000) invalid();
    const result = await invoke({ sessionId, turnId, checkId: check.id, surface, history,
      revisionCount: input.revisionCount, usage: { inputTokens, outputTokens, elapsedMs }, candidate,
      ...(previous && input.confirmationReply !== undefined ? { confirmationReply: previous.value } : {}),
    }, Math.max(1_000, timeout));
    if (!object(result)) invalid();
    const decision = parseExpertDecision(result.decision);
    if (decision.action === "requestConfirmation") {
      this.ticket = { surface, checkId: check.id, digest, confirmation: decision.confirmation };
    } else if (decision.action === "revise" && ++this.revisions % 256 === 0) {
      this.ticket = { surface, checkId: "revision_loop_guard", digest };
    }
    return decision;
  }

  async confirm(turnId: string, params: Record<string, unknown>,
    request: (checkId: string, candidateDigest: string, confirmation: ExpertConfirmationSpec) => Promise<ExpertConfirmationReply>, surface: ExpertCheckSurface = "delivery") {
    const ticket = this.ticket;
    if (!ticket || ticket.surface !== surface || (params.surface !== undefined && params.surface !== surface) || params.turnId !== turnId || params.checkId !== ticket.checkId || params.candidateDigest !== ticket.digest) invalid();
    this.ticket = undefined;
    // Ignore field ordering and never substitute sidecar text for the expert's validated card.
    const spec = ticket.confirmation ?? parseExpertConfirmation(params.confirmation);
    const value = await request(ticket.checkId, ticket.digest, spec);
    if (ticket.confirmation) this.reply = { surface, checkId: ticket.checkId, digest: ticket.digest, value };
    return value;
  }
}
