import type { HistoryMethod } from "./plugin-session-history-access";

type Payload = Record<string, unknown>;

function reject(message: string, code = "INVALID_PARAMS"): never {
  throw Object.assign(new Error(message), { code });
}

function record(value: unknown): value is Payload {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

// Check depth before serialization and never spread unbounded arrays onto the stack.
function checkDepth(value: unknown, depth = 1): void {
  if (depth > 8) reject("session JSON depth exceeds 8", "LIMIT_EXCEEDED");
  if (value && typeof value === "object") {
    if (!Array.isArray(value) && !record(value)) reject("session input must be JSON");
    for (const child of Object.values(value)) checkDepth(child, depth + 1);
  } else if (typeof value === "bigint" || (typeof value === "number" && !Number.isFinite(value))) {
    reject("session input must be JSON");
  }
}

/** Scope and caller identity are broker metadata, including on legacy calls. */
export function sessionPayload(input: unknown): Payload {
  if (!record(input)) reject("session input must be an object");
  checkDepth(input);
  if (Buffer.byteLength(JSON.stringify(input)) > 32 * 1024 * 1024) {
    reject("session payload exceeds 32 MiB", "LIMIT_EXCEEDED");
  }
  const result = { ...input };
  delete result.scope;
  delete result.pluginId;
  return result;
}

function text(value: unknown, field: string, limit = 128): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) reject(`${field} is invalid`);
  if (value.length > 2 * limit || [...value].length > limit) reject(`${field} is too long`, "LIMIT_EXCEEDED");
  return value;
}

function identifier(value: unknown, field: string, limit = 128): string {
  const id = text(value, field, limit);
  if (id.trim() !== id || /\p{Cc}/u.test(id)) reject(`${field} is invalid`);
  if (field === "sessionId" && Buffer.byteLength(id) > 128) reject("sessionId exceeds 128 bytes", "LIMIT_EXCEEDED");
  return id;
}

export function autoTitleInput(raw: unknown, write: boolean) {
  const input = sessionPayload(raw);
  const sessionId = identifier(input.sessionId, "sessionId");
  if (!write) return { sessionId };
  const expectedTitle = text(input.expectedTitle, "expectedTitle", 80);
  const title = text(input.title, "title", 80);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) reject("title must be a single line");
  return { sessionId, expectedTitle, title: title.trim() };
}
function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    reject("timestamp must be RFC3339");
  }
  const ms = Date.parse(value);
  const date = value.slice(0, 10);
  if (!Number.isFinite(ms) || new Date(date).toISOString().slice(0, 10) !== date) reject("invalid date");
  return ms;
}

function page(input: Payload, messages: boolean): Payload {
  const result: Payload = {};
  const bounds: Record<string, number> = messages ? { limit: 500, contentLimit: 512_000 } : { limit: 200 };
  for (const [key, max] of Object.entries(bounds)) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) reject(`${key} is invalid`);
    if (value < 1 || value > max) reject(`${key} is out of range`, "LIMIT_EXCEEDED");
    result[key] = value;
  }
  if (input.cursor !== undefined) {
    const cursor = text(input.cursor, "cursor");
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) reject("invalid cursor");
    result.cursor = cursor;
  }
  return result;
}

// Live history edits are text only. Tool rows can drive provider and review
// behavior, so reject rather than silently dropping tool or control metadata.
const messageFields = new Set(["id", "role", "content", "createdAt", "modelId", "providerId"]);

function messages(value: unknown): Payload[] {
  if (!Array.isArray(value)) reject("messages must be an array");
  if (value.length > 2_000) reject("too many messages", "LIMIT_EXCEEDED");
  let previous = Number.NEGATIVE_INFINITY;
  const ids = new Set<string>();
  return Array.from(value, (item) => {
    if (!record(item)) reject("message must be an object");
    const { role, content, createdAt } = item;
    if ((role !== "user" && role !== "assistant") || Object.keys(item).some((key) => !messageFields.has(key))) {
      reject("only user and assistant text history is allowed");
    }
    if (typeof content !== "string") reject("message content must be a string");
    if (Buffer.byteLength(content) > 512 * 1024) reject("message content exceeds 512 KiB", "LIMIT_EXCEEDED");
    const at = timestamp(createdAt);
    if (at < previous) reject("message timestamps must be monotonic");
    previous = at;
    const row: Payload = { role, content, createdAt };
    if (item.id !== undefined) {
      const id = identifier(item.id, "message.id");
      if (ids.has(id)) reject("duplicate message id");
      ids.add(id);
      row.id = id;
    }
    for (const key of ["modelId", "providerId"]) {
      if (item[key] !== undefined) row[key] = identifier(item[key], key, 256);
    }
    return row;
  });
}

/** Forward only documented SDK fields; never spread arbitrary plugin keys into a privileged RPC. */
export function historyInput(method: HistoryMethod, input: Payload): Payload {
  if (method === "list") {
    const result = page(input, false);
    if (input.source !== undefined) result.source = text(input.source, "source");
    if (input.updatedAfter !== undefined) {
      timestamp(input.updatedAfter);
      result.updatedAfter = input.updatedAfter;
    }
    return result;
  }
  const sessionId = identifier(input.sessionId, "sessionId");
  switch (method) {
    case "get": return { sessionId };
    case "listMessages": {
      const result = page(input, true);
      if (input.order !== undefined) {
        if (input.order !== "asc" && input.order !== "desc") reject("invalid order");
        result.order = input.order;
      }
      return { sessionId, ...result };
    }
    case "rename": return { sessionId, title: text(input.title, "title", 200) };
    case "delete":
      if (input.mode === undefined) return { sessionId };
      if (input.mode !== "trash" && input.mode !== "purge") reject("invalid delete mode");
      return { sessionId, mode: input.mode };
    case "appendMessage": return { sessionId, message: messages([input.message])[0] };
    case "replaceMessages": return { sessionId, messages: messages(input.messages) };
    case "deleteMessage": return { sessionId, messageId: identifier(input.messageId, "messageId") };
    case "truncateFrom": {
      const { fromMessageId, keepCount } = input;
      if ((fromMessageId === undefined) === (keepCount === undefined)) reject("supply exactly one truncation target");
      if (fromMessageId !== undefined) return { sessionId, fromMessageId: identifier(fromMessageId, "fromMessageId") };
      if (typeof keepCount !== "number" || !Number.isSafeInteger(keepCount) || keepCount < 0) reject("invalid keepCount");
      return { sessionId, keepCount };
    }
  }
}
