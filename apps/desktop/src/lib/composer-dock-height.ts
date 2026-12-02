/**
 * The composer dock publishes its height through one document-level custom
 * property, but that height belongs to the session the composer is showing.
 * Retained panes (ADR 0137) all stay mounted, and React runs a revealed pane's
 * layout effects before the composer's, so a pane that positioned itself first
 * measured the previous session's reserve. A running session's dock is a full
 * row taller (stop control, queued prompts, changes summary), so switching into
 * or out of one shifted every row by that difference.
 *
 * Two rules replace "every entry measures the dock once":
 *
 * 1. One publisher. Only the composer writes `--composer-dock-height`, and it
 *    writes from the layout effect that runs after the destination session's
 *    draft has been restored and its editor resized, so the published value is
 *    that session's final dock height.
 * 2. Consumers wait. A pane never places itself against a dock whose session
 *    has not published yet: it registers a waiter and places from the
 *    publication. A submitted-turn runway released against the departing
 *    session's reserve cannot be restored, so waiting is the only safe order.
 *
 * Remembered heights survive only as a hint for a dock that cannot be measured
 * at all. A measurement always wins, and it refreshes the hint.
 */

/** Per-session heights are a hint, so keep the map small and let entries age. */
const REMEMBERED_LIMIT = 24;
const REMEMBERED_TTL_MS = 30 * 60 * 1000;
/** Event the composer dispatches when `--composer-dock-height` really changed. */
export const COMPOSER_LAYOUT_EVENT = "asterdesk:composer-layout";

/**
 * The result of one dock height exchange. `measured` and `changed` are
 * deliberately separate: "the dock reported its height" and "the document
 * property had to be rewritten" are different facts, and only a missing
 * measurement may fall back to the remembered hint.
 */
export interface ComposerDockHeightSample {
  /** True when a real dock measurement produced this height. */
  measured: boolean;
  /** True when `--composer-dock-height` was rewritten. */
  changed: boolean;
  /** Height now in use, or null when neither the DOM nor the hint had one. */
  height: number | null;
}

type RememberedHeight = { height: number; at: number };

const rememberedHeights = new Map<string, RememberedHeight>();

/** Last height actually written to the document, to skip redundant writes. */
let publishedHeight: number | null = null;
/** Session that owned the dock for the last publication. */
let publishedSessionId: string | null = null;
/** Counts publications so "already published" is an ordering fact, not a guess. */
let publicationRevision = 0;

let waiterId = 0;
const waiters = new Map<number, { sessionId: string | null; run: () => void }>();

function documentRoot(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.documentElement;
}

function normalize(height: number): number | null {
  if (!Number.isFinite(height)) return null;
  const rounded = Math.round(height);
  return rounded > 0 ? rounded : null;
}

/** Forget every remembered height and every pending publication. */
export function resetComposerDockHeights(): void {
  rememberedHeights.clear();
  waiters.clear();
  waiterId = 0;
  publishedHeight = null;
  publishedSessionId = null;
  publicationRevision = 0;
}

/** Record the dock height measured while `sessionId` owned the composer. */
export function rememberComposerDockHeight(
  sessionId: string | null | undefined,
  height: number,
): void {
  const normalized = normalize(height);
  if (!sessionId || normalized === null) return;
  // Re-insert so recency follows insertion order: the oldest written session is
  // evicted first when a long-lived window has visited more sessions than the
  // limit. Project switching never clears the map, because retained sessions
  // may belong to different projects.
  rememberedHeights.delete(sessionId);
  rememberedHeights.set(sessionId, { height: normalized, at: Date.now() });
  while (rememberedHeights.size > REMEMBERED_LIMIT) {
    const oldest = rememberedHeights.keys().next();
    if (oldest.done) break;
    rememberedHeights.delete(oldest.value);
  }
}

/**
 * Forget one session's hint. Call this at a real session deletion boundary: the
 * map is a cache, not a record of sessions that still exist.
 */
export function forgetComposerDockHeight(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  rememberedHeights.delete(sessionId);
}

/** The last height measured for `sessionId`, while that hint is still fresh. */
export function recallComposerDockHeight(
  sessionId: string | null | undefined,
): number | undefined {
  if (!sessionId) return undefined;
  const entry = rememberedHeights.get(sessionId);
  if (!entry) return undefined;
  if (Date.now() - entry.at > REMEMBERED_TTL_MS) {
    rememberedHeights.delete(sessionId);
    return undefined;
  }
  return entry.height;
}

/**
 * Write `--composer-dock-height`. Returns true only when the value changed, so
 * callers publish layout reconciliation exactly once per real change.
 */
export function writeComposerDockHeight(height: number): boolean {
  const normalized = normalize(height);
  if (normalized === null) return false;
  if (normalized === publishedHeight) return false;
  const root = documentRoot();
  if (!root) return false;
  publishedHeight = normalized;
  root.style.setProperty("--composer-dock-height", `${normalized}px`);
  return true;
}

