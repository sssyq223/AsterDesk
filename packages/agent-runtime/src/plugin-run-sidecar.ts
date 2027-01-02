/** One start, one result, then exit. Stdout is exclusively bounded NDJSON. */
import { randomUUID } from "node:crypto";
import { OAUTH_AUTH_KIND } from "@asterdesk/shared";
import type { ModelAuth } from "@earendil-works/pi-ai";
import { IsolatedPluginRun } from "./plugin-run.js";
import { isRecord, RUN_LIMITS, validateRunStart, type RunMessage, type RunOutbound, type RunResult, type RunToolResult } from "./plugin-run-protocol.js";

let run: IsolatedPluginRun | undefined;
let started = false;
let finishing = false;
let buffer = Buffer.alloc(0);
let pendingTool: { id: string; resolve: (value: RunToolResult) => void; reject: (error: Error) => void } | undefined;
let pendingAuth: { id: string; resolve: (value: ModelAuth) => void; reject: (error: Error) => void } | undefined;

function output(message: RunOutbound): void {
  if (finishing) return;
  const frame = JSON.stringify(message) + "\n";
  if (Buffer.byteLength(frame) > RUN_LIMITS.frameBytes || process.stdout.writableLength + Buffer.byteLength(frame) > 2 * RUN_LIMITS.frameBytes) {
    throw new Error("OUTPUT_LIMIT");
  }
  process.stdout.write(frame);
}
function cancelPending(): void {
  const error = new Error("RUN_CANCELLED");
  const tool = pendingTool;
  const auth = pendingAuth;
  pendingTool = undefined;
  pendingAuth = undefined;
  tool?.reject(error);
  auth?.reject(error);
}
function shutdown(): void {
  if (!run) { cleanup(); finishing = true; process.exitCode = 0; process.stdin.destroy(); process.stdout.end(); return; }
  run.stop();
  cancelPending();
}
function fault(): void {
  if (!run) { cleanup(); finishing = true; process.exitCode = 1; process.stdin.destroy(); process.stdout.end(); return; }
  run.stop("failed");
  cancelPending();
}
function cleanup(): void {
  process.stdin.off("data", receive);
  process.stdin.off("end", shutdown);
  process.stdin.off("close", shutdown);
  process.stdin.off("error", fault);
  process.stdin.pause();
  process.off("SIGINT", shutdown);
  process.off("SIGTERM", shutdown);
  process.off("SIGHUP", shutdown);
  process.off("uncaughtException", fault);
  process.off("unhandledRejection", fault);
  buffer = Buffer.alloc(0);
  cancelPending();
}
function finish(result: RunResult): void {
  if (finishing) return;
  cleanup();
  finishing = true;
  const frame = JSON.stringify({ type: "result", result }) + "\n";
  // The run text and pending IDs are bounded independently below the frame cap.
  // Let pending fetch/abort microtasks settle before Node closes native handles.
  process.stdout.end(frame, () => { process.exitCode = 0; process.stdin.destroy(); });
}
function receive(chunk: Buffer): void {
  if (finishing) return;
  let offset = 0;
  // Never accumulate an unbounded line, including a chunk with many small frames.
  while (offset < chunk.length && !finishing) {
    const newline = chunk.indexOf(10, offset);
    const end = newline < 0 ? chunk.length : newline;
    if (buffer.length + end - offset > RUN_LIMITS.frameBytes) { fault(); return; }
    buffer = Buffer.concat([buffer, chunk.subarray(offset, end)]);
    if (newline < 0) return;
    const frame = buffer;
    buffer = Buffer.alloc(0);
    offset = newline + 1;
    try { dispatch(JSON.parse(frame.toString("utf8"))); }
    catch { fault(); return; }
  }
}
function dispatch(frame: unknown): void {
  if (!isRecord(frame) || finishing) throw new Error("INVALID_FRAME");
  if (frame.type === "start") {
    if (started) throw new Error("ALREADY_STARTED");
    try { validateRunStart(frame); }
    catch {
      if (typeof frame.runId !== "string" || !/^[\w-]{1,128}$/.test(frame.runId)) throw new Error("INVALID_START");
      finish({ runId: frame.runId, text: "", stopReason: "failed", turns: 0, toolCalls: 0,
        usage: { inputTokens: 0, outputTokens: 0, incomplete: false },
        error: { code: "INVALID_SETUP", stage: "setup", retryable: false }, pendingMessageCount: 0, undeliveredMessageIds: [] });
      return;
    }
    started = true;
    const provider = { ...frame.provider };
    const start = frame;
    if (provider.authKind === OAUTH_AUTH_KIND) {
      Object.assign(provider, { resolveAuth: () => new Promise<ModelAuth>((resolve, reject) => {
        if (!run || run.signal.aborted || pendingAuth) { reject(new Error("AUTH_UNAVAILABLE")); return; }
        const id = randomUUID();
        pendingAuth = { id, resolve, reject };
        try { output({ type: "auth", id }); } catch (error) { pendingAuth = undefined; reject(error); }
      }) });
    }
    run = new IsolatedPluginRun({
      start, provider,
      onEvent: event => output({ type: "event", event }),
      executeTool: async (_callId, name, args, signal) => new Promise<RunToolResult>((resolve, reject) => {
        if (signal.aborted || pendingTool) { reject(new Error("TOOL_UNAVAILABLE")); return; }
        const id = randomUUID();
        pendingTool = { id, resolve, reject };
        try { output({ type: "tool", id, name, args }); } catch (error) { pendingTool = undefined; reject(error); }
      }),
    });
    run.signal.addEventListener("abort", cancelPending, { once: true });
    void run.run().then(finish, fault);
    return;
  }
  if (!run) throw new Error("NOT_STARTED");
  if (frame.type === "control") {
    switch (frame.action) {
      case "stop": run.stop(); return;
      case "pause": run.pause(); return;
      case "resume": run.resume(); return;
      case "send": {
        if (!Array.isArray(frame.messages) || frame.messages.some(m => !isRecord(m) || typeof m.id !== "string" || m.role !== "user" || typeof m.content !== "string")) throw new Error("INVALID_SEND");
        const receipt = run.send(frame.messages as RunMessage[]);
        if (receipt.rejectedIds.length) throw new Error("SEND_REJECTED");
        return;
      }
      default: throw new Error("INVALID_CONTROL");
    }
  }
  if (frame.type === "toolResult") {
    if (!pendingTool || frame.id !== pendingTool.id || !isRecord(frame.result) || typeof frame.result.ok !== "boolean" || !("content" in frame.result)) throw new Error("INVALID_TOOL_RESULT");
    const pending = pendingTool;
    pendingTool = undefined;
    pending.resolve(frame.result as RunToolResult);
    return;
  }
  if (frame.type === "authResult") {
    if (!pendingAuth || frame.id !== pendingAuth.id || !isRecord(frame.auth) || typeof frame.auth.apiKey !== "string") throw new Error("INVALID_AUTH_RESULT");
    const pending = pendingAuth;
    pendingAuth = undefined;
    pending.resolve(frame.auth as ModelAuth);
    return;
  }
  throw new Error("INVALID_FRAME");
}

process.stdin.on("data", receive);
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.stdin.on("error", fault);
process.stdout.on("error", () => { finishing = true; run?.stop("failed"); cleanup(); process.exitCode = 1; process.stdin.destroy(); });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
process.on("uncaughtException", fault);
process.on("unhandledRejection", fault);
process.stdin.resume();
