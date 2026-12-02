import { createReadStream } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createZstdDecompress } from "node:zlib";
import type { Readable } from "node:stream";
import { readNdjsonLines } from "@asterdesk/shared";
import type {
  ExternalSessionSummary,
  ImportedSession,
  ImportedUiMessage,
  SessionImporter,
} from "./types";
import { importedSessionId, toIso, truncateTitle } from "./types";

/** Run an async mapper with a bounded number of in-flight tasks. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}


const SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
const TARGET_CODEX_TITLE = "修复模型重连占位导致对话上下跳动";
const TARGET_CODEX_THREAD_ID = "01a0e19e-bc66-73a2-8a8d-b2277911f805";
export const CODEX_IMPORT_PROJECT_PATH = "D:\\AsterDesk-worktrees\\git-repo-ui";
const PROJECT_PATH_OVERRIDES: Record<string, string> = {
  [TARGET_CODEX_THREAD_ID]: CODEX_IMPORT_PROJECT_PATH,
};

function isCompressed(filePath: string): boolean {
  return filePath.endsWith(".jsonl.zst");
}

function archiveBaseName(filePath: string): string {
  return path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/, "");
}

function openJsonlStream(filePath: string): Readable {
  const input = createReadStream(filePath);
  return isCompressed(filePath) ? input.pipe(createZstdDecompress()) : input;
}

function readLfJsonl(
  stream: Readable,
  onLine: (line: string) => boolean | void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      reader.close();
      stream.off("error", onError);
      stream.off("end", onEnd);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onError = (error: Error) => finish(error);
    const onEnd = () => finish();
    const reader = readNdjsonLines(stream, (line) => {
      try {
        if (onLine(line) === false) finish();
      } catch (error) {
        finish(error);
      }
    });
    stream.once("error", onError);
    stream.once("end", onEnd);
  });
}

async function readJsonlFile(
  filePath: string,
  onLine: (line: string) => boolean | void,
): Promise<void> {
  const stream = openJsonlStream(filePath);
  try {
    await readLfJsonl(stream, onLine);
  } finally {
    stream.destroy();
  }
}

interface CodexItem {
  type?: string;
  role?: string;
  content?: Array<Record<string, any>>;
  name?: string;
  namespace?: string;
  arguments?: string;
  /** Raw source text of a `custom_tool_call` (`exec` and friends). */
  input?: string;
  call_id?: string;
  output?: unknown;
}

interface ParsedCodexItem {
  item: CodexItem;
  timestamp: string | null;
  ordinal: number | null;
}

interface ParsedCodexFile {
  externalId: string;
  cwd: string | null;
  startedAt: string | null;
  lastAt: string | null;
  historyBaseEndOrdinal: number | null;
  items: ParsedCodexItem[];
}

function itemText(item: CodexItem): string {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .filter(
      (c) =>
        (c.type === "input_text" || c.type === "output_text" || c.type === "text") &&
        typeof c.text === "string",
    )
    .map((c) => c.text)
    .join("\n")
    .trim();
}
/**
 * Namespaced tools read better with their namespace (`clock.sleep`,
 * `agent.codex_apps_open_page`); a bare `name` is already the full tool id.
 */
function toolDisplayName(item: CodexItem): string | undefined {
  if (!item.name) return undefined;
  return item.namespace ? `${item.namespace}.${item.name}` : item.name;
}

/**
 * Tool output arrives as a plain string, as a content-part array (custom tools),
 * or as arbitrary JSON. Flatten every shape to the transcript's text form.
 */
function plainOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output) && output.length > 0) {
    const isTextPart = (part: unknown): part is string | { type: string; text: string } => {
      if (typeof part === "string") return true;
      if (!part || typeof part !== "object") return false;
      const record = part as { type?: unknown; text?: unknown };
      return (record.type === "input_text" || record.type === "output_text" || record.type === "text")
        && typeof record.text === "string";
    };
    // Only flatten known text parts. Keep other JSON (including mixed media
    // arrays) intact instead of silently dropping entries without text.
    if (output.every(isTextPart)) {
      return output.map((part) => typeof part === "string" ? part : part.text).join("\n");
    }
  }
  if (output === undefined || output === null) return "";
  return JSON.stringify(output);
}

