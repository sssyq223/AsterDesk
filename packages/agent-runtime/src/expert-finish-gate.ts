// Adapted from PI-Desktop's ExpertFinishGate for the local primary delivery surface.
import { createHash } from "node:crypto";
import {
  parseExpertDecision,
  expertCheckDigestInput,
  type ExpertCheckSurface,
  type ExpertCheckCandidate,
  type ExpertBeforeTurnFinishContext,
  type ExpertBeforeTurnFinishDecision,
  type ExpertCheckAttemptSummary,
  type ExpertConfirmationReply,
  type ExpertConfirmationSpec,
  type ExpertDeliveryCheck,
  type MessageUsage,
  type SessionExpertBinding,
} from "@asterdesk/shared";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context, SystemMessage } from "@earendil-works/pi-ai";
import { waitForRead } from "./exec/read-wait.js";
import type { RuntimeHost } from "./host-client.js";
import type { SessionExpertPrompt } from "./session-expert.js";

const MAX_HISTORY = 32;
const MAX_HISTORY_CHARS = 512;
const MAX_CONFIRMATION_ROUNDS = 8;
const REVISION_LOOP_GUARD = 256;

type Blocked = { action: "blocked"; error: { code: string; message: string; retriable: boolean } };
type Outcome =
  | { action: "accept" | "aborted" | "revise" }
  | Blocked;

type Revision = {
  draft: AssistantMessage;
  feedback: SystemMessage;
  checkpoint: string | undefined;
  firstToolId?: string;
};

function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function feedback(binding: SessionExpertBinding, checkId: string,
  decision: Extract<ExpertBeforeTurnFinishDecision, { action: "revise" }>): SystemMessage {
  const reason = decision.reason ? ` reason="${escape(decision.reason)}"` : "";
  return {
    role: "system", timestamp: Date.now(),
    content: [
      `<expert-check-feedback expert="${escape(binding.expertId)}" version="${escape(binding.boundVersion)}" check="${escape(checkId)}"${reason}>`,
      decision.message.replace(/<\/expert-check-feedback\s*>/gi, "&lt;/expert-check-feedback&gt;"),
      "</expert-check-feedback>",
      "Address this Expert feedback in this same turn, subject to host permissions and user instructions.",
    ].join("\n"),
  };
}

function blocked(message: string, code = "EXPERT_CHECK_FAILED"): Blocked {
  return { action: "blocked", error: { code, message, retriable: true } };
}

/** Each gate owns exactly one durable turn, including tool passes and provider recoveries. */
export class ExpertFinishGate {
  readonly discarded = new WeakSet<AgentMessage>();
  private readonly history: ExpertCheckAttemptSummary[] = [];
  private readonly accepted = new Map<string, Set<string>>();
  private readonly started = Date.now();
  private readonly tokens = { inputTokens: 0, outputTokens: 0 };
  private attempt = 0;
  private readonly revisionCounts = new Map<ExpertCheckSurface, number>();
  private readonly proposalFeedback: SystemMessage[] = [];
  private revision?: Revision;
  private checking?: AbortController;
  private confirming = false;
  private closed = false;

  constructor(
    private readonly sessionId: string,
    private readonly host: RuntimeHost,
    private readonly expert: SessionExpertPrompt,
    private readonly current: () => boolean,
    private readonly deliveryEnabled: () => boolean = () => true,
  ) {}

  get checksDelivery(): boolean { return this.deliveryEnabled(); }

  get confirmationPending(): boolean { return this.confirming; }

  invalidate(): void {
    this.checking?.abort();
    this.revision = undefined;
    this.proposalFeedback.length = 0;
  }

  close(): void {
    this.closed = true;
    this.invalidate();
  }

  recordUsage(message: AssistantMessage, usage?: MessageUsage): void {
    this.tokens.inputTokens += usage?.inputTokens ?? 0;
    this.tokens.outputTokens += usage?.outputTokens ?? 0;
    if (this.revision && !this.revision.firstToolId && Array.isArray(message.content)) {
      this.revision.firstToolId = message.content.find(block => block.type === "toolCall")?.id;
    }
  }

  /** Suppress only the internal revision boundary, not real tool turns. */
  private resuming = false;
  isRevisionBoundary(event: AgentEvent): boolean {
    if (event.type === "turn_end" && event.message === this.revision?.draft) {
      this.resuming = true;
      return true;
    }
    if (event.type === "turn_start" && this.resuming) {
      this.resuming = false;
      return true;
    }
    return false;
  }

