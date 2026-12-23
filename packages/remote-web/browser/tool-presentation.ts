import {
  getBashTaskAction, getBrowserToolAction, getBrowserToolTitle,
  getProcessToolAction, getSessionTaskAction,
  getToolAction, getToolSummary, getToolSummaryKey,
  isToolRunning, type ToolLifecycle,
} from "@asterdesk/chat-ui/transcript";
import { mobileToolName } from "../src/tool-label";

type LabelPair = readonly [completed: string, running: string];
const processLabels = {
  start: ["已启动后台进程", "正在启动后台进程"],
  status: ["已查询后台进程", "正在查询后台进程"],
  logs: ["已读取进程日志", "正在读取进程日志"],
  stop: ["已请求停止后台进程", "正在停止后台进程"],
  list: ["已列出后台进程", "正在列出后台进程"],
} satisfies Record<string, LabelPair>;
const bashLabels = {
  wait: ["已读取命令结果", "正在等待命令结果"],
  status: ["已查询命令状态", "正在查询命令状态"],
  stop: ["已请求停止命令", "正在停止命令"],
} satisfies Record<string, LabelPair>;
const sessionLabels = {
  models: ["已查看可用模型", "正在查看可用模型"],
  spawn: ["已启动子智能体任务", "正在启动子智能体任务"],
  send: ["已发送会话消息", "正在发送会话消息"],
  status: ["已查看任务状态", "正在查看任务状态"],
  list: ["已查看会话列表", "正在查看会话列表"],
  result: ["已读取任务结果", "正在读取任务结果"],
  wait: ["已结束等待任务", "正在等待任务"],
  supervise: ["已发送后续任务", "正在发送后续任务"],
  accept: ["已记录任务验收", "正在记录任务验收"],
  cancel: ["已请求停止任务", "正在请求停止任务"],
} satisfies Record<string, LabelPair>;
const browserLabels = {
  navigate: ["已打开页面", "正在打开页面"],
  snapshot: ["已读取页面结构", "正在读取页面结构"],
  screenshot: ["已截取页面", "正在截取页面"],
  click: ["已点击页面", "正在点击页面"],
  fill: ["已填写页面", "正在填写页面"],
  evaluate: ["已执行页面脚本", "正在执行页面脚本"],
  console: ["已读取控制台", "正在读取控制台"],
  cdp: ["已执行浏览器操作", "正在执行浏览器操作"],
} satisfies Record<string, LabelPair>;

type ToolMessage = ToolLifecycle & { toolName?: string; toolArgs?: unknown };

/** Use the desktop's action parsers and summary rules without a desktop store. */
export function mobileToolPresentation(message: ToolMessage, showPurpose = true): { label: string; summary: string; running: boolean } {
  const { toolName, toolArgs } = message;
  const running = isToolRunning(message);
  const process = getProcessToolAction(toolName, toolArgs);
  const bash = getBashTaskAction(toolName, toolArgs);
  const session = getSessionTaskAction(toolName, toolArgs);
  const browser = getBrowserToolAction(toolName, toolArgs);
  const pair = process ? processLabels[process] : bash ? bashLabels[bash]
    : session ? sessionLabels[session] : browser ? browserLabels[browser]
    : getToolAction(toolName?.split(/[.:/]/).pop()) === "read" ? ["已读取文件", "正在阅读文件"] : null;
  const name = mobileToolName(toolName);
  const label = (showPurpose && getBrowserToolTitle(toolName, toolArgs)) || (pair ? pair[running ? 1 : 0]
    : name === "调用工具" ? (running ? "正在调用工具" : "已调用工具")
    : `${running ? "正在" : "已"}${name}`);
  // IDs and raw argument envelopes stay in the user-opened details. Only an
  // explicitly recognized summary is eligible for the single-line row preview.
  let args = toolArgs;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { args = undefined; }
  }
  const summary = process || bash || session || browser || getToolSummaryKey(toolName, args)
    ? getToolSummary(toolName, args) : "";
  return { label, summary, running };
}

/**
 * Pending tools own the live header; every settled batch keeps the latest
 * tool's icon so the header follows the tool that actually ran last instead
 * of falling back to the generic wrench.
 */
export function mobileToolActivityPresentation(messages: readonly ToolMessage[], _live = false) {
  const current = [...messages].reverse().find(message => isToolRunning(message));
  const latest = messages[messages.length - 1];
  const presentation = current ? mobileToolPresentation(current) : undefined;
  return {
    running: !!current,
    headerTool: current || latest,
    label: presentation ? [presentation.label, presentation.summary].filter(Boolean).join(" · ")
      : [...new Set(messages.map(message => mobileToolPresentation(message, false).label))].join("、"),
  };
}