const SYNTHETIC_USER_PREFIXES = [
  "<",
  "# AGENTS.md",
  "# Context from my IDE setup",
  "# In app browser:",
  "# Browser comments:",
  "# Files mentioned by the user:",
  "# Diff comments:",
  "# Selected text:",
  "# Review findings:",
  "You are Codex",
];

function isSyntheticUserText(text: string): boolean {
  return SYNTHETIC_USER_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function readOrdinal(obj: Record<string, any>): number | null {
  return typeof obj.ordinal === "number" && Number.isFinite(obj.ordinal) ? obj.ordinal : null;
}

function readHistoryBaseEndOrdinal(obj: Record<string, any>): number | null {
  const value = obj.history_base?.end_ordinal_exclusive;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseObjectLine(line: string): Record<string, any> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, any>;
  } catch {
    return null;
  }
}

async function parseFile(
  filePath: string,
  onItem?: (entry: ParsedCodexItem) => void,
): Promise<ParsedCodexFile | null> {
  const parsed: ParsedCodexFile = {
    externalId: "",
    cwd: null,
    startedAt: null,
    lastAt: null,
    historyBaseEndOrdinal: null,
    items: [],
  };
  let sawItem = false;
  const addItem = (entry: ParsedCodexItem) => {
    sawItem = true;
    if (onItem) onItem(entry);
    else parsed.items.push(entry);
  };
  try {
    await readJsonlFile(filePath, (line) => {
      const obj = parseObjectLine(line);
      if (!obj) return;
      const ordinal = readOrdinal(obj);
      const historyBaseEndOrdinal = readHistoryBaseEndOrdinal(obj);
      if (historyBaseEndOrdinal !== null) parsed.historyBaseEndOrdinal = historyBaseEndOrdinal;
      if (obj.type === "session_meta" && obj.payload) {
        const externalId = obj.payload.id ?? obj.payload.session_id;
        if (!parsed.externalId && externalId) parsed.externalId = externalId;
        parsed.cwd = obj.payload.cwd ?? parsed.cwd;
        parsed.startedAt = obj.payload.timestamp ?? obj.timestamp ?? parsed.startedAt;
        return;
      }
      if (obj.type === "response_item" && obj.payload) {
        addItem({ item: obj.payload, timestamp: obj.timestamp ?? null, ordinal });
        if (obj.timestamp) parsed.lastAt = obj.timestamp;
        return;
      }
      if (!parsed.externalId && obj.id && obj.timestamp && !obj.type) {
        parsed.externalId = obj.id;
        parsed.startedAt = obj.timestamp;
        parsed.cwd = obj.cwd ?? null;
        return;
      }
      if (
        obj.type === "message" ||
        obj.type === "function_call" ||
        obj.type === "function_call_output"
      ) {
        addItem({ item: obj, timestamp: obj.timestamp ?? null, ordinal });
        if (obj.timestamp) parsed.lastAt = obj.timestamp;
      }
    });
  } catch {
    return null;
  }
  if (!parsed.externalId) parsed.externalId = archiveBaseName(filePath);
  return sawItem ? parsed : null;
}

export const CODEX_SCAN_FULL_PARSE_MAX_BYTES = 5 * 1024 * 1024;
export const CODEX_SCAN_MAX_FILES = 250;
const CODEX_SCAN_HEAD_BYTES = 1024 * 1024;
const CODEX_SCAN_TAIL_BYTES = 256 * 1024;

async function listSessionFiles(
  dir: string = SESSIONS_DIR,
  maxFiles: number = CODEX_SCAN_MAX_FILES,
): Promise<{ files: string[]; truncated: boolean }> {
  const out: string[] = [];
  let truncated = false;
  const walk = async (currentDir: string, depth: number) => {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(currentDir);
    } catch {
      return;
    }
    entries.sort().reverse();
    for (const entry of entries) {
      const isTargetThreadFile = entry.includes(TARGET_CODEX_THREAD_ID);
      if (out.length >= maxFiles && !isTargetThreadFile) {
        truncated = true;
        return;
      }
      const full = path.join(currentDir, entry);
      if (entry.endsWith(".jsonl") || entry.endsWith(".jsonl.zst")) {
        out.push(full);
      } else if (depth < 3) {
        await walk(full, depth + 1);
      }
    }
  };
  await walk(dir, 0);
  return { files: out, truncated };
}

