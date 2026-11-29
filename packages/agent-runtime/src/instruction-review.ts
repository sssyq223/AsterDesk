import { randomUUID } from "node:crypto";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";

type Evidence = { owner: string; toolCallId: string; toolName: string; prompt: string; text: string };
const PARENT = "parent";
const MAX_PRESERVED_RECEIPT_BYTES = 64 * 1024;

/** Evidence is issued by preflight, then verified in the actor's actual request. */
export class InstructionReview {
  private issued = new Map<string, Evidence>();
  private visible = new Map<string, Set<string>>();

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
    const visible = new Set<string>();
    if (systemInstructions && context.systemPrompt?.includes(systemInstructions)) visible.add(systemInstructions);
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
          if (receipt) visible.add(receipt.prompt);
        }
      }
    }
    // Recompute rather than accumulate: compaction/redaction removes evidence.
    this.visible.set(owner, visible);
  }

  has(prompt: string, owner = PARENT): boolean { return this.visible.get(owner)?.has(prompt) ?? false; }
  forgetVisible(owner = PARENT): void { this.visible.delete(owner); }
  clear(): void { this.issued.clear(); this.visible.clear(); }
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
