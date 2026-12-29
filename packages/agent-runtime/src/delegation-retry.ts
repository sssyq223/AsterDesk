import { randomUUID } from "node:crypto";
import type { AskToolRequest } from "@asterdesk/shared";
import type { DelegationChain } from "./delegation-history.js";

export type FailureStreak = { code: string; count: number };

// Generic failures and provider error messages are not stable signatures.
const specificCauses = new Set([
  "SUBAGENT_NO_REPORT", "SUBAGENT_OUTPUT_TRUNCATED", "SUBAGENT_CONTEXT_OVERFLOW",
  "MUTATION_RETRY_BUDGET_EXHAUSTED", "PROVIDER_RATE_LIMITED", "PROVIDER_UNAUTHORIZED",
  "MODEL_NOT_CONFIGURED", "CONTEXT_COMPACTION_FAILED", "CONTEXT_TOO_LARGE",
  "SUBAGENT_RUNTIME_INTERRUPTED", "HOST_OVERLOADED", "HOST_UNAVAILABLE", "TIMEOUT",
  "SUBAGENT_TIMEOUT", "SUBAGENT_IDLE_TIMEOUT", "SUBAGENT_DURATION_TIMEOUT",
]);

/** Older Task receipts only identify diagnostics unambiguously for no-report errors. */
export function diagnosticCode(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const error = "error" in result ? result.error : undefined;
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = error.code;
  if (typeof code !== "string" || !specificCauses.has(code)) return undefined;
  const kind = result && "reportKind" in result ? result.reportKind : undefined;
  return kind === "diagnostic" || (kind === undefined && code === "SUBAGENT_NO_REPORT") ? code : undefined;
}

export function nextFailureStreak(previous: FailureStreak | undefined, status?: string, code?: string): FailureStreak | undefined {
  if ((status !== "failed" && status !== "timed_out") || !code || !specificCauses.has(code)) return undefined;
  return { code, count: previous?.code === code ? previous.count + 1 : 1 };
}

const retryOnce = "Retry just this once";
const confirmationLifetimeMs = 5 * 60_000;

/** Remember questions per settled run and user turn, never reusable approvals. */
export class DelegationRetryGate {
  private readonly asked = new Set<string>();
  private validity = new AbortController();

  get signal(): AbortSignal { return this.validity.signal; }

  invalidate(): void {
    this.validity.abort();
    this.validity = new AbortController();
  }

  newUserTurn(): void {
    this.invalidate();
    this.asked.clear();
  }

  async approve(input: {
    sessionId: string;
    toolCallId: string;
    chain: DelegationChain;
    signal: AbortSignal;
    ask: (request: AskToolRequest, signal: AbortSignal) => Promise<Array<string[] | null>>;
  }): Promise<boolean> {
    const { chain, sessionId, toolCallId, ask } = input;
    const streak = chain.failureStreak;
    if (!streak || streak.count < 3) return true;
    if (input.signal.aborted || !chain.latestDelegationId || this.asked.has(chain.latestDelegationId)) return false;
    this.asked.add(chain.latestDelegationId);
    const expiresAt = Date.now() + confirmationLifetimeMs;
    const expiry = new AbortController();
    const timer = setTimeout(() => expiry.abort(), confirmationLifetimeMs);
    timer.unref();
    const signal = AbortSignal.any([input.signal, expiry.signal, this.validity.signal]);
    try {
      const answers = await ask({
        requestId: randomUUID(), sessionId, toolCallId,
        questions: [{
          question: `${chain.agentName} failed ${streak.count} times in a row (${streak.code}). Retry delegation ${chain.latestDelegationId} once?`,
          options: ["Do not retry", retryOnce],
        }],
      }, signal);
      return !signal.aborted && Date.now() < expiresAt && answers.length === 1 && answers[0]?.length === 1 && answers[0][0] === retryOnce;
    } finally {
      clearTimeout(timer);
    }
  }
}
