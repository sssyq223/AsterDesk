// Internal identity, never a field a caller can supply or persist.
const automatedPrompts = new WeakSet<object>();

export function markAutomationRequest(request: unknown): void {
  if (request && typeof request === "object") automatedPrompts.add(request);
}

export function isAutomationRequest(request: object): boolean {
  return automatedPrompts.has(request);
}
