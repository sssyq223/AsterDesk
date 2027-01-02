import type { AssistantMessage } from "@earendil-works/pi-ai";
import { assistantContent, isRecord } from "./agent-messages.js";
import type { SubagentRunResult } from "./subagent.js";

/** The report is the only thing that enters the parent's context; keep it
 * from becoming the context problem delegation was supposed to avoid. */
export const MAX_SUBAGENT_REPORT_CHARS = 12_000;
/**
 * A `TaskWait` result is the parent's context; like a delegate's report, it
 * must not become the context problem delegation exists to avoid.
 */
const MAX_TASKWAIT_RESULT_CHARS = 50_000;

type Failure = NonNullable<SubagentRunResult["error"]>;

// Never expose provider payloads, exception messages, network details or stacks.
const reasons: Record<string, string> = {
  SUBAGENT_MALFORMED_TOOL_CALL: "The model repeatedly returned invalid tool calls. No rejected call was executed.",
  SUBAGENT_RESUME_RESPONSE_FAILED: "The first response after resuming failed before any new tool ran. The cause could not be classified.",
  UNKNOWN_ERROR: "The failure could not be classified. Automatic retries stopped.",
  SUBAGENT_NO_REPORT: "The subagent finished without a usable report.",
  SUBAGENT_OUTPUT_TRUNCATED: "The subagent reached the model output limit before finishing. The partial report is preserved below.",
  SUBAGENT_UNKNOWN_FAILURE: "The subagent failed for an undetermined reason.",
  SUBAGENT_TIMEOUT: "The subagent timed out.",
  SUBAGENT_IDLE_TIMEOUT: "The subagent timed out while idle.",
  SUBAGENT_DURATION_TIMEOUT: "The subagent exceeded its time limit.",
  UNEXPECTED_DELEGATION_REJECTION: "The subagent stopped unexpectedly after starting.",
  PROVIDER_RATE_LIMITED: "The model service rate limited requests.",
  PROVIDER_UNAUTHORIZED: "The model service denied authorization.",
  PROVIDER_QUOTA_EXHAUSTED: "The model service quota was exhausted.",
  PROVIDER_REQUEST_INVALID: "The model service rejected the request.",
  PROVIDER_ENDPOINT_NOT_FOUND: "The model endpoint was not found.",
  PROVIDER_ERROR: "The model service could not complete the request.",
  MODEL_NOT_CONFIGURED: "The configured model was unavailable.",
  NETWORK_CONFIGURATION_ERROR: "The network configuration prevented the request.",
  NETWORK_ERROR: "A network error interrupted the model request.",
  STREAM_FAILED: "The model stream ended before the response completed.",
  CONTEXT_COMPACTION_FAILED: "The working context could not be compacted.",
  CONTEXT_TOO_LARGE: "The supplied context exceeds the model's context window.",
  PAYLOAD_TOO_LARGE: "The request exceeded the service size limit.",
  HOST_OVERLOADED: "The host was overloaded.",
  HOST_UNAVAILABLE: "The host was unavailable.",
  TIMEOUT: "The request timed out.",
  INTERNAL: "An internal error interrupted the delegation.",
};

export function safeDelegationFailure(code?: string): Failure {
  const known = code && Object.hasOwn(reasons, code) ? code : "SUBAGENT_UNKNOWN_FAILURE";
  return { code: known, message: reasons[known] };
}

// Responses signs progress and final text separately. An opaque legacy
// signature is not a phase marker and must not hide normal assistant prose.
function commentary(signature?: string): boolean {
  if (typeof signature !== "string" || !signature.startsWith("{")) return false;
  try {
    const value: unknown = JSON.parse(signature);
    return isRecord(value) && value.v === 1 && value.phase === "commentary";
  } catch {
    return false;
  }
}

export function reportText(message?: AssistantMessage, error = message?.errorMessage): string {
  if (!message) return "";
  if (message.stopReason === "toolUse") return "";
  // Length-limited tool calls still carry the partial answer preceding them.
  if (message.stopReason === "stop" && Array.isArray(message.content) && message.content.some(part => part?.type === "toolCall")) return "";
  const blocks = Array.isArray(message.content)
    ? message.content.filter(part => part?.type !== "text" || !commentary(part.textSignature))
    : message.content;
  const text = assistantContent(blocks).text.trim();
  const raw = typeof error === "string" ? error.trim() : "";
  return raw && text.includes(raw) ? "" : text;
}

