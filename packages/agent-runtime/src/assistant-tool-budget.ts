import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { isRecord } from "./agent-messages.js";
import { ASSISTANT_MANAGEMENT_TOOLS } from "./assistant-tool-policy.js";

const METERED = new Set<string>([...ASSISTANT_MANAGEMENT_TOOLS, "Read"]);
const SESSION_TASK = "plugin_pi_session_orchestrator_SessionTask";
const SESSION_PAGE = 10;
const SESSION_TITLE = 160;
const REPORT_BYTES = 4 * 1024;
const TURN_BYTES = 64 * 1024;
const TURN_CALLS = 32;
const WRITE_HEADROOM = 8 * 1024;
const RECEIPT_RESERVE = 4 * 1024;
const PARTIAL_RESERVE = 256;

// Only known reads can have their payload omitted. New mutations and unknown
// actions must retain the owner's actual receipt or validation error.
function isRead(name: string, args: unknown): boolean {
  const action = isRecord(args) && typeof args.action === "string" ? args.action : "";
  switch (name) {
    case "Read":
    case "AssistantStatus":
    case "memory_search":
    case "memory_recall":
    case "memory_get":
    case "memory_list":
      return true;
    case "AssistantReminder":
      return ["clock", "get", "list", "count"].includes(action);
    case SESSION_TASK:
      return ["status", "result", "list", "models", "wait"].includes(action);
    default:
      return false;
  }
}

function failed(result: AgentToolResult<unknown>): boolean {
  // Runtime host errors can become isError only later in afterToolCall.
  if ("isError" in result && result.isError === true) return true;
  const details = result.details;
  return isRecord(details) && (details.ok === false || details.isError === true ||
    details.denied === true || details.cancelled === true || Boolean(details.errorCode || details.error));
}

// The plugin returns both host receipts and compatibility views of the same
// delivery. Keep its contract intact for ordinary sessions. A coordinator
// persists only the small exchange it needs, including in tool details.
function sessionTitle(title: unknown) {
  if (typeof title !== "string" || title.length <= SESSION_TITLE) return { title };
  // Inspect only enough UTF-16 units to take 160 whole code points.
  const prefix = Array.from(title.slice(0, SESSION_TITLE * 2)).slice(0, SESSION_TITLE).join("");
  return prefix === title ? { title } : { title: prefix, titleTruncated: true };
}

function workerStatus(value: unknown, accepted = false) {
  if (!isRecord(value)) return value;
  const { report: _report, task: _task, recentExchanges: _exchanges, createdSessions: _links,
    currentTask, result, acceptance, ...worker } = value;
  if (worker.title !== undefined) Object.assign(worker, sessionTitle(worker.title));
  if (isRecord(currentTask)) {
    const { text: _text, ...receipt } = currentTask;
    worker.currentTask = receipt;
  }
  if (isRecord(result)) {
    const { text, ...receipt } = result;
    worker.result = text ? { ...receipt, reportOmitted: true } : receipt;
  }
  if (!accepted && acceptance) worker.acceptance = acceptance;
  return worker;
}

function sliceUtf8(text: string, maxBytes: number, fromEnd = false): string {
  const chars = Array.from(text);
  if (fromEnd) chars.reverse();
  const out: string[] = [];
  let used = 0;
  for (const ch of chars) {
    const b = Buffer.byteLength(ch);
    if (used + b > maxBytes) break;
    out.push(ch);
    used += b;
  }
  if (fromEnd) out.reverse();
  return out.join("");
}

function delivery(value: unknown, finding: boolean) {
  if (!isRecord(value) || !isRecord(value.message)) return value;
  const { content: _content, result, ...message } = value.message;
  if (typeof result === "string" && result) {
    // A prefix can say "done" while the last line names a blocker, so when a
    // finding exceeds REPORT_BYTES keep both a bounded head and trailing tail
    // instead of blanking out the worker report completely.
    if (finding && Buffer.byteLength(result) <= REPORT_BYTES) {
      message.result = result;
    } else if (finding) {
      const marker = "\n…[truncated]…\n";
      const budget = REPORT_BYTES - Buffer.byteLength(marker);
      const headBudget = Math.floor(budget * 0.7);
      const tailBudget = budget - headBudget;
      message.result = `${sliceUtf8(result, headBudget)}${marker}${sliceUtf8(result, tailBudget, true)}`;
      message.reportTruncated = true;
      message.partial = true;
    } else {
      message.reportOmitted = true;
    }
  }
  return { ...value, message };
}