interface CodexScanMeta {
  externalId: string;
  cwd: string | null;
  startedAt: string | null;
  lastAt: string | null;
  mtimeMs: number | null;
  itemCount: number | null;
  sawItem: boolean;
  firstUserText: string | null;
  firstOrdinal: number | null;
  historyBaseEndOrdinal: number | null;
  filePath: string;
}

function newScanMeta(filePath: string): CodexScanMeta {
  return {
    externalId: "",
    cwd: null,
    startedAt: null,
    lastAt: null,
    mtimeMs: null,
    itemCount: 0,
    sawItem: false,
    firstUserText: null,
    firstOrdinal: null,
    historyBaseEndOrdinal: null,
    filePath,
  };
}

function applyCodexLine(line: string, meta: CodexScanMeta): void {
  const obj = parseObjectLine(line);
  if (!obj) return;
  const ordinal = readOrdinal(obj);
  if (meta.firstOrdinal === null && ordinal !== null) meta.firstOrdinal = ordinal;
  const historyBaseEndOrdinal = readHistoryBaseEndOrdinal(obj);
  if (historyBaseEndOrdinal !== null) meta.historyBaseEndOrdinal = historyBaseEndOrdinal;
  if (obj.type === "session_meta" && obj.payload) {
    const externalId = obj.payload.id ?? obj.payload.session_id;
    if (!meta.externalId && externalId) meta.externalId = externalId;
    meta.cwd = obj.payload.cwd ?? meta.cwd;
    meta.startedAt = obj.payload.timestamp ?? obj.timestamp ?? meta.startedAt;
    return;
  }
  if (obj.type === "response_item" && obj.payload) {
    if (meta.itemCount !== null) meta.itemCount += 1;
    meta.sawItem = true;
    if (obj.timestamp) meta.lastAt = obj.timestamp;
    if (meta.firstUserText === null) {
      const item = obj.payload as CodexItem;
      if (item.type === "message" && item.role === "user") {
        const text = itemText(item);
        if (text && !isSyntheticUserText(text)) meta.firstUserText = text;
      }
    }
    return;
  }
  if (!meta.externalId && obj.id && obj.timestamp && !obj.type) {
    meta.externalId = obj.id;
    meta.startedAt = obj.timestamp;
    meta.cwd = obj.cwd ?? null;
    return;
  }
  if (
    obj.type === "message" ||
    obj.type === "function_call" ||
    obj.type === "function_call_output"
  ) {
    if (meta.itemCount !== null) meta.itemCount += 1;
    meta.sawItem = true;
    if (obj.timestamp) meta.lastAt = obj.timestamp;
    if (meta.firstUserText === null && obj.type === "message" && obj.role === "user") {
      const text = itemText(obj as CodexItem);
      if (text && !isSyntheticUserText(text)) meta.firstUserText = text;
    }
  }
}

async function readTailTimestamp(handle: fs.FileHandle, size: number): Promise<string | null> {
  const start = Math.max(0, size - CODEX_SCAN_TAIL_BYTES);
  const length = size - start;
  const buf = Buffer.alloc(length);
  const read = await handle.read(buf, 0, length, start);
  let from = 0;
  if (start > 0) {
    const firstNewline = buf.indexOf(0x0a);
    if (firstNewline === -1) return null;
    from = firstNewline + 1;
  }
  let last: string | null = null;
  for (const line of buf.toString("utf8", from, read.bytesRead).split("\n")) {
    const obj = parseObjectLine(line);
    if (typeof obj?.timestamp === "string" && obj.timestamp) last = obj.timestamp;
  }
  return last;
}

async function scanCompressedFile(filePath: string): Promise<CodexScanMeta | null> {
  const meta = newScanMeta(filePath);
  meta.itemCount = 0;
  try {
    await readJsonlFile(filePath, (line) => applyCodexLine(line, meta));
  } catch {
    return null;
  }
  if (!meta.sawItem) return null;
  if (!meta.externalId) meta.externalId = archiveBaseName(filePath);
  return meta;
}

