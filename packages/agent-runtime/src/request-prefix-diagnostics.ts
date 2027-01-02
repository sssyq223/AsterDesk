import { createHmac, randomBytes } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { RequestContextReductionDiagnostics } from "./request-context-reduction.js";
import { changedFields, fingerprintMessage, fingerprintRequest, summarizeMessage,
  type Digest, type MessageFingerprint } from "./request-prefix-fingerprint.js";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGES = 4096;

function parsePayload(body: string) {
  const payload: unknown = JSON.parse(body);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Unsupported body");
  const record = payload as Record<string, unknown>;
  const messageField = ["messages", "input", "contents"].find(name => Array.isArray(record[name]));
  if (!messageField) throw new Error("Unsupported messages");
  const values = record[messageField] as unknown[];
  return { record, messageField, values };
}

type Snapshot = {
  request: number;
  identity: string;
  system: Digest;
  tools: Digest;
  messages: MessageFingerprint[];
  fields: Readonly<Record<string, Digest>>;
  systems: MessageFingerprint[];
  messageCount: number;
  complete: boolean;
};
export type CompactionPrefix = Pick<Snapshot, "request" | "fields" | "messageCount" | "complete"> & {
  hashes: string[];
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
    return { hash: createHmac("sha256", this.key).update(json).digest("hex").slice(0, 32), bytes: Buffer.byteLength(json) };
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
  request(body: unknown, identity: readonly string[], state: RequestPrefixState, headers?: Headers): number {
    const request = ++this.sequence;
    if (this.closed) return request;
    try {
      if (typeof body !== "string" || Buffer.byteLength(body) > MAX_BODY_BYTES) {
        this.previous = undefined;
        this.emit({ kind: "request", request, inspected: false });
        return request;
      }
      const { record, messageField, values } = parsePayload(body);
      const digest = (value: unknown) => this.digest(value);
      const messages = values.slice(0, MAX_MESSAGES).map(value => fingerprintMessage(value, digest));
      const system = this.digest([record.system ?? null, record.instructions ?? null, record.systemInstruction ?? null,
        values.filter(value => value && typeof value === "object" && "role" in value
          && (value.role === "system" || value.role === "developer"))]);
      const tools = this.digest(record.tools ?? null);
      const current: Snapshot = { request, identity: this.digest(identity).hash, system, tools, messages,
        fields: fingerprintRequest(record, messageField, digest, headers),
        systems: messages.filter(message => message.role === "system" || message.role === "developer"),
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
      if (previous) {
        let sharedSystems = 0;
        while (sharedSystems < Math.min(previous.systems.length, current.systems.length)
          && previous.systems[sharedSystems].hash === current.systems[sharedSystems].hash) sharedSystems++;
        // Separate records keep each line within the Desktop logger's 1,024-character string limit.
        this.emit({ kind: "request-fields", request, previousRequest: previous.request,
          complete: previous.complete && current.complete,
          changed: changedFields(previous.fields, current.fields),
          systems: { previous: previous.systems.length, current: current.systems.length, shared: sharedSystems,
            historicalChanged: previous.complete && current.complete ? sharedSystems < previous.systems.length : null },
        });
        if (shared < Math.min(previous.messages.length, messages.length)
          || (current.complete && messages.length < previous.messageCount)) {
          const before = previous.messages[shared], after = messages[shared];
          const movedTo = before ? messages.findIndex(message => message.hash === before.hash) : -1;
          const replacedFrom = after ? previous.messages.findIndex(message => message.hash === after.hash) : -1;
          this.emit({ kind: "message-diff", request, previousRequest: previous.request, index: shared,
            before: summarizeMessage(before), after: summarizeMessage(after),
            changed: before && after ? changedFields(before.fields, after.fields) : [before ? "deleted" : "added"],
            movedTo: movedTo < 0 ? null : movedTo, replacedFrom: replacedFrom < 0 ? null : replacedFrom,
          });
        }
      }
    } catch {
      this.previous = undefined;
      this.emit({ kind: "request", request, inspected: false });
    }
    return request;
  }

  /** Pin only keyed metadata to the frozen job. Later ordinary turns can run concurrently. */
  baseline(request: number): CompactionPrefix | undefined {
    const prior = this.previous;
    if (!prior || prior.request !== request) return undefined;
    return { request, fields: prior.fields, complete: prior.complete, messageCount: prior.messageCount,
      hashes: prior.messages.map(message => message.hash) };
  }

  /** Observe a summary branch without advancing or clearing the conversation baseline. */
  compaction(body: unknown, headers: HeadersInit | undefined, prior?: CompactionPrefix,
    inputTokens?: number, previousSummaryInPrefix = false): number {
    const request = ++this.sequence;
    if (this.closed) return request;
    const meta = { kind: "compaction-prefix", request, previousRequest: prior?.request ?? null,
      previousInput: count(inputTokens), previousSummaryInPrefix };
    try {
      if (!prior || typeof body !== "string" || Buffer.byteLength(body) > MAX_BODY_BYTES) {
        this.emit({ ...meta, inspected: false });
        return request;
      }
      const { record, messageField, values } = parsePayload(body);
      const fields = fingerprintRequest(record, messageField, value => this.digest(value), new Headers(headers));
      let shared = 0;
      while (shared < Math.min(prior.hashes.length, values.length) &&
        prior.hashes[shared] === this.digest(values[shared]).hash) shared++;
      const changed = changedFields(prior.fields, fields);
      this.emit({ ...meta, inspected: true, complete: prior.complete && values.length <= MAX_MESSAGES,
        previousMessages: prior.messageCount, sharedMessages: shared, messageCount: values.length,
        toolsChanged: changed.includes("tools"), affinityChanged: changed.includes("affinity"), changed,
        bodyBytes: Buffer.byteLength(body) });
    } catch {
      this.emit({ ...meta, inspected: false });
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
