import type { AssistantReportTarget, SessionCollaborationMessage, SessionCollaborationSummary } from "@asterdesk/shared";

type Host = { call<T>(method: string, input: unknown): Promise<T> };
export async function readOwnedReportReceipt(host: Host, owner: string, target: AssistantReportTarget) {
  const { message } = await host.call<{ message?: SessionCollaborationMessage }>("session.collaboration.result", { sessionId: target.sessionId, messageId: target.messageId });
  if (!message || message.id !== target.messageId || message.targetSessionId !== target.sessionId || message.sourceSessionId !== owner || message.kind !== "task") {
    throw Error("只能为当前助手自己派发的任务登记进展汇报；请核对会话与任务回执");
  }
  return message;
}

/** Read one owned receipt, never transcript history or model output as instructions. */
export async function prepareProgressReport(host: Host, owner: string, target: AssistantReportTarget, title: string, now: number, readStatus?: (sessionId: string, messageId?: string) => Promise<SessionCollaborationSummary>): Promise<string> {
  const message = await readOwnedReportReceipt(host, owner, target);
  const labels: Record<string, string> = { queued: "等待执行", running: "进行中", completed: "执行已结束，验收结果需核对", failed: "失败", cancelled: "已取消", interrupted: "执行中断，等待确认" };
  let status = labels[message.status] ?? "状态待核实";
  let needs = message.status === "interrupted" ? "需要确认是否继续；本次汇报不会自动重启任务。" : "当前回执未提供明确待确认事项。";
  let blocker = "当前回执未提供明确阻碍；不代表没有阻碍。";
  if (message.status === "running" && message.turnId) {
    try {
      const live = readStatus ? await readStatus(target.sessionId, target.messageId) : await host.call<SessionCollaborationSummary>("session.collaboration.status", { sessionId: target.sessionId, messageId: target.messageId });
      if (live.activity?.state === "retrying" && live.activity.messageId === message.id && live.activity.turnId === message.turnId) {
        status = "连接异常，正在重试"; blocker = "模型连接暂不可用，工作会话正在重试。";
      } else if (live.status === "waiting_permission") {
        const matchesReceipt = live.result?.messageId === message.id && live.result.turnId === message.turnId && live.result.status === "running";
        needs = matchesReceipt
          ? "本任务正在等待权限/审批确认，请打开工作会话处理。"
          : "工作会话存在待确认状态，请打开会话核对是否属于本任务。";
      }
    } catch { blocker = "实时状态暂不可用，以上为已保存的任务状态。"; }
  }
  if (message.status === "completed" && message.taskOutcome?.state === "paused") {
    status = "已暂停"; needs = "等待你决定是否继续；不会因定时汇报自动恢复。";
  }
  if (message.status === "failed") blocker = "任务执行失败，请打开工作会话核对原因；本次汇报不会自动重试任务。";
  const summary = (message.taskOutcome?.state === "paused" ? message.taskOutcome.note : message.result)?.trim().slice(0, 1800);
  return [
    `进展汇报：${title.slice(0, 200)}`,
    `状态：${status}`,
    `观察时间：${new Date(now).toLocaleString()}`,
    `回执更新时间：${message.updatedAt}`,
    `阻碍：${blocker}`,
    `待确认：${needs}`,
    summary ? `工作会话提供的摘要（未独立验证）：\n${summary}` : "进度：尚无可用结果摘要，本次没有读取完整会话。",
    "说明：执行结束不等于测试或评审通过；这里只汇报状态，不启动新任务。",
  ].join("\n\n");
}
