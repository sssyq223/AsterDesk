import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  migrateSessionEntries,
  type FileEntry,
} from "@earendil-works/pi-coding-agent";

/** Read-only projection; SDK migrations must never change the source header used by write guards. */
export function nativePiProjection(cwd: string, entries: FileEntry[]): SessionManager {
  const header = entries.find(entry => entry.type === "session");
  const version: unknown = header?.version;
  if (version === CURRENT_SESSION_VERSION) return SessionManager.inMemory(cwd, undefined, entries);

  const projected = structuredClone(entries);
  const projectedHeader = projected.find(entry => entry.type === "session");
  // Some pre-tree exports used a semantic version instead of Pi's numeric v1.
  if (projectedHeader && version === "1.0.0") projectedHeader.version = 1;
  migrateSessionEntries(projected);

  if (version === undefined || version === 1 || version === "1.0.0") {
    // The SDK creates random tree IDs for v1. Keep display IDs stable across
    // list/search/detail/refresh so search anchors and transcript identity agree.
    const ids = new Map(projected.flatMap((entry, index) =>
      entry.type === "session" ? [] : [[entry.id, `legacy-${index.toString(16)}`] as const],
    ));
    for (const entry of projected) {
      if (entry.type === "session") continue;
      entry.id = ids.get(entry.id) ?? entry.id;
      if (entry.parentId) entry.parentId = ids.get(entry.parentId) ?? entry.parentId;
      if (entry.type === "compaction") entry.firstKeptEntryId = ids.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId;
      if (entry.type === "branch_summary") entry.fromId = ids.get(entry.fromId) ?? entry.fromId;
      if (entry.type === "label") entry.targetId = ids.get(entry.targetId) ?? entry.targetId;
    }
  }
  return SessionManager.inMemory(cwd, undefined, projected);
}
