export type SidebarSessionStatus =
  | "running"
  | "selected"
  | "completed"
  | "failed"
  | "permission"
  | "confirmation";
export type SidebarSessionOutcome = Extract<
  SidebarSessionStatus,
  "completed" | "failed"
>;

export { latestSessionOutcomes } from "@asterdesk/shared";

export function sidebarSessionStatus({
  running,
  selected,
  outcome,
  hasPendingPermission,
  hasPendingAsk,
}: {
  running: boolean;
  selected: boolean;
  outcome?: "completed" | "failed";
  hasPendingPermission?: boolean;
  hasPendingAsk?: boolean;
}): SidebarSessionStatus | null {
  if (hasPendingPermission) return "permission";
  if (hasPendingAsk) return "confirmation";
  if (running) return "running";
  if (selected) return "selected";
  return outcome ?? null;
}
