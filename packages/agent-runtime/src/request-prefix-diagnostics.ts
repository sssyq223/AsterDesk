import { createHmac, randomBytes } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { RequestContextReductionDiagnostics } from "./request-context-reduction.js";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGES = 4096;

type Digest = { hash: string; bytes: number };
type Snapshot = {
  request: number;
  identity: string;
  system: Digest;
  tools: Digest;
  messages: Digest[];
  messageCount: number;
  complete: boolean;
};
export type RequestPrefixState = {
  mode: "agent" | "plan" | "goal";
  activeTools: number;
  generation: number;
  reduction?: RequestContextReductionDiagnostics;
};

/** Optional, runtime-owned metadata only. No bodies, headers or identifiers leave here. */
export class RequestPrefixDiagnostics {
  private readonly key = randomBytes(32);
  private readonly runtime = randomBytes(8).toString("hex");
  private previous?: Snapshot;
  private sequence = 0;
  private closed = false;

  constructor(private readonly write: (line: string) => void) {}

  private digest(value: unknown): Digest {
    const json = JSON.stringify(value) ?? "null";
    return { hash: createHmac("sha256", this.key).update(json).digest("hex"), bytes: Buffer.byteLength(json) };
  }

  private emit(record: object): void {
    if (this.closed) return;
    try {
      this.write(`[agent-runtime] request-prefix ${JSON.stringify({ runtime: this.runtime, ...record })}\n`);
    } catch {
      // A closed/backpressured diagnostic sink must not affect a request.
    }
  }

  /** Observe the serialized adapter body immediately before transport dispatch. */
  request(body: unknown, identity: readonly string[], state: RequestPrefixState): number {
    const request = ++this.sequence;
    if (this.closed) return request;
    try {
      if (typeof body !== "string" || Buffer.byteLength(body) > MAX_BODY_BYTES) {
        this.previous = undefined;
        this.emit({ kind: "request", request, inspected: false });
        return request;
      }
      const payload: unknown = JSON.parse(body);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Unsupported body");
      const record = payload as Record<string, unknown>;
      const values = [record.messages, record.input, record.contents].find(Array.isArray) as unknown[] | undefined;
      if (!values) throw new Error("Unsupported messages");
      const messages = values.slice(0, MAX_MESSAGES).map(value => this.digest(value));
      const system = this.digest([record.system ?? null, record.instructions ?? null, record.systemInstruction ?? null,
        values.filter(value => value && typeof value === "object" && "role" in value
          && (value.role === "system" || value.role === "developer"))]);
      const tools = this.digest(record.tools ?? null);
      const current: Snapshot = { request, identity: this.digest(identity).hash, system, tools, messages,
        messageCount: values.length, complete: values.length <= MAX_MESSAGES };
      const previous = this.previous?.identity === current.identity ? this.previous : undefined;
      let shared = 0;
      if (previous) {
        while (shared < Math.min(previous.messages.length, messages.length)
          && previous.messages[shared].hash === messages[shared].hash) shared++;
      }
      this.previous = current;
      // All output fields are selected here; never spread external objects.
      this.emit({
        kind: "request", request, inspected: true, identity: current.identity,
        bodyBytes: Buffer.byteLength(body), bodyHash: this.digest(body).hash,
        system, tools, messageCount: values.length,
        messagesHash: this.digest(values).hash,
        comparison: previous ? {
          previousRequest: previous.request,
          complete: previous.complete && current.complete,
          systemChanged: previous.system.hash !== system.hash,
          toolsChanged: previous.tools.hash !== tools.hash,
          previousMessages: previous.messageCount,
          sharedMessages: shared,
          sharedMessageBytes: messages.slice(0, shared).reduce((sum, message) => sum + message.bytes, 0),
          firstChangedMessage: shared < Math.min(previous.messages.length, messages.length) ||
            (current.complete && messages.length < previous.messageCount) ? shared : null,
        } : null,
        state: { mode: state.mode, activeTools: state.activeTools, generation: state.generation,
          ...(state.reduction ? { reduction: {
            applied: state.reduction.applied, originalTokens: state.reduction.originalTokens,
            reducedTokens: state.reduction.reducedTokens, toolResultsShortened: state.reduction.toolResultsShortened,
            thinkingBlocksRemoved: state.reduction.thinkingBlocksRemoved,
          } } : {}),
        },
      });
    } catch {
      this.previous = undefined;
      this.emit({ kind: "request", request, inspected: false });
    }
    return request;
  }

  response(request: number, status: number | undefined): void {
    this.emit({ kind: "response", request, status: status ?? null });
  }

  usage(request: number, usage: Usage, stopReason: string): void {
    // stopReason is provider-derived; log a fixed vocabulary only.
    this.emit({ kind: "usage", request,
      outcome: ["stop", "toolUse", "length", "error", "aborted"].includes(stopReason) ? stopReason : "other",
      input: count(usage.input), output: count(usage.output), cacheRead: count(usage.cacheRead), cacheWrite: count(usage.cacheWrite) });
  }

  dispose(): void {
    this.closed = true;
    this.previous = undefined;
    this.key.fill(0);
  }
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function requestPrefixDiagnosticsFromEnvironment(): RequestPrefixDiagnostics | undefined {
  if (process.env.ASTERDESK_REQUEST_DIAGNOSTICS !== "1") return undefined;
  return new RequestPrefixDiagnostics(line => {
    if (!process.stderr.writableNeedDrain) process.stderr.write(line);
  });
}
