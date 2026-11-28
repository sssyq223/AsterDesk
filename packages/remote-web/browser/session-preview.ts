import type { RacpSession } from "@asterdesk/shared";
import { mobileToolPresentation } from "./tool-presentation";

/** Use the same operation labels and summaries as the transcript tool rows. */
export function sessionActivityPreview(activity: RacpSession["activity"]): string {
  if (activity?.kind === "provider") return activity.phase === "retrying" ? `正在重连 · 第 ${activity.attempt} 次` : "等待模型响应";
  if (activity?.kind === "assistant") return activity.text;
  if (activity?.kind !== "tools") return "";
  return activity.tools.map(tool => {
    const { label, summary } = mobileToolPresentation({ ...tool, toolStatus: tool.status });
    return summary ? label + " · " + summary : label;
  }).join("、");
}
