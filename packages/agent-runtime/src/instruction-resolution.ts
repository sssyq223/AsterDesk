import { randomUUID } from "node:crypto";

export type InstructionResolution<T> = {
  pending: Promise<T>;
  cancel(): void;
};

/** One host approval per real resolution; cache entries keep this exact handle. */
export function createInstructionResolution<T>(
  resolve: (requestId: string) => Promise<T>,
  cancelRemote: (requestId: string) => Promise<unknown>,
  onFailure: (error: unknown) => T,
): InstructionResolution<T> {
  const requestId = randomUUID();
  let settled = false;
  let cancelled = false;
  let rejectCancellation!: (error: Error) => void;
  const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
  const cancelHost = () => {
    if (settled || cancelled) return;
    cancelled = true;
    // A closed host cannot acknowledge cancellation. Never leave its rejection
    // unhandled; the local operation remains cancelled regardless of transport.
    void Promise.resolve().then(() => cancelRemote(requestId)).catch(() => undefined);
  };
  const cancel = () => {
    if (settled || cancelled) return;
    cancelHost();
    rejectCancellation(new Error("Instruction preflight cancelled"));
  };
  const remote = Promise.resolve().then(() => resolve(requestId)).catch((error: unknown) => {
    cancelHost();
    return onFailure(error);
  });
  const pending = Promise.race([remote, cancellation]).finally(() => { settled = true; });
  return { pending, cancel };
}
