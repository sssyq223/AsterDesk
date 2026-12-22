import { isRecord } from "./agent-messages.js";
import type { AssistantProfileContext } from "./assistant-profile-context.js";
import { estimatePromptTextTokens } from "./compaction-summary-input.js";

export const PROFILE_CHAPTERS = ["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"] as const;

/** Complete topic synthesis is ephemeral; only independently validated changes enter memory. */
export function profileDraftChanges(value: unknown): { values: unknown[]; topics: number } {
  if (Array.isArray(value)) throw new Error("Profile draft must use the five-chapter schema");
  if (!isRecord(value) || !isRecord(value.chapters)) throw new Error("Invalid profile draft");
  const chapters = value.chapters;
  if (!PROFILE_CHAPTERS.every(section => Array.isArray(chapters[section])) ||
      (value.openItems !== undefined && !Array.isArray(value.openItems))) throw new Error("Invalid profile draft");
  const values: unknown[] = [];
  let topics = 0;
  for (const section of PROFILE_CHAPTERS) {
    const items = chapters[section] as unknown[];
    topics += items.length;
    for (const item of items) {
      if (!isRecord(item)) { values.push(item); continue; }
      // Unchanged topics participate in synthesis, not in a new write batch.
      if (item.change === "retain") continue;
      const routed: Record<string, unknown> = { ...item, profileSection: section };
      // Dynamic chapters are session projections, never confirmation-gated globals.
      if ((section === "current_focus" || section === "recent_activity") && routed.kind === "fact") {
        routed.scope = "session";
      }
      values.push(routed);
    }
  }
  for (const item of (value.openItems ?? []) as unknown[]) {
    topics++;
    values.push(item);
  }
  return { values, topics };
}

/** Keep whole source records: truncating a quote would change its meaning. */
export function fitProfileContext(context: AssistantProfileContext | undefined, tokenLimit: number): AssistantProfileContext | undefined {
  if (!context) return undefined;
  let truncated = context.truncated;
  const select = (records: AssistantProfileContext["sources"], limit: number) => {
    const selected: AssistantProfileContext["sources"] = [];
    let used = 0;
    for (const record of records) {
      const cost = estimatePromptTextTokens(JSON.stringify(record)) + 8;
      if (used + cost > limit) { truncated = true; continue; }
      selected.push(record); used += cost;
    }
    return selected;
  };
  const existingProfile = select(context.existingProfile, Math.floor(tokenLimit / 3));
  const sources = select(context.sources, Math.floor(tokenLimit * 2 / 3));
  return { version: 1, existingProfile, sources, truncated };
}