function boundedReport(value: string): string {
  const text = value.trim();
  if (text.length <= MAX_SUBAGENT_REPORT_CHARS) return text;
  const marker = "\n\n[subagent report truncated]\n\n";
  const available = MAX_SUBAGENT_REPORT_CHARS - marker.length;
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** Grade only the current run's assistant body, before adding host diagnostics. */
export function delegationReport(
  run: Pick<SubagentRunResult, "agentName" | "turns" | "status" | "modelFailures">,
  output: string,
  cause?: Pick<Failure, "code">,
): Pick<SubagentRunResult, "status" | "reportKind" | "report" | "error"> {
  const body = output.trim();
  const emptySuccess = run.status === "completed" && !body;
  const status = emptySuccess ? "failed" : run.status;
  const reportKind = !body ? "diagnostic" : status === "completed" ? "final" : "partial";
  const code = emptySuccess ? "SUBAGENT_NO_REPORT" : cause?.code;
  const error = status === "failed" || status === "timed_out"
    ? safeDelegationFailure(code ?? (status === "timed_out" ? "SUBAGENT_TIMEOUT" : undefined))
    : undefined;
  const parts: string[] = [];
  if (error) parts.push(`The ${run.agentName} subagent failed after ${run.turns} turn(s): ${error.message}`);
  if (status === "aborted") parts.push(`The ${run.agentName} subagent was aborted after ${run.turns} turn(s).`);
  for (const failure of run.modelFailures ?? []) {
    parts.push(`Model ${failure.model} failed (${failure.code}): ${failure.message}`);
  }
  if (reportKind === "partial") parts.push("Its last output was:");
  if (body) parts.push(body);
  return { status, reportKind, report: boundedReport(parts.join("\n\n")), ...(error ? { error } : {}) };
}

/** Older runs can omit the grade. Never infer useful work from diagnostic prose. */
export function terminalDelegationResult(result: SubagentRunResult): SubagentRunResult {
  const { error, ...run } = result;
  const legacyDiagnostic = !run.reportKind && error?.message && run.report.includes(error.message);
  if (!run.report.trim() || legacyDiagnostic || (run.status === "completed" && run.reportKind === "diagnostic")) {
    return { ...run, ...delegationReport(run, "", error) };
  }
  return error ? { ...run, error: safeDelegationFailure(error.code) } : run;
}

export function reportMetadata(result?: SubagentRunResult) {
  return {
    ...(result?.reportKind ? { reportKind: result.reportKind } : {}),
    ...(result?.error ? { error: result.error } : {}),
  };
}

/** Join delegation results into one bounded text block for the model. */
export function formatDelegationResults(
  results: Array<{ delegationId: string; agent: string; status: string; report: string } & Pick<SubagentRunResult, "reportKind" | "error">>,
  note?: string,
): { text: string; includedDelegationIds: Set<string> } {
  const parts: string[] = [];
  const includedDelegationIds = new Set<string>();
  let total = 0;
  let omitted = 0;
  for (const result of results) {
    const kind = result.reportKind ? ` reportKind=${result.reportKind}` : "";
    const code = result.error ? ` error=${result.error.code}` : "";
    const block = `## ${result.agent} (${result.delegationId}) — ${result.status}${kind}${code}\n${result.report}`;
    if (total + block.length > MAX_TASKWAIT_RESULT_CHARS) {
      omitted += 1;
      continue;
    }
    parts.push(block);
    includedDelegationIds.add(result.delegationId);
    total += block.length + 2;
  }
  if (omitted > 0) {
    parts.push(
      `[${omitted} more result${omitted === 1 ? "" : "s"} omitted to protect this context; call TaskWait with their delegationIds to re-read one.]`,
    );
  }
  return {
    text: [note, ...parts].filter((part) => part?.trim()).join("\n\n"),
    includedDelegationIds,
  };
}