async function scanLargeFile(
  filePath: string,
  size: number,
  handle: fs.FileHandle,
): Promise<CodexScanMeta | null> {
  const meta = newScanMeta(filePath);
  meta.itemCount = null;
  const headLength = Math.min(CODEX_SCAN_HEAD_BYTES, size);
  const headBuf = Buffer.alloc(headLength);
  const head = await handle.read(headBuf, 0, headLength, 0);
  const headLastNewline = headBuf.lastIndexOf(0x0a, head.bytesRead - 1);
  const headBytes = headLastNewline === -1 ? head.bytesRead : headLastNewline + 1;
  for (const line of headBuf.toString("utf8", 0, headBytes).split("\n")) applyCodexLine(line, meta);
  if (meta.firstUserText === null) {
    const stream = createReadStream(filePath, {
      start: headLastNewline === -1 ? 0 : headBytes,
      encoding: "utf8",
    });
    try {
      await readLfJsonl(stream, (line) => {
        applyCodexLine(line, meta);
        if (meta.firstUserText !== null) return false;
      });
    } finally {
      stream.destroy();
    }
  }
  if (meta.startedAt !== null && headBytes < size) {
    const tail = await readTailTimestamp(handle, size);
    if (tail !== null) meta.lastAt = tail;
  }
  if (!meta.sawItem) return null;
  if (!meta.externalId) meta.externalId = archiveBaseName(filePath);
  return meta;
}