  /** The runtime releases accepted assistant frames at message_end instead. */
  extensionEvent(event: AgentEvent): AgentEvent | undefined {
    if (!this.checksDelivery) return event;
    switch (event.type) {
      case "message_start":
      case "message_update":
      case "message_end":
        return event.message.role === "assistant" ? undefined : event;
      case "turn_end":
        return this.discarded.has(event.message) ? undefined : event;
      case "agent_end":
        return { ...event, messages: event.messages.filter(message => !this.discarded.has(message)) };
      default: return event;
    }
  }

  shouldContinue(message: AssistantMessage): boolean {
    return this.revision?.draft === message;
  }

  /** Only the provider sees the draft and feedback. Rebuilds start from durable history:
   * keep the pair ahead of subsequent tool calls, or just the unresolved reminder
   * after a checkpoint. Never rewrite the leading system prompt or a tool pair. */
  project(context: Context, checkpoint?: string): Context {
    const revision = this.revision;
    if (!revision) return this.proposalFeedback.length
      ? { ...context, messages: [...context.messages, ...this.proposalFeedback] } : context;
    const { draft, feedback, firstToolId } = revision;
    const messages = [...context.messages];
    const index = firstToolId ? messages.findIndex(message => message.role === "assistant" &&
      message.content.some(block => block.type === "toolCall" && block.id === firstToolId)) : -1;
    if (revision.checkpoint !== checkpoint) messages.push(feedback);
    else messages.splice(index < 0 ? messages.length : index, 0, draft, feedback);
    return { ...context, messages };
  }

  private record(checkId: string, decision: ExpertBeforeTurnFinishDecision): void {
    const reason = decision.action === "requestConfirmation" ? decision.confirmation.title
      : "reason" in decision ? decision.reason : undefined;
    const evidence = "evidence" in decision ? decision.evidence : undefined;
    this.history.push({
      attempt: ++this.attempt, checkId, action: decision.action, timestamp: Date.now(),
      ...(reason ? { reason: reason.slice(0, MAX_HISTORY_CHARS) } : {}),
      ...(evidence ? { evidence: evidence.slice(0, MAX_HISTORY_CHARS) } : {}),
    });
    if (this.history.length > MAX_HISTORY) this.history.shift();
  }

  private stale(signal: AbortSignal): boolean {
    return signal.aborted || this.closed || !this.current();
  }

  private async confirm(context: ExpertBeforeTurnFinishContext, checkId: string,
    confirmation: ExpertConfirmationSpec, signal: AbortSignal): Promise<ExpertConfirmationReply> {
    // Recheck just before handing off to Main's synchronous steering fence.
    if (this.stale(signal)) throw new Error("Expert check superseded");
    this.confirming = true;
    try {
      const reply = await waitForRead(this.host.call<ExpertConfirmationReply>("experts.confirmations.request", {
        sessionId: this.sessionId, invocationId: this.expert.invocationId, turnId: context.turnId,
        checkId, surface: context.surface, candidateDigest: context.candidate.candidateDigest, confirmation,
      }), signal);
      const action = confirmation.actions.find(entry => entry.id === reply?.actionId);
      if (!action || typeof reply.confirmationId !== "string" || !reply.confirmationId.trim() ||
          (reply.note !== undefined && (typeof reply.note !== "string" || Buffer.byteLength(reply.note) > 4096 ||
            (reply.note && !action.allowNote)))) throw new Error("Invalid expert confirmation reply");
      return { confirmationId: reply.confirmationId, actionId: action.id,
        ...(reply.note !== undefined ? { note: reply.note } : {}) };
    } finally {
      this.confirming = false;
    }
  }

  async evaluate(turnId: string, draft: AssistantMessage, assistantText: string, checkpoint?: string): Promise<Outcome> {
    if (!this.checksDelivery) return { action: "accept" };
    return this.evaluateCandidate(turnId, "delivery", { assistantText }, () => true, (checkId, decision) => {
      this.revision = { draft, feedback: feedback(this.expert.binding, checkId, decision), checkpoint };
    });
  }

  /** Proposal feedback lives only in the turn-owned provider projection. */
  async evaluateProposal(turnId: string, surface: Exclude<ExpertCheckSurface, "delivery">,
    candidate: Omit<ExpertCheckCandidate, "candidateDigest">, current: () => boolean): Promise<Outcome> {
    if (this.checking) return blocked("An expert proposal review is already pending");
    return this.evaluateCandidate(turnId, surface, candidate, current, (checkId, decision) => {
      this.proposalFeedback.push(feedback(this.expert.binding, checkId, decision));
      if (this.proposalFeedback.length > MAX_HISTORY) this.proposalFeedback.shift();
    });
  }

