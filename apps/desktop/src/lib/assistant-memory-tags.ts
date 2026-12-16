import type { DurableMemory } from "./api";
import type { AssistantTurnPart } from "./assistant-turns";
import { toolResultPayload } from "./tool-presentation";

export interface AssistantMemoryTag {
  key: string;
  id?: string;
  candidateId?: string;
  scope: DurableMemory["scope"];
  date?: string;
  title: string;
  operation: "saved" | "updated" | "pending";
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

function validScope(value: unknown): DurableMemory["scope"] {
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
 * Extract completed `memory_save` / `memory_update` operations from an
 * assistant turn so the UI can show a subtle, transparent "已记住：… · 查看 / 撤销"
 * caption below the reply.
 */
export function extractTurnMemoryTags(parts: readonly AssistantTurnPart[]): AssistantMemoryTag[] {
  const byKey = new Map<string, AssistantMemoryTag>();

  for (const part of parts) {
    if (part.kind !== "activity") continue;
    for (const item of part.items) {
      if (item.kind !== "tool") continue;
      const msg = item.message;
      const toolName = msg.toolName ?? "";
      if (toolName !== "memory_save" && toolName !== "memory_update") continue;
      if (msg.toolStatus === "error" || msg.toolStatus === "denied" || msg.isError || msg.error) continue;
      if (msg.toolStatus === "running" || (msg.status === "streaming" && !msg.toolCompletedAt)) continue;

      const args = asRecord(msg.toolArgs) ?? {};
      const raw = asRecord(toolResultPayload(msg));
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
      if (!date && scope === "daily") {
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
  }

  return [...byKey.values()];
}
