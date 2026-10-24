import type { UiMessage } from "@asterdesk/shared";
import { toolResultPayload } from "./tool-presentation";

type Translate = (key: string, options?: Record<string, unknown>) => string;
const operations: Record<string, string> = {
  memory_get: "read", memory_save: "write", memory_update: "update",
  memory_search: "search", memory_recall: "recall", memory_list: "list",
  memory_forget: "forget", memory_restore: "restore",
};
function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try { return record(JSON.parse(value)); } catch { return undefined; }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").trim().slice(0, 160) : "";
}
function day(value: unknown): string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}
function dateFromKey(value: unknown): string {
  if (typeof value !== "string") return "";
  try { const key: unknown = JSON.parse(value); return Array.isArray(key) && key.length === 2 ? day(key[1]) : ""; }
  catch { return ""; }
}

/** Presentation only: never resolves IDs via the database or exposes partition paths. */
export function memoryToolDisplay(message: UiMessage, t: Translate): { label: string; summary: string } | null {
  const operation = operations[message.toolName ?? ""];
  if (!operation) return null;
  const args = record(message.toolArgs) ?? {};
  const raw = record(toolResultPayload(message));
  const payload = record(raw?.memory) ?? record(raw?.candidate) ?? raw;
  const pending = raw?.status === "pending_confirmation" || payload?.status === "pending_confirmation";
  const failed = message.toolStatus === "error" || message.toolStatus === "denied" || message.isError;
  const state = failed ? "action" : message.toolStatus === "running" || (message.status === "streaming" && !message.toolCompletedAt) ? "running" : "done";
  let scope = text(payload?.scope) || text(args.scope);
  const singleDaily = operation === "write" || operation === "search"
    || (operation === "list" && (args.view === "records" || args.date !== undefined));
  if (!scope && !args.id && singleDaily) scope = "daily";
  const scopeKey = ["daily", "project", "session", "global"].includes(scope) ? scope : "generic";
  const scopeLabel = t(`chat.memoryTool.scope.${scopeKey}`);
  let date = scope === "daily" ? dateFromKey(payload?.scopeKey ?? payload?.scope_key) || day(args.date) : "";
  if (!date && scope === "daily" && !args.id && singleDaily) {
    const created = new Date(message.createdAt);
    if (Number.isFinite(created.getTime())) date = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, "0")}-${String(created.getDate()).padStart(2, "0")}`;
  }
  const title = text(payload?.title) || text(args.title);
  const label = pending && state === "done"
    ? t("chat.memoryTool.pending", { scope: scopeLabel })
    : t(`chat.memoryTool.${state}.${operation}`, { scope: scopeLabel });
  const detail = title || (["search", "recall"].includes(operation) ? text(args.query) : "");
  return { label, summary: [date, detail].filter(Boolean).join(" · ") };
}
