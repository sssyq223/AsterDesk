import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import type { Context, SimpleStreamOptions, ToolResultMessage } from "@earendil-works/pi-ai";

type Evidence = { owner: string; toolCallId: string; toolName: string; prompt: string; text: string };
const PARENT = "parent";
const MAX_PRESERVED_RECEIPT_BYTES = 64 * 1024;

/** Evidence is issued by preflight, then verified in the actor's actual request. */
export class InstructionReview {
  private issued = new Map<string, Evidence>();
  private visible = new Map<string, Map<string, Set<string>>>();

  issue(text: string, prompt: string, toolCallId: string, toolName: string, owner = PARENT): string {
    const marker = randomUUID();
    const marked = `${text}\n\n[asterdesk-instruction-review:${marker}]`;
    this.issued.set(marker, { owner, toolCallId, toolName, prompt, text: marked });
    // Old receipts may be re-discovered safely; never retain an unbounded ledger.
    if (this.issued.size > 1024) {
      const oldest = this.issued.keys().next().value;
      if (oldest !== undefined) this.issued.delete(oldest);
    }
    return marked;
  }

  /** A clipping exemption is authority-owned; marker-shaped model text is not enough. */
  preservesToolResultText(
    message: Pick<ToolResultMessage, "toolCallId" | "toolName" | "isError">,
    text: string,
    owner = PARENT,
  ): boolean {
    if (!message.isError || Buffer.byteLength(text, "utf8") > MAX_PRESERVED_RECEIPT_BYTES) return false;
    const receipt = this.receipt(text, message.toolCallId, message.toolName, owner);
    return receipt !== undefined;
  }

  private receipt(text: string, toolCallId: string, toolName: string, owner: string): Evidence | undefined {
    const marker = /\[asterdesk-instruction-review:([a-f0-9-]+)\]$/.exec(text)?.[1];
    const receipt = marker ? this.issued.get(marker) : undefined;
    return receipt?.owner === owner && receipt.toolCallId === toolCallId &&
      receipt.toolName === toolName && receipt.text === text ? receipt : undefined;
  }

  observe(context: Context, owner = PARENT, systemInstructions?: string): void {
    const visible = new Map<string, Set<string>>();
    const credit = (prompt: string, text: string) => {
      const sources = visible.get(prompt) ?? new Set<string>();
      sources.add(text);
      visible.set(prompt, sources);
    };
    if (systemInstructions && (context.systemPrompt ?? getCurrentSystemPrompt(context.messages)).includes(systemInstructions)) credit(systemInstructions, systemInstructions);
    const calls = new Map<string, string>();
    for (const message of context.messages) {
      if (message.role === "assistant") {
        calls.clear();
        for (const block of message.content) if (block.type === "toolCall") calls.set(block.id, block.name);
      } else if (message.role === "toolResult") {
        const toolName = calls.get(message.toolCallId);
        calls.delete(message.toolCallId);
        if (!message.isError || toolName !== message.toolName) continue;
        for (const block of message.content) {
          if (block.type !== "text") continue;
          const receipt = this.receipt(block.text, message.toolCallId, toolName, owner);
          if (receipt) credit(receipt.prompt, receipt.text);
        }
      }
    }
    // Recompute rather than accumulate: compaction/redaction removes evidence.
    this.visible.set(owner, visible);
  }

  /**
   * Built-in adapters serialize context before onPayload. Credit only unchanged
   * message envelopes, with the complete evidence still present after every
   * callback. Changed/unknown envelopes fail closed instead of guessing role or
   * tool-call provenance across provider-specific rewrites.
   */
  guardRequest(context: Context, options: SimpleStreamOptions, owner = PARENT, systemInstructions?: string): SimpleStreamOptions {
    this.observe(context, owner, systemInstructions);
    const candidates = this.visible.get(owner) ?? new Map<string, Set<string>>();
    this.forgetVisible(owner);
    return { ...options, onPayload: async (payload, model) => {
      this.forgetVisible(owner);
      const before = instructionPayload(payload);
      const snapshot = before === undefined ? undefined : JSON.stringify(before);
      const replacement = await options.onPayload?.(payload, model);
      const final = instructionPayload(replacement === undefined ? payload : replacement);
      const visible = new Map<string, Set<string>>();
      if (snapshot !== undefined && snapshot === JSON.stringify(final)) {
        const strings = payloadStrings(final);
        for (const [prompt, sources] of candidates) {
          if ([...sources].some((text) => strings.some((value) => value.includes(text)))) visible.set(prompt, sources);
        }
      }
      this.visible.set(owner, visible);
      return replacement;
    } };
  }

  has(prompt: string, owner = PARENT): boolean { return this.visible.get(owner)?.has(prompt) ?? false; }
  forgetVisible(owner = PARENT): void { this.visible.delete(owner); }
  clear(): void { this.issued.clear(); this.visible.clear(); }
}

const MESSAGE_PAYLOAD_KEYS = ["messages", "input", "instructions", "system", "contents", "systemInstruction", "system_instruction"] as const;

function instructionPayload(payload: unknown): unknown[] | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (!MESSAGE_PAYLOAD_KEYS.some((key) => key in record)) return undefined;
  return MESSAGE_PAYLOAD_KEYS.map((key) => record[key]);
}

function payloadStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(payloadStrings);
  if (value && typeof value === "object") return Object.values(value).flatMap(payloadStrings);
  return [];
}

/** Bound the wait to the RPC budget and stop locally on a tool/session abort. */
export async function waitForInstructionResolution<T>(pending: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error("Instruction preflight cancelled");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error("Instruction preflight cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new Error("Instruction preflight deadline exceeded")), timeoutMs);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}
