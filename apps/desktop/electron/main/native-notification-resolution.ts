import { IPC } from "@asterdesk/shared";

const resolutionFields = new Map<string, "requestId" | "proposalId">([
  [IPC.invoke.toolResolvePermission, "requestId"],
  [IPC.invoke.askToolResolve, "requestId"],
  [IPC.invoke.plansResolve, "proposalId"],
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Observe successful existing IPC replies without changing approval semantics. */
export function observeNativeNotificationResolution(
  channel: string,
  args: readonly unknown[],
  result: unknown,
  dismiss: ((requestId: string) => void) | undefined,
): void {
  const field = resolutionFields.get(channel);
  if (!field || !dismiss || (isRecord(result) && result.ok === false)) return;
  const input = args[0];
  if (!isRecord(input)) return;
  const id = input[field];
  if (typeof id === "string" && id.trim()) dismiss(id);
}