/**
 * True once the composer published `sessionId`'s own dock height and that
 * session still owns the dock. A pane may place itself against the document
 * value only when this holds, because any other value belongs to another
 * session's dock.
 */
export function isComposerDockHeightPublished(
  sessionId: string | null | undefined,
): boolean {
  return Boolean(sessionId) && publicationRevision > 0 && publishedSessionId === sessionId;
}

/**
 * Run `run` when the composer publishes `sessionId`'s dock height. Returns the
 * unsubscribe for a pane that stops waiting (hidden, superseded, unmounted).
 */
export function waitForComposerDockHeight(
  sessionId: string | null | undefined,
  run: () => void,
): () => void {
  const id = ++waiterId;
  waiters.set(id, { sessionId: sessionId ?? null, run });
  return () => {
    waiters.delete(id);
  };
}

/** True when a composer dock is mounted at all (embedded transcripts have none). */
export function isComposerDockMounted(selector = ".composer-dock"): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector(selector) !== null;
}

function dispatchLayoutEvent(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(COMPOSER_LAYOUT_EVENT));
}

function notifyWaiters(sessionId: string | null): void {
  if (waiters.size === 0) return;
  for (const [id, waiter] of [...waiters.entries()]) {
    if (waiter.sessionId !== sessionId) continue;
    waiters.delete(id);
    waiter.run();
  }
}

/**
 * The single publication path: remember the value, write it when it differs,
 * mark `sessionId` as the dock owner and release every waiter for it. A
 * republication of the same height still releases waiters, because readiness -
 * not the value - is what they were waiting for.
 */
function publish(
  sessionId: string | null | undefined,
  height: number,
): ComposerDockHeightSample {
  const normalized = normalize(height);
  if (normalized === null) return { measured: false, changed: false, height: null };
  rememberComposerDockHeight(sessionId, normalized);
  const changed = writeComposerDockHeight(normalized);
  publishedSessionId = sessionId ?? null;
  publicationRevision += 1;
  if (changed) dispatchLayoutEvent();
  notifyWaiters(publishedSessionId);
  return { measured: true, changed, height: normalized };
}

/**
 * Publish the height the composer just measured. Only the composer calls this,
 * after restoring the session's draft and resizing its editor; a measurement
 * taken before that is the departing session's reserve.
 */
export function publishComposerDockHeight(
  sessionId: string | null | undefined,
  height: number,
): ComposerDockHeightSample {
  return publish(sessionId, height);
}

/** Read the committed dock without writing anything. */
export function measureComposerDockHeight(
  selector = ".composer-dock",
): ComposerDockHeightSample {
  if (typeof document === "undefined") return { measured: false, changed: false, height: null };
  const dock = document.querySelector<HTMLElement>(selector);
  if (!dock) return { measured: false, changed: false, height: null };
  const normalized = normalize(dock.getBoundingClientRect().height);
  if (normalized === null) return { measured: false, changed: false, height: null };
  return { measured: true, changed: false, height: normalized };
}

/**
 * Measure the committed dock and publish it. The composer is the normal
 * publisher; this is the bounded fallback for a pane whose session never gets a
 * publication (a cold switch can reveal a pane while the dock still belongs to
 * another session), which runs a frame later, when every layout effect of the
 * commit that revealed the pane has finished.
 */
export function syncComposerDockHeightFromDom(
  sessionId: string | null | undefined,
  selector = ".composer-dock",
): ComposerDockHeightSample {
  const sample = measureComposerDockHeight(selector);
  const height = sample.height;
  if (!sample.measured || height === null) return sample;
  return publish(sessionId, height);
}

/**
 * Fall back to the height `sessionId` last measured. This is a hint, never a
 * measurement: it is a hint for a dock that cannot be measured at all, and it
 * deliberately does not claim the dock, so a real publication still wins.
 */
export function applyRememberedComposerDockHeight(
  sessionId: string | null | undefined,
): ComposerDockHeightSample {
  const height = recallComposerDockHeight(sessionId);
  if (height === undefined) return { measured: false, changed: false, height: null };
  const changed = writeComposerDockHeight(height);
  if (changed) dispatchLayoutEvent();
  return { measured: false, changed, height };
}

/**
 * Read-only view of the last publication, for diagnostics only. It reports what
 * the composer believes it published, so a recorder can tell "the pane is still
 * resolving the departing session's reserve" from "the reserve itself moved".
 */
export function describeComposerDockHeight(): {
  revision: number;
  owner: string;
  height: number | null;
} {
  return {
    revision: publicationRevision,
    owner: publishedSessionId ? publishedSessionId.slice(0, 8) : "",
    height: publishedHeight,
  };
}
