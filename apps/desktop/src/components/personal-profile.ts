import type { MemoryManagementResult } from "../lib/api";

export const PROFILE_SECTIONS = ["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"] as const;

/** Assemble a document through the existing bounded Host listing API. */
export async function loadProfileDocument(
  fetchPage: (offset: number) => Promise<MemoryManagementResult>,
  isCurrent: () => boolean,
): Promise<MemoryManagementResult | null> {
  let result: MemoryManagementResult | null = null;
  let offset = 0;
  const seen = new Set<string>();
  while (isCurrent()) {
    const page = await fetchPage(offset);
    if (!isCurrent()) return null;
    if (!page.memories.length && offset < page.total) throw new Error("Incomplete personal profile page");
    const memories = page.memories.filter(memory => {
      if (seen.has(memory.id)) return false;
      seen.add(memory.id);
      return true;
    });
    result = result
      ? { ...page, memories: [...result.memories, ...memories], origins: [...result.origins, ...page.origins] }
      : { ...page, memories };
    offset += page.memories.length;
    if (offset >= page.total) return result;
    if (!memories.length) throw new Error("Personal profile pagination made no progress");
  }
  return null;
}
