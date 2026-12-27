export type AssistantMemoryScope = "daily" | "project" | "session" | "global";

export interface AssistantMemoryTag {
  key: string;
  id?: string;
  candidateId?: string;
  scope: AssistantMemoryScope;
  date?: string;
  title: string;
  operation: "saved" | "updated" | "pending";
}

export interface AssistantMemoryToolLike {
  toolName?: string;
  toolStatus?: string;
  isError?: boolean;
  error?: unknown;
  status?: string;
  toolCompletedAt?: unknown;
  toolArgs?: unknown;
  toolResult?: unknown;
  content?: unknown;
  text?: unknown;
  createdAt?: string | number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractResultPayload(msg: AssistantMemoryToolLike): unknown {
  const raw = msg.toolResult;
  if (raw === undefined || raw === null || raw === "") {
    return msg.content ?? msg.text ?? undefined;
  }
  if (typeof raw === "string") return raw;
  const envelope = asRecord(raw);
  if (!envelope) return raw;
  if (envelope.details !== undefined && envelope.details !== null) {
    return envelope.details;
  }
  if (Array.isArray(envelope.content)) {
    const texts = envelope.content
      .map((block) => {
        const record = asRecord(block);
        return record?.type === "text" && typeof record.text === "string" ? record.text : null;
      })
      .filter((text): text is string => text !== null);
    if (texts.length) return texts.join("\n");
  }
  return envelope;
}

function cleanText(value: unknown, maxLength = 44): string {
  if (typeof value !== "string") return "";
  const firstLine = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^[-*#>\s]+/, "").trim())
    .find(Boolean) ?? "";
  if (!firstLine) return "";
  if (firstLine.length <= maxLength) return firstLine;
  return `${firstLine.slice(0, maxLength - 1).trimEnd()}…`;
}

function validScope(value: unknown): AssistantMemoryScope {
  if (value === "daily" || value === "project" || value === "session" || value === "global") {
    return value;
  }
  return "daily";
}

function validDay(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function dateFromScopeKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 2 ? validDay(parsed[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract completed `memory_save` / `memory_update` operations from tool
 * messages in an assistant turn so both desktop and mobile can show transparent
 * "已记住：… · 查看 / 撤销" captions below the reply.
 */
export function extractAssistantMemoryTags(
  tools: readonly AssistantMemoryToolLike[],
  resolveResult?: (msg: AssistantMemoryToolLike) => unknown,
): AssistantMemoryTag[] {
  const byKey = new Map<string, AssistantMemoryTag>();

  for (const msg of tools) {
    const toolName = msg.toolName ?? "";
    if (toolName !== "memory_save" && toolName !== "memory_update") continue;
    if (msg.toolStatus === "error" || msg.toolStatus === "denied" || msg.isError || msg.error) continue;
    if (msg.toolStatus === "running" || (msg.status === "streaming" && !msg.toolCompletedAt)) continue;

    const args = asRecord(msg.toolArgs) ?? {};
    const raw = asRecord(resolveResult ? resolveResult(msg) : extractResultPayload(msg));
    if (raw?.error || raw?.ok === false) continue;

    const memory = asRecord(raw?.memory);
    const candidate = asRecord(raw?.candidate);
    const payload = memory ?? candidate ?? raw;
    const isPending = raw?.status === "pending_confirmation" || payload?.status === "pending_confirmation";

    const id = typeof memory?.id === "string"
      ? memory.id
      : typeof payload?.id === "string" && !isPending
        ? payload.id
        : typeof args.id === "string"
          ? args.id
          : undefined;
    const candidateId = isPending
      ? (typeof candidate?.id === "string" ? candidate.id : typeof payload?.id === "string" ? payload.id : undefined)
      : undefined;
    const scope = validScope(payload?.scope ?? args.scope);
    let date = scope === "daily"
      ? dateFromScopeKey(payload?.scopeKey ?? payload?.scope_key) ?? validDay(args.date)
      : undefined;
    if (!date && scope === "daily" && msg.createdAt !== undefined) {
      const created = new Date(msg.createdAt);
      if (Number.isFinite(created.getTime())) {
        date = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, "0")}-${String(created.getDate()).padStart(2, "0")}`;
      }
    }
    const title =
      cleanText(payload?.title) ||
      cleanText(args.title) ||
      cleanText(payload?.content) ||
      cleanText(args.content);
    if (!title) continue;

    const dedupeKey = id ?? candidateId ?? `${scope}:${title}`;
    const operation: AssistantMemoryTag["operation"] = isPending
      ? "pending"
      : toolName === "memory_update"
        ? "updated"
        : "saved";

    byKey.set(dedupeKey, {
      key: dedupeKey,
      id,
      candidateId,
      scope,
      date,
      title,
      operation,
    });
  }

  return [...byKey.values()];
}
