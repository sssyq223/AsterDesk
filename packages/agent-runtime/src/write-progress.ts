import type { AgentEvent } from "@asterdesk/shared";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";

type Progress = Extract<AgentEvent, { type: "write_progress" }>;

const PATH_ARG_KEYS = [
  "path",
  "file_path",
  "filepath",
  "filePath",
  "filename",
  "fileName",
  "file",
] as const;

function displayPath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 256 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  return value.trim() || undefined;
}

function readProgressPath(args: Record<string, unknown>): string | undefined {
  for (const key of PATH_ARG_KEYS) {
    const candidate = displayPath(args[key]);
    if (candidate) return candidate;
  }
  return undefined;
}

/** Pi decodes JSON escapes in partial.arguments. Keep cursors, never the growing snapshot. */
class CallLines {
  private changeIndex = 0;
  private offset = 0;
  lines = 0;

  constructor(readonly id: string, readonly name: Progress["toolName"]) {}

  update(args: Record<string, unknown>): void {
    if (this.name !== "PatchEdit") {
      this.scan(this.name === "Edit" ? args.ops : args.content);
      return;
    }
    const changes = args.changes;
    if (!Array.isArray(changes)) return;
    // Only the last JSON array element can still be growing. Finish it before
    // moving to a new element, whose content starts on its own line.
    for (let i = this.changeIndex; i < changes.length; i++) {
      if (i !== this.changeIndex) {
        this.changeIndex = i;
        this.offset = 0;
      }
      const change = changes[i];
      if (isRecord(change) && change.operation !== "delete") this.scan(change.content);
    }
  }

  private scan(text: unknown): void {
    if (typeof text !== "string" || text.length <= this.offset) return;
    // Count line starts, including blank lines but not a phantom line after a
    // terminal newline. Looking back one character also handles split CRLF.
    for (let i = this.offset; i < text.length; i++) {
      if (i === 0 || text[i - 1] === "\n" || (text[i - 1] === "\r" && text[i] !== "\n")) {
        if (this.name !== "Edit" || text[i] === "+") this.lines++;
      }
    }
    this.offset = text.length;
  }
}

/** One assistant generation, even when a retry reuses the same UI row. */
export class WriteProgress {
  private readonly calls = new Map<number, CallLines>();
  private nextAt = 0;
  private last?: { call: CallLines; lines: number; path?: string };

  constructor(private readonly messageId: string) {}

  update(event: AssistantMessageEvent, now = performance.now()): Progress | undefined {
    if (event.type === "toolcall_start" || event.type === "toolcall_end") {
      this.calls.delete(event.contentIndex);
      return;
    }
    // Sample the latest decoded snapshot, not every token. No trailing timer
    // can outlive cancellation, tool execution or a replacement assistant.
    if (event.type !== "toolcall_delta" || now < this.nextAt) return;
    const block = event.partial.content[event.contentIndex];
    if (block?.type !== "toolCall" || !isRecord(block.arguments)) return;
    const { name, id, arguments: args } = block;
    if (name !== "Write" && name !== "Edit" && name !== "PatchEdit") return;
    let call = this.calls.get(event.contentIndex);
    if (!call || call.id !== id || call.name !== name) {
      call = new CallLines(id, name);
      this.calls.set(event.contentIndex, call);
    }
    call.update(args);
    const lines = call.lines;
    if (!lines) return;
    const path = readProgressPath(args);
    if (this.last?.call === call && this.last.lines === lines && this.last.path === path) return;
    this.nextAt = now + 200;
    this.last = { call, lines, path };
    return { type: "write_progress", messageId: this.messageId, toolCallId: id, toolName: name, lines, ...(path ? { path } : {}) };
  }
}
