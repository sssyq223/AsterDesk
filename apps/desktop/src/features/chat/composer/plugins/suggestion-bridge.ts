/** One line beside the draft. Only explicit acceptance may write to the editor. */
import { PREDICTOR_ID, TabPredictionCache } from "../../../../lib/tab-prediction-cache";
import { isImageReference } from "../image-attachments";
import type { ComposerFileReference } from "../model";

export type ComposerDraftHandle = {
  readonly modelKey?: string;
  read(): { sessionId: string; text: string; composing?: boolean; pasting?: boolean; references: ComposerFileReference[] } | null;
  write(text: string, references: ComposerFileReference[], caret: number, focus: boolean): void;
};

/** One suggestion the shell may draw in the placeholder layer. */
export type ComposerSuggestion = {
  readonly pluginId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly text: string;
  /** Only authenticated bundled predictions have no clock. */
  readonly expiresAt: number | null;
};

/** What the main process asks the shell to consider. */
export type ComposerSuggestionOffer = ComposerSuggestion & { readonly modelKey?: string };

/** Whether the offer is on screen now. */
export type ComposerSuggestionOutcome =
  | { shown: true }
  | { shown: false; reason: "unsupported" | "session-not-visible" | "draft-not-empty" | "stale-turn" };

/** Narrowing filter for a host-ordered clear; nothing named means everything. */
export type ComposerSuggestionFilter = {
  readonly pluginId?: string;
  readonly sessionId?: string;
};

export function allowsReferences(expiresAt: number | null, references: readonly ComposerFileReference[], pasting = false) {
  return expiresAt === null ? references.every(isImageReference) : !pasting && !references.length;
}

function hasInput(draft: { text: string; composing?: boolean }): boolean {
  return !!draft.composing || draft.text.length > 0;
}

function now(): number {
  return Date.now();
}

export class ComposerSuggestionBridge {
  private readonly handles: ComposerDraftHandle[] = [];
  private readonly listeners = new Set<() => void>();
  private current: ComposerSuggestion | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private readonly cache: TabPredictionCache;
  private awaiting?: string;
  // A live, authorized prediction can be hidden by input without being consumed.
  private hidden = false;

  constructor(storage?: Storage) {
    this.cache = new TabPredictionCache(storage);
  }

  /** Lend the bridge a composer; the returned call takes it back. */
  register(handle: ComposerDraftHandle): () => void {
    this.set(null);
    this.handles.push(handle);
    const id = handle.read()?.sessionId;
    this.awaiting = id && this.cache.read(id) ? id : undefined;
    return () => {
      const index = this.handles.lastIndexOf(handle);
      if (index === -1) return;
      const active = index === this.handles.length - 1;
      this.handles.splice(index, 1);
      if (active) {
        this.awaiting = undefined;
        this.set(null);
      }
    };
  }

  hasSaved(handle: ComposerDraftHandle): boolean {
    return this.handles.at(-1) === handle && !!this.awaiting;
  }

  /** Called only after Main confirms the visible project, grants and opt-in. */
  restore(handle: ComposerDraftHandle): void {
    if (!this.hasSaved(handle) || this.current) return;
    const live = handle.read();
    if (!live || live.sessionId !== this.awaiting) return;
    const row = this.cache.read(live.sessionId);
    this.awaiting = undefined;
    if (!row) return;
    if (row.modelKey !== handle.modelKey) return this.cache.clear(live.sessionId);
    if (allowsReferences(null, live.references)) {
      this.set(
        { pluginId: PREDICTOR_ID, sessionId: live.sessionId, text: row.text, turnId: row.turnId, expiresAt: null },
        hasInput(live),
      );
    }
  }

  publish(handle: ComposerDraftHandle): void {
    if (this.handles.at(-1) !== handle) return;
    const line = this.current;
    if (!line) return;
    const live = handle.read();
    if (!live || live.sessionId !== line.sessionId) return this.set(null);
    if (!allowsReferences(line.expiresAt, live.references, live.pasting)) return this.dismiss();
    if (line.expiresAt === null) this.set(line, hasInput(live));
    else if (hasInput(live)) this.dismiss();
  }

