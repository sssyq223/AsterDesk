import type { RacpSession } from "@asterdesk/shared";

export type SessionStateBadge = { kind: string; label: string };

/** Current activity wins over the previous result; idle alone proves nothing. */
export function sessionStateBadge(session: Pick<RacpSession, "status" | "lastTurnStatus">): SessionStateBadge | null {
  const status: string = session.status;
  if (status === "running") return { kind: "running", label: "运行中" };
  if (["waiting_permission", "waiting_approval", "waiting_input"].includes(status)) return { kind: "waiting", label: "待确认" };
  if (status === "error") return { kind: "error", label: "失败" };
  if (status === "aborted") return { kind: "stopped", label: "已中断" };
  if (status !== "idle" || !session.lastTurnStatus) return null;
  switch (session.lastTurnStatus) {
    case "completed": return { kind: "completed", label: "已完成" };
    case "failed": return { kind: "error", label: "失败" };
    case "canceled": return { kind: "stopped", label: "已取消" };
    case "interrupted": return { kind: "stopped", label: "已中断" };
  }
}
