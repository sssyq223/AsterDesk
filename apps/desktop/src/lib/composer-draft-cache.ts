import type { ComposerDraftSnapshot } from "./composer-smart-stop";

/**
 * Session-scoped composer drafts (D301).
 *
 * The cache is module-scoped rather than a Composer `useRef` so a remount —
 * empty-home ↔ docked, chat ↔ Settings/Plugins, or the window hiding and
 * showing — restores the same session slot instead of starting empty.
 * Only plain session text survives renderer reload. The home slot, attachment
 * references and their editor placeholders never enter local storage.
 */
export const HOME_DRAFT_KEY = "__home__";

export type ComposerDraftFileInput = {
  sessionId?: string;
  path: string;
  name: string;
  kind?: "image" | "file";
  mimeType?: string;
  token?: string;
};

const cache = new Map<string, ComposerDraftSnapshot>();
// A deleted session id is never reused. Ignore late editor cleanup and failed-send restores.
const deletedSessions = new Set<string>();
const STORAGE_PREFIX = "pi.desktop.composerDraft.v1:";
const MAX_SAVED_LENGTH = 256 * 1024;
// editor.ts reserves the BMP private-use area for file chips.
const placeholders = /[\ue000-\uf8ff\ufffc]/gu;

function validDraftText(text: string): boolean {
  return text.length > 0 && text.length <= MAX_SAVED_LENGTH &&
    !/(?![\t\n\r])[\p{Cc}\p{Zl}\p{Zp}]/u.test(text);
}

function withStorage<T>(key: string, action: (storage: Storage, name: string) => T): T | undefined {
  if (!key || key === HOME_DRAFT_KEY || typeof window === "undefined") return;
  try {
    const storage = window.localStorage;
    if (storage) return action(storage, STORAGE_PREFIX + key);
  } catch {
    // Never include draft contents, session ids or storage exception details.
    console.warn("Composer draft storage unavailable");
  }
}

function saveDraftText(key: string, text: string): void {
  withStorage(key, (storage, name) => {
    const plain = text.replace(placeholders, "");
    if (!validDraftText(plain)) {
      storage.removeItem(name);
      return;
    }
    try {
      storage.setItem(name, plain);
    } catch (error) {
      // On quota failure, keep the live draft but never restore an obsolete one.
      storage.removeItem(name);
      throw error;
    }
  });
}

export function draftKeyForSession(sessionId: string | null | undefined): string {
  return sessionId ?? HOME_DRAFT_KEY;
}

/** Session id stored on file-reference rows for this cache key. */
export function draftOwnerSessionId(key: string): string {
  return key === HOME_DRAFT_KEY ? "" : key;
}

export function snapshotComposerDraft(
  text: string,
  fileReferences: readonly ComposerDraftFileInput[],
  key: string,
): ComposerDraftSnapshot {
  const owner = draftOwnerSessionId(key);
  return {
    text,
    fileReferences: fileReferences
      .filter((fileReference) => (fileReference.sessionId ?? "") === owner)
      .map(({ path, name, kind, mimeType, token }) => ({
        path,
        name,
        kind,
        ...(mimeType ? { mimeType } : {}),
        ...(token ? { token } : {}),
      })),
  };
}

export function readComposerDraft(key: string): ComposerDraftSnapshot | undefined {
  if (deletedSessions.has(key)) return;
  const live = cache.get(key);
  if (live) return live;
  return withStorage(key, (storage, name) => {
    const text = storage.getItem(name);
    if (text === null) return;
    if (!validDraftText(text) || text.replace(placeholders, "") !== text) {
      storage.removeItem(name);
      return;
    }
    const snapshot = { text, fileReferences: [] };
    cache.set(key, snapshot);
    return snapshot;
  });
}

export function writeComposerDraft(
  key: string,
  snapshot: ComposerDraftSnapshot,
): void {
  if (deletedSessions.has(key)) return;
  const changed = cache.get(key)?.text !== snapshot.text;
  cache.set(key, snapshot);
  if (changed) saveDraftText(key, snapshot.text);
}

export function captureComposerDraft(
  key: string,
  text: string,
  fileReferences: readonly ComposerDraftFileInput[],
): ComposerDraftSnapshot {
  const snapshot = snapshotComposerDraft(text, fileReferences, key);
  writeComposerDraft(key, snapshot);
  return snapshot;
}

export function deleteComposerDraft(key: string): void {
  cache.delete(key);
  withStorage(key, (storage, name) => storage.removeItem(name));
}

/** Confirmed session removal, unlike a reversible clear on submit. */
export function forgetSessionDraft(sessionId: string): void {
  if (!sessionId || sessionId === HOME_DRAFT_KEY) return;
  deletedSessions.add(sessionId);
  if (scheduledHomeAdoptSessionId === sessionId) scheduledHomeAdoptSessionId = null;
  deleteComposerDraft(sessionId);
}

/**
 * Session that should receive the home draft after New Task / materialize.
 *
 * The Composer persists the outgoing `__home__` slot on every key change, which
 * would otherwise put the typed text back after the store has already moved it.
 * `flushScheduledHomeDraftAdopt` runs after that persist so the live snapshot
 * lands on the new session and the home slot stays empty.
 */
let scheduledHomeAdoptSessionId: string | null = null;

/**
 * Move typed home-composer content onto a session that was just created.
 *
 * New Task reveals the empty home before `session.create` returns, so any
 * keystrokes in that interval land in the home slot. They belong to the new
 * session, not to a later startup draft. A non-empty home snapshot wins over
 * an earlier copy of the same slot.
 */
export function adoptHomeDraftForSession(sessionId: string): void {
  if (!sessionId) return;
  const home = cache.get(HOME_DRAFT_KEY);
  cache.delete(HOME_DRAFT_KEY);
  if (!home) return;
  if (!home.text && home.fileReferences.length === 0) return;
  writeComposerDraft(sessionId, {
    text: home.text,
    fileReferences: home.fileReferences.map((reference) => ({ ...reference })),
  });
}

export function scheduleHomeDraftAdopt(sessionId: string): void {
  if (!sessionId) return;
  scheduledHomeAdoptSessionId = sessionId;
  adoptHomeDraftForSession(sessionId);
}

export function flushScheduledHomeDraftAdopt(sessionId: string): void {
  if (!sessionId || scheduledHomeAdoptSessionId !== sessionId) return;
  scheduledHomeAdoptSessionId = null;
  adoptHomeDraftForSession(sessionId);
}

export function pruneComposerDrafts(keep: Iterable<string>): void {
  // The sidebar can be partial. Only confirmed deletions remove saved drafts.
  const retain = new Set(keep);
  for (const key of cache.keys()) {
    if (!retain.has(key)) cache.delete(key);
  }
}

/** Test-only: drop every slot so cases cannot leak into one another. */
export function resetComposerDraftCache(): void {
  cache.clear();
  deletedSessions.clear();
  scheduledHomeAdoptSessionId = null;
}
