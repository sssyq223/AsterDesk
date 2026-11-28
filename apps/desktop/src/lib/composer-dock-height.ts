/**
 * The composer dock publishes its height through one document-level custom
 * property, but that height belongs to the session the composer is showing.
 * Retained panes (ADR 0137) all stay mounted, and React runs a revealed pane's
 * layout effects before the composer's, so restoring a pane's scroll offset
 * measured the previous session's reserve. A running session's dock is taller
 * (stop control, queued prompts, changes summary), so switching into or out of
 * one shifted every row by that difference.
 *
 * Remember the measured height per session and let the revealing pane apply its
 * own value before it positions itself. All writers share one publisher, so the
 * property is still only invalidated when the value actually changes.
 */
const rememberedHeights = new Map<string, number>();

/** Last height actually written to the document, to skip redundant writes. */
let publishedHeight: number | null = null;

function documentRoot(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.documentElement;
}

function normalize(height: number): number | null {
  if (!Number.isFinite(height)) return null;
  const rounded = Math.round(height);
  return rounded > 0 ? rounded : null;
}

/** Forget every remembered height. Intended for tests. */
export function resetComposerDockHeights(): void {
  rememberedHeights.clear();
  publishedHeight = null;
}

/** Record the dock height measured while `sessionId` owned the composer. */
export function rememberComposerDockHeight(
  sessionId: string | null | undefined,
  height: number,
): void {
  const normalized = normalize(height);
  if (!sessionId || normalized === null) return;
  rememberedHeights.set(sessionId, normalized);
}

/** The last height measured for `sessionId`, if that session has been seen. */
export function recallComposerDockHeight(
  sessionId: string | null | undefined,
): number | undefined {
  if (!sessionId) return undefined;
  return rememberedHeights.get(sessionId);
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
 * Apply the height this session last published, before the pane measures its own
 * layout. Returns true when a remembered value was available and written.
 */
export function applyRememberedComposerDockHeight(
  sessionId: string | null | undefined,
): boolean {
  const height = recallComposerDockHeight(sessionId);
  if (height === undefined) return false;
  return writeComposerDockHeight(height);
}

/**
 * Measure the mounted composer dock and publish it. The composer commits in the
 * same pass as the panes but publishes from its own layout effect, which runs
 * after theirs, so a revealing pane calls this first instead of measuring the
 * previous session's reserve. Returns true when the document value changed.
 */
export function syncComposerDockHeightFromDom(selector = ".composer-dock"): boolean {
  if (typeof document === "undefined") return false;
  const dock = document.querySelector<HTMLElement>(selector);
  if (!dock) return false;
  return writeComposerDockHeight(dock.getBoundingClientRect().height);
}