  private async evaluateCandidate(turnId: string, surface: ExpertCheckSurface,
    proposal: Omit<ExpertCheckCandidate, "candidateDigest">, current: () => boolean,
    revise: (checkId: string, decision: Extract<ExpertBeforeTurnFinishDecision, { action: "revise" }>) => void,
  ): Promise<Outcome> {
    const controller = new AbortController();
    this.checking = controller;
    const { signal } = controller;
    const live = () => !this.stale(signal) && current();
    const candidateDigest = createHash("sha256").update(expertCheckDigestInput(surface, proposal)).digest("hex");
    const candidate = { ...proposal, candidateDigest };
    try {
      if (!live()) return { action: "aborted" };
      if (!this.expert.invocationId?.trim()) return blocked("Missing expert invocation");
      for (const check of this.expert.checks ?? []) {
        if (!check.appliesTo.includes(surface) || this.accepted.get(check.id)?.has(candidateDigest)) continue;
        const decision = await this.runCheck(turnId, check, candidate, signal, surface, live);
        if (!live()) return { action: "aborted" };
        if (decision.action === "revise") {
          revise(check.id, decision);
          return { action: "revise" };
        }
        if (decision.action !== "accept") return decision;
        const verified = this.accepted.get(check.id) ?? new Set<string>();
        verified.add(candidateDigest);
        this.accepted.set(check.id, verified);
      }
      if (surface === "delivery") this.revision = undefined;
      return { action: "accept" };
    } catch {
      // Never propagate untrusted plugin diagnostics or a user's confirmation note.
      return !live() ? { action: "aborted" } : blocked("Expert confirmation failed");
    } finally {
      if (this.checking === controller) this.checking = undefined;
    }
  }

  private async runCheck(turnId: string, check: ExpertDeliveryCheck,
    candidate: ExpertBeforeTurnFinishContext["candidate"], signal: AbortSignal,
    surface: ExpertCheckSurface, live: () => boolean): Promise<
      Blocked |
      Extract<ExpertBeforeTurnFinishDecision, { action: "accept" | "revise" }>> {
    let confirmationReply: ExpertConfirmationReply | undefined;
    for (let round = 0; round < MAX_CONFIRMATION_ROUNDS; round++) {
      if (!live()) throw new Error("Expert check superseded");
      const context: ExpertBeforeTurnFinishContext = {
        sessionId: this.sessionId, turnId, checkId: check.id, surface, candidate,
        revisionCount: this.revisionCounts.get(surface) ?? 0, history: [...this.history],
        usage: { ...this.tokens, elapsedMs: Math.max(0, Date.now() - this.started) },
        ...(confirmationReply ? { confirmationReply } : {}),
      };
      let decision: ExpertBeforeTurnFinishDecision;
      try {
        const raw = await waitForRead(this.host.call("experts.beforeTurnFinish", {
          sessionId: this.sessionId, invocationId: this.expert.invocationId, context,
        }), signal);
        decision = parseExpertDecision(raw);
      } catch {
        if (!live()) throw new Error("Expert check superseded");
        if (check.required !== false) return blocked(`Expert check "${check.id}" failed`);
        decision = { action: "accept" };
      }
      if (!live()) throw new Error("Expert check superseded");
      this.record(check.id, decision);
      switch (decision.action) {
        case "accept": return decision;
        case "blocked": return blocked(decision.reason, "EXPERT_CHECK_BLOCKED");
        case "requestConfirmation":
          confirmationReply = await this.confirm(context, check.id, decision.confirmation, signal);
          break;
        case "revise": {
          const revisionCount = (this.revisionCounts.get(surface) ?? 0) + 1;
          this.revisionCounts.set(surface, revisionCount);
          if (revisionCount % REVISION_LOOP_GUARD === 0) {
            const reply = await this.confirm(context, "revision_loop_guard", {
              title: `Suspected revision loop (${revisionCount} revisions)`,
              summary: `Expert ${this.expert.binding.expertId} requested ${revisionCount} revisions. Continue revising?`,
              actions: [{ id: "continue", label: "Continue revising", variant: "primary" },
                { id: "stop", label: "Stop revising", variant: "danger" }],
            }, signal);
            if (!live()) throw new Error("Expert check superseded");
            if (reply.actionId !== "continue") return blocked("Stopped at revision loop guard", "EXPERT_CHECK_BLOCKED");
          }
          return decision;
        }
      }
    }
    return blocked("Confirmation rounds exceeded limit");
  }
}