function sessionObservation(value: Record<string, unknown>): unknown {
  switch (value.action) {
    case "list": {
      if (!Array.isArray(value.sessions)) return value;
      const sessions = value.sessions.slice(0, SESSION_PAGE).map((item: unknown) => {
        if (!isRecord(item)) return item;
        const { sessionId, title, status, updatedAt, modelKey } = item;
        return { sessionId, ...sessionTitle(title), status, updatedAt, ...(modelKey ? { modelKey } : {}) };
      });
      const hasMore = value.sessions.length > sessions.length || value.hasMore === true;
      return { action: "list", sessions, hasMore, ...(hasMore && {
        notice: "Recent subset only. Use AssistantStatus sessionQuery for a specific session if authorized.",
      }) };
    }
    case "result":
      return delivery({ ...value, worker: workerStatus(value.worker) }, true);
    case "recordPause":
      return delivery(value, false);
    case "status":
    case "wait":
    case "accept": {
      if (!Array.isArray(value.workers)) return value;
      // An acceptance is a write. Keep every original acceptance receipt once.
      const accepted = value.action === "accept" && Array.isArray(value.acceptances);
      const workers = value.workers.map((worker: unknown) => workerStatus(worker, accepted));
      if (!Array.isArray(value.results)) return { ...value, workers };
      const finding = value.action === "wait" && value.results.length === 1;
      return { ...value, workers, results: value.results.map((entry: unknown) => delivery(entry, finding)) };
    }
    default:
      return value;
  }
}

const partial = Object.freeze({
  limited: "assistant_tool_budget",
  partial: true,
  executed: true,
  reason: "Result omitted. No conclusion about presence or status is supported.",
});

const denied = JSON.stringify({ error: "assistant_tool_budget", executed: false,
  reason: "Tool not run. Stop expanding this turn and report insufficient evidence." });

/** One instance per assistant runtime, shared across model continuations.
 * Meter new model-visible JSON only. History has its own allowance and
 * interaction cards must still deliver the user's response. */
export class AssistantToolBudget {
  private turn = { remaining: TURN_BYTES, calls: 0 };

  clear(): void {
    // Late completions settle against their original turn.
    this.turn = { remaining: TURN_BYTES, calls: 0 };
  }

  wrap(tool: AgentTool): AgentTool {
    if (!METERED.has(tool.name)) return tool;
    return {
      ...tool,
      execute: async (id, args, signal, onUpdate) => {
        signal?.throwIfAborted();
        const turn = this.turn;
        const read = isRead(tool.name, args);
        const reserve = read ? PARTIAL_RESERVE : RECEIPT_RESERVE;
        const headroom = read ? WRITE_HEADROOM : 0;
        // Even a rejected call already appears in the model's output.
        turn.remaining -= Buffer.byteLength(JSON.stringify({ id, name: tool.name, arguments: args }));
        if (turn.calls >= TURN_CALLS - (read ? 1 : 0) || reserve + headroom > turn.remaining) {
          turn.remaining -= Buffer.byteLength(denied);
          throw new Error(denied);
        }
        // Reserve before the first await, including for parallel read batches.
        turn.calls++;
        turn.remaining -= reserve;
        let result: AgentToolResult<unknown>;
        try {
          result = await tool.execute(id, args, signal, onUpdate);
        } catch (error) {
          turn.remaining += reserve - Buffer.byteLength(error instanceof Error ? error.message : String(error));
          throw error;
        }
        if (tool.name === SESSION_TASK && !failed(result) && isRecord(args) &&
            isRecord(result.details) && result.details.action === args.action) {
          const details = sessionObservation(result.details);
          if (details !== result.details) {
            result = { ...result, content: [{ type: "text", text: JSON.stringify(details) }], details };
          }
        }
        const bytes = Buffer.byteLength(JSON.stringify(result.content));
        if (read && !failed(result) && bytes > turn.remaining + reserve - headroom) {
          const content = [{ type: "text" as const, text: JSON.stringify(partial) }];
          turn.remaining += reserve - Buffer.byteLength(JSON.stringify(content));
          return { ...result, content, details: partial };
        }
        // A committed write or an error can exceed its estimate. Retain it
        // verbatim and debit the excess before admitting any further calls.
        turn.remaining += reserve - bytes;
        return result;
      },
    };
  }
}
