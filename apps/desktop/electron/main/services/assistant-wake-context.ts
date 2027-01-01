import type { WakeContext } from "./assistant-wake-schedule";

type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Receipt = { seq: number; messageId: string; ownerOrigin: string; createdAt: number };
/** Bind idle time to the Host receipt, not model text or assistant/tool timestamps.
 * The scheduler rechecks the receipt/history before launch and atomic publication. */
export async function readAssistantIdleContext(host: Host, sessionId: string, now: number): Promise<WakeContext> {
  const context = await host.call<WakeContext>("session.wakeContext", { sessionId });
  if (!Number.isSafeInteger(context?.ownerSeq) || context.ownerSeq < 0 || !Number.isSafeInteger(context.latestOwnerSeq) || context.latestOwnerSeq < context.ownerSeq || !Array.isArray(context.messages) || typeof context.historyRevision !== "string" || !context.historyRevision) throw Error("Invalid Host idle context");
  // Never accept an injected receipt timestamp from another context surface.
  const result = { ...context, ownerReceivedAt: undefined };
  if (!context.ownerSeq) return result;
  const page = await host.call<{ inputs: Receipt[] }>("session.listOwnerInputs", { sessionId, afterSeq: context.ownerSeq - 1, limit: 1 });
  const receipt = page?.inputs?.[0];
  if (!receipt || receipt.seq !== context.ownerSeq || !["desktop-owner", "remote-owner"].includes(receipt.ownerOrigin) || !Number.isSafeInteger(receipt.createdAt) || receipt.createdAt < 0 || receipt.createdAt > now || !context.messages.some(message => message.id === receipt.messageId && message.role === "user" && message.status === "complete" && !message.sessionMessage && !message.command)) return result;
  return { ...context, ownerReceivedAt: receipt.createdAt };
}