async function scanFile(filePath: string): Promise<CodexScanMeta | null> {
  let handle: FileHandle | null = null;
  try {
    if (isCompressed(filePath)) {
      const meta = await scanCompressedFile(filePath);
      if (meta) meta.mtimeMs = (await fs.stat(filePath)).mtimeMs;
      return meta;
    }
    handle = await fs.open(filePath, "r");
    const stats = await handle.stat();
    let meta: CodexScanMeta | null;
    if (stats.size <= CODEX_SCAN_FULL_PARSE_MAX_BYTES) {
      meta = newScanMeta(filePath);
      const stream = createReadStream(filePath, { encoding: "utf8" });
      try {
        await readLfJsonl(stream, (line) => applyCodexLine(line, meta!));
      } finally {
        stream.destroy();
      }
      if (!meta.sawItem) return null;
      if (!meta.externalId) meta.externalId = archiveBaseName(filePath);
    } else {
      meta = await scanLargeFile(filePath, stats.size, handle);
    }
    if (meta) meta.mtimeMs = stats.mtimeMs;
    return meta;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

export interface CodexScanResult {
  sessions: ExternalSessionSummary[];
  truncated: boolean;
}

const chainFilesByExternalId = new Map<string, string[]>();

function segmentStart(meta: CodexScanMeta): number {
  return meta.historyBaseEndOrdinal ?? meta.firstOrdinal ?? Number.MAX_SAFE_INTEGER;
}

function projectPathFor(externalId: string, sourcePath: string | null): string | null {
  return PROJECT_PATH_OVERRIDES[externalId] ?? sourcePath;
}

export async function scanCodexSessionsResult(
  dir: string = SESSIONS_DIR,
  maxFiles: number = CODEX_SCAN_MAX_FILES,
): Promise<CodexScanResult> {
  const { files, truncated } = await listSessionFiles(dir, maxFiles);
  const groups = new Map<string, CodexScanMeta[]>();
  /* A hundred session files read one at a time made the settings scan feel
     hung. Read them in bounded parallel and keep grouping deterministic by
     walking the results in listing order. */
  const metas = await mapWithConcurrency(files, 8, (filePath) => scanFile(filePath));
  for (const meta of metas) {
    if (!meta) continue;
    const list = groups.get(meta.externalId) ?? [];
    list.push(meta);
    groups.set(meta.externalId, list);
  }
  chainFilesByExternalId.clear();
  const sessions: ExternalSessionSummary[] = [];
  for (const [externalId, unsorted] of groups) {
    const metas = [...unsorted].sort((a, b) => segmentStart(a) - segmentStart(b));
    const root = metas.find((meta) => meta.historyBaseEndOrdinal === null) ?? metas[0];
    const titleMeta = metas.find((meta) => meta.firstUserText !== null);
    if (!titleMeta) continue;
    chainFilesByExternalId.set(externalId, metas.map((meta) => meta.filePath));
    const fileTimes = metas.map((meta) => toIso(meta.mtimeMs));
    const createdAt = metas
      .map((meta, index) => toIso(meta.startedAt, fileTimes[index]))
      .sort()[0];
    const updatedAt = metas
      .map((meta, index) => toIso(meta.lastAt, toIso(meta.startedAt, fileTimes[index])))
      .sort()
      .at(-1)!;
    const messageCount = metas.some((meta) => meta.itemCount === null)
      ? null
      : metas.reduce((sum, meta) => sum + (meta.itemCount ?? 0), 0);
    sessions.push({
      source: "codex",
      externalId,
      title: externalId === TARGET_CODEX_THREAD_ID ? TARGET_CODEX_TITLE : truncateTitle(titleMeta.firstUserText ?? externalId) || externalId,
      projectPath: projectPathFor(externalId, titleMeta.cwd),
      model: null,
      createdAt,
      updatedAt,
      messageCount,
      filePath: root.filePath,
    });
  }
  return { sessions, truncated };
}

export async function scanCodexSessions(
  dir: string = SESSIONS_DIR,
  maxFiles: number = CODEX_SCAN_MAX_FILES,
): Promise<ExternalSessionSummary[]> {
  return (await scanCodexSessionsResult(dir, maxFiles)).sessions;
}

export const codexImporter: SessionImporter = {
  source: "codex",

  async scan(): Promise<ExternalSessionSummary[]> {
    return scanCodexSessions();
  },

  async convert(summary: ExternalSessionSummary): Promise<ImportedSession> {
    const filePaths = chainFilesByExternalId.get(summary.externalId) ?? [summary.filePath];
    const messages: ImportedUiMessage[] = [];
    const pendingCalls = new Map<string, { name: string; args: unknown }>();
    const seenOrdinals = new Set<number>();
    const pushTool = (
      callId: string,
      createdAt: string,
      name: string | undefined,
      args: unknown,
      output: string,
    ) => {
      messages.push({
        id: crypto.randomUUID(),
        role: "tool",
        content: output,
        createdAt,
        toolName: name,
        toolCallId: callId,
        toolStatus: "success",
        toolArgs: args,
        toolResult: output,
        status: "complete",
      });
    };
    const processItem = ({ item, timestamp, ordinal }: ParsedCodexItem) => {
      if (ordinal !== null) {
        if (seenOrdinals.has(ordinal)) return;
        seenOrdinals.add(ordinal);
      }
      const createdAt = toIso(timestamp, summary.createdAt);
      if (item.type === "message") {
        if (item.role !== "user" && item.role !== "assistant") return;
        const text = itemText(item);
        if (!text || (item.role === "user" && isSyntheticUserText(text))) return;
        messages.push({
          id: crypto.randomUUID(),
          role: item.role === "user" ? "user" : "assistant",
          content: text,
          createdAt,
          status: item.role === "assistant" ? "complete" : undefined,
        });
      } else if (item.type === "function_call" && item.call_id) {
        let args: unknown = item.arguments;
        try {
          args = JSON.parse(item.arguments ?? "");
        } catch {
          // Keep the raw argument string.
        }
        pendingCalls.set(item.call_id, { name: toolDisplayName(item) ?? "tool", args });
      } else if (item.type === "custom_tool_call" && item.call_id) {
        // `exec` and the other custom tools stream raw source text rather than
        // JSON arguments, so the input is kept verbatim.
        pendingCalls.set(item.call_id, {
          name: toolDisplayName(item) ?? "tool",
          args: item.input ?? "",
        });
      } else if (item.type === "function_call_output" && item.call_id) {
        const pending = pendingCalls.get(item.call_id);
        pendingCalls.delete(item.call_id);
        pushTool(
          item.call_id,
          createdAt,
          pending?.name ?? toolDisplayName(item),
          pending?.args,
          plainOutputText(item.output),
        );
      } else if (item.type === "custom_tool_call_output" && item.call_id) {
        const pending = pendingCalls.get(item.call_id);
        pendingCalls.delete(item.call_id);
        pushTool(
          item.call_id,
          createdAt,
          pending?.name ?? toolDisplayName(item),
          pending?.args,
          plainOutputText(item.output),
        );
      }
    };
    for (const filePath of filePaths) await parseFile(filePath, processItem);
    return {
      session: {
        id: importedSessionId("codex", summary.externalId),
        title: summary.title,
        projectPath: projectPathFor(summary.externalId, summary.projectPath),
        modelId: summary.model,
        providerId: null,
        mode: "agent",
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
      },
      messages,
    };
  },
};
