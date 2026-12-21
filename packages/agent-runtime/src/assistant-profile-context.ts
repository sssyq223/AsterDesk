import { isRecord } from "./agent-messages.js";
import type { RuntimeHost } from "./host-client.js";

export type AssistantProfileSource = {
  id: string; revision: number; scope: string; kind: string; status: string;
  title: string; content: string; updatedAt: number;
  profileSection?: string; topicKey?: string; projectTag?: string; projectPath?: string;
};
export type AssistantProfileContext = {
  version: 1; existingProfile: AssistantProfileSource[];
  sources: AssistantProfileSource[]; truncated: boolean;
};
const SECTIONS = new Set(["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"]);

/** Copy only validated fields, bound whole records, and never retain Host objects. */
export function parseAssistantProfileContext(value: unknown): AssistantProfileContext | undefined {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.existingProfile) ||
      !Array.isArray(value.sources) || typeof value.truncated !== "boolean") return undefined;
  let remaining = 48_000, count = 0, truncated = value.truncated;
  const ids = new Set<string>();
  const parse = (values: unknown[], source: boolean): AssistantProfileSource[] => {
    const result: AssistantProfileSource[] = [];
    if (values.length > 128) truncated = true;
    for (const raw of values.slice(0, 128)) {
      if (count >= 64) { truncated = true; break; }
      if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || raw.id.length > 512 || ids.has(raw.id) ||
          typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 1 ||
          typeof raw.scope !== "string" || !(source ? ["project", "daily"] : ["global", "session"]).includes(raw.scope) ||
          typeof raw.kind !== "string" || !["fact", "decision", "preference", "procedure", "constraint"].includes(raw.kind) ||
          typeof raw.status !== "string" || !(source ? ["active", "waiting"] : ["active"]).includes(raw.status) ||
          typeof raw.title !== "string" || !raw.title.trim() || raw.title.length > 256 ||
          typeof raw.content !== "string" || !raw.content.trim() || raw.content.length > 16_384 ||
          typeof raw.updatedAt !== "number" || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0 ||
          (raw.profileSection != null && (typeof raw.profileSection !== "string" || !SECTIONS.has(raw.profileSection))) ||
          (source && raw.profileSection != null) ||
          (!source && raw.scope === "session" && (raw.kind !== "fact" || !["current_focus", "recent_activity"].includes(String(raw.profileSection))))) {
        truncated = true; continue;
      }
      const record: AssistantProfileSource = { id: raw.id, revision: raw.revision, scope: raw.scope,
        kind: raw.kind, status: raw.status, title: raw.title, content: raw.content, updatedAt: raw.updatedAt };
      if (typeof raw.profileSection === "string") record.profileSection = raw.profileSection;
      for (const key of ["topicKey", "projectTag", "projectPath"] as const) {
        if (typeof raw[key] === "string" && raw[key].length <= 4096) record[key] = raw[key];
      }
      const size = JSON.stringify(record).length;
      if (size > remaining) { truncated = true; continue; }
      ids.add(record.id); count++; remaining -= size; result.push(record);
    }
    return result;
  };
  // The Host reserves separate capacity for the comparison profile and sources.
  const existingProfile = parse(value.existingProfile, false);
  const sources = parse(value.sources, true);
  return { version: 1, existingProfile, sources, truncated };
}

/** Missing/older Hosts or revoked grants degrade to original-message evidence. */
export async function loadAssistantProfileContext(host: RuntimeHost, sessionId: string): Promise<AssistantProfileContext | undefined> {
  try { return parseAssistantProfileContext(await host.call("memory.assistantProfileContext", { sessionId }, 3_000)); }
  catch { return undefined; }
}