  /** The suggestion on screen, or `null`. Stable between changes. */
  get(): ComposerSuggestion | null {
    return this.hidden ? null : this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Only a live composer may claim display. A bundled offer for another
   * session is saved without touching the visible suggestion or draft.
   */
  offer(offer: ComposerSuggestionOffer): ComposerSuggestionOutcome {
    const handle = this.handles.at(-1);
    const live = handle?.read();
    if (offer.expiresAt === null) {
      if (offer.pluginId !== PREDICTOR_ID || !offer.turnId) return { shown: false, reason: "unsupported" };
      if (live?.sessionId !== offer.sessionId) {
        // Never borrow the visible editor's model, attachments, draft or slot.
        this.cache.save(offer.sessionId, { text: offer.text, turnId: offer.turnId, modelKey: offer.modelKey });
        return { shown: false, reason: "session-not-visible" };
      }
      if (offer.modelKey && handle?.modelKey && offer.modelKey !== handle.modelKey) {
        return { shown: false, reason: "stale-turn" };
      }
    }
    if (!live || (live.composing && offer.expiresAt !== null)) return { shown: false, reason: "unsupported" };
    if (live.sessionId !== offer.sessionId) return { shown: false, reason: "session-not-visible" };
    const hidden = hasInput(live);
    if ((hidden && offer.expiresAt !== null) || !allowsReferences(offer.expiresAt, live.references, live.pasting)) {
      return { shown: false, reason: "draft-not-empty" };
    }
    // The main process dates the offer when the plugin made it, so an offer
    // that arrives after its own lifetime describes a moment that is over.
    if (offer.expiresAt !== null && offer.expiresAt <= now()) return { shown: false, reason: "stale-turn" };
    if (offer.expiresAt === null && offer.turnId) {
      this.cache.save(offer.sessionId, { text: offer.text, turnId: offer.turnId, modelKey: handle?.modelKey });
    } else if (this.current?.expiresAt === null || this.awaiting) this.cache.clear(offer.sessionId);
    this.awaiting = undefined;
    this.set({
      pluginId: offer.pluginId,
      sessionId: offer.sessionId,
      ...(offer.turnId ? { turnId: offer.turnId } : {}),
      text: offer.text,
      expiresAt: offer.expiresAt,
    }, hidden);
    return hidden ? { shown: false, reason: "draft-not-empty" } : { shown: true };
  }

  /**
   * Take the suggestion: the draft becomes its text, the caret lands at the end
   * and the input takes focus, which is exactly what typing that sentence would
   * have done. The existing references are kept, so an image staged in the
   * meantime is not lost.
   */
  accept(): boolean {
    const suggestion = this.get();
    if (!suggestion) return false;
    const handle = this.handles.at(-1);
    const draft = handle?.read();
    if (
      (suggestion.expiresAt !== null && suggestion.expiresAt <= now()) ||
      !handle ||
      !draft ||
      draft.sessionId !== suggestion.sessionId
    ) {
      this.dismiss();
      return false;
    }
    // A keystroke can reach the editor before React publishes its draft.
    if (hasInput(draft)) {
      if (suggestion.expiresAt === null) this.set(suggestion, true);
      else this.dismiss();
      return false;
    }
    this.dismiss();
    handle.write(suggestion.text, [...draft.references], suggestion.text.length, true);
    return true;
  }

  /** Drop whatever is on screen. */
  dismiss(): void {
    if (this.current?.expiresAt === null) this.cache.clear(this.current.sessionId);
    this.set(null);
  }

  /** A host-ordered clear: one plugin, one session, or everything. */
  clear(filter: ComposerSuggestionFilter = {}): void {
    if (!filter.pluginId || filter.pluginId === PREDICTOR_ID) {
      this.cache.clear(filter.sessionId);
      if (!filter.sessionId || this.awaiting === filter.sessionId) this.awaiting = undefined;
    }
    const suggestion = this.current;
    if (!suggestion) return;
    if (filter.pluginId && filter.pluginId !== suggestion.pluginId) return;
    if (filter.sessionId && filter.sessionId !== suggestion.sessionId) return;
    this.set(null);
  }

  private set(next: ComposerSuggestion | null, hidden = false): void {
    if (this.current === next && this.hidden === hidden) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.current = next;
    this.hidden = hidden;
    if (next && next.expiresAt !== null) {
      // A lifetime the shell already spent is not a suggestion any more.
      const remaining = next.expiresAt - now();
      this.timer = setTimeout(
        () => {
          if (this.current === next) this.dismiss();
        },
        Math.max(0, remaining),
      );
    }
    for (const listener of [...this.listeners]) listener();
  }
}

/** The app window's suggestion slot. */
export const composerSuggestion = new ComposerSuggestionBridge();
