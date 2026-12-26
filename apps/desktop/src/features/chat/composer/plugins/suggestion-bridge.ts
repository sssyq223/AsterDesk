/** One line beside the draft. Only explicit acceptance may write to the editor. */
import { PREDICTOR_ID, TabPredictionCache } from "../../../../lib/tab-prediction-cache";
import { isImageReference } from "../image-attachments";
import type { ComposerFileReference } from "../model";
import { sameDraft, SuggestionCache, type SuggestionProbe } from "./suggestion-cache";
import { normalizeProjectPath } from "../../../../lib/sidebar-session-groups";
import type { AppState } from "../../../../stores/app-state";

type OwnerState = Pick<AppState, "activeProjectPath" | "workspace" | "sessionDeletionStates" | "sessions">;

export type ComposerDraftHandle = {
  readonly sessionId?: string;
  readonly modelKey?: string;
  read(): {
    sessionId: string;
    draftKey?: string;
    projectPath?: string;
    text: string;
    revision?: number;
    composing?: boolean;
    pasting?: boolean;
    references: ComposerFileReference[];
  } | null;
  write(text: string, references: ComposerFileReference[], caret: number, focus: boolean): void;
};

type SuggestionLine = {
  readonly pluginId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly text: string;
  /** Only retained groups expose a request ID, and their deadline is delivery-only. */
  readonly requestId?: string;
  readonly controls?: { navigate?: boolean; regenerate?: boolean };
  readonly expiresAt: number | null;
};

/** Only the selected line is drawn. Groups never enter the prediction cache. */
export type ComposerSuggestion = SuggestionLine & {
  readonly group?: { readonly candidates: readonly string[]; readonly index: number; readonly revision?: number };
};

export type ComposerSuggestionOffer = SuggestionLine & {
  readonly retainForSession?: boolean;
  readonly modelKey?: string;
  readonly probeId?: string;
  readonly candidates?: readonly string[];
};

/** A successful probe reports availability without changing the displayed line. */
export type ComposerSuggestionOutcome =
  | { shown: true; retained?: true }
  | { shown: false; retained?: true; reason: "unsupported" | "session-not-visible" | "draft-not-empty" | "stale-turn" };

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

type Draft = NonNullable<ReturnType<ComposerDraftHandle["read"]>>;

function empty(draft: Draft) {
  return !hasInput(draft) && !draft.pasting && !draft.references.length;
}

function now(): number {
  return Date.now();
}

export class ComposerSuggestionBridge {
  private readonly handles: ComposerDraftHandle[] = [];
  private readonly listeners = new Set<() => void>();
  private current: ComposerSuggestion | null = null;
  private readonly groups = new SuggestionCache();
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
    this.groups.leave();
    this.handles.push(handle);
    const live = handle.read();
    const id = live?.sessionId;
    if (live && !empty(live)) this.groups.clear({ sessionId: id });
    const retained = live && this.groups.current(live);
    this.awaiting = !retained && id && this.cache.read(id) ? id : undefined;
    this.set(retained ?? null);
    return () => {
      const index = this.handles.lastIndexOf(handle);
      if (index === -1) return;
      const active = index === this.handles.length - 1;
      this.handles.splice(index, 1);
      if (active) {
        this.groups.leave();
        this.awaiting = undefined;
        this.set(null);
      }
    };
  }

  draftRevision(sessionId: string): number {
    return this.groups.revision(sessionId);
  }

  /** Includes edits to an inactive draft and edits erased in one React batch. */
  draftEdited(sessionId: string): void {
    this.groups.clear({ sessionId });
    if (this.current?.group && this.current.sessionId === sessionId) this.set(null);
  }

  /** Observe transitions synchronously, including a project switch and back in one render. */
  syncOwners(next: OwnerState, prev: OwnerState): void {
    const owners = this.groups.retainedOwners;
    if (!owners.size) return;
    if ((next.workspace?.path !== prev.workspace?.path &&
        normalizeProjectPath(next.workspace?.path) !== normalizeProjectPath(prev.workspace?.path)) ||
        (next.activeProjectPath !== prev.activeProjectPath &&
        normalizeProjectPath(next.activeProjectPath) !== normalizeProjectPath(prev.activeProjectPath))) {
      this.clearRetained();
      return;
    }
    if (next.sessionDeletionStates !== prev.sessionDeletionStates) {
      for (const id of owners.keys()) {
        if (next.sessionDeletionStates[id] === "deleted") this.clearRetained(id);
      }
    }
    // A filtered or paginated catalog is not a deletion receipt.
    if (next.sessions !== prev.sessions && owners.size) {
      for (const session of next.sessions) {
        const owner = owners.get(session.id);
        if (owner && normalizeProjectPath(session.projectPath ?? next.activeProjectPath) !== (owner.projectPath ?? null)) {
          this.clearRetained(session.id);
        }
      }
    }
  }
  /** Project/session teardown must not erase the bundled prediction store. */
  clearRetained(sessionId?: string): void {
    this.groups.clear({ sessionId }, true);
    if (this.current?.requestId && (!sessionId || this.current.sessionId === sessionId)) this.set(null);
  }

  dispose(): void {
    this.groups.clear({});
    this.handles.length = 0;
    this.awaiting = undefined;
    this.set(null);
    this.listeners.clear();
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

  /** A cancelled IME or paste may leave no committed draft to publish. */
  interrupt(handle: ComposerDraftHandle): void {
    if (this.handles.at(-1) !== handle) return;
    const sessionId = handle.sessionId ?? handle.read()?.sessionId;
    if (sessionId) this.draftEdited(sessionId);
  }

  publish(handle: ComposerDraftHandle): void {
    if (this.handles.at(-1) !== handle) return;
    const live = handle.read();
    if (!live) this.groups.leave();
    else if (!empty(live)) this.draftEdited(live.sessionId);
    else this.groups.current(live); // A revision-only change also expires a pending target.
    const line = this.current;
    if (!line) return;
    if (!live || live.sessionId !== line.sessionId) return this.set(null);
    if (!allowsReferences(line.expiresAt, live.references, live.pasting)) return this.dismiss();
    if (line.expiresAt === null) this.set(line, hasInput(live));
    else if (hasInput(live) || (line.group && !this.isCurrentGroup(line, live))) this.dismiss();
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

  probe(input: SuggestionProbe): ComposerSuggestionOutcome {
    const { requestId, pluginId, sessionId, turnId } = input;
    const live = this.handles.at(-1)?.read();
    if (!live || !requestId || !pluginId || !sessionId || !turnId) return { shown: false, reason: "unsupported" };
    if (live.sessionId !== sessionId) return { shown: false, reason: "session-not-visible" };
    if (!empty(live)) return { shown: false, reason: "draft-not-empty" };
    return this.groups.issue(input, live) ? { shown: true } : { shown: false, reason: "stale-turn" };
  }

  /**
   * Only a live composer may claim display. A bundled offer for another
   * session is saved without touching the visible suggestion or draft.
   */
  offer(offer: ComposerSuggestionOffer): ComposerSuggestionOutcome {
    const { probeId, candidates, retainForSession, sessionId, expiresAt } = offer;
    const probe = probeId !== undefined ? this.groups.take(probeId) : undefined;
    if (probeId !== undefined || candidates !== undefined || retainForSession || offer.controls) {
      if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 3 ||
          candidates[0] !== offer.text || candidates.some(text => typeof text !== "string" || !text.trim()) ||
          !Number.isFinite(expiresAt) || (retainForSession && !offer.requestId) || (offer.controls && !retainForSession)) {
        return { shown: false, reason: "unsupported" };
      }
      if (!probe || probe.pluginId !== offer.pluginId || probe.sessionId !== sessionId ||
          probe.turnId !== offer.turnId || !!probe.retainForSession !== !!retainForSession) {
        return { shown: false, reason: "stale-turn" };
      }
    }
    if (expiresAt !== null && expiresAt <= now()) return { shown: false, reason: "stale-turn" };
    const handle = this.handles.at(-1);
    const otherSession = handle?.sessionId && handle.sessionId !== sessionId;
    if (otherSession && !retainForSession && expiresAt !== null) return { shown: false, reason: "session-not-visible" };
    const live = otherSession ? null : handle?.read();
    if (retainForSession && probe) {
      const active = live?.sessionId === sessionId;
      if (active && (!sameDraft(probe, live) || !empty(live))) {
        this.draftEdited(sessionId);
        return { shown: false, reason: "stale-turn" };
      }
      const line = this.line(offer, probe.revision);
      if (!this.groups.save(line)) return { shown: false, reason: "stale-turn" };
      // The deadline applies only to delivery. Never persist plugin groups or
      // disturb the active editor (including an awaiting Tab authorization).
      if (this.cache.read(sessionId)) this.cache.clear(sessionId);
      if (!active) return { shown: false, reason: "session-not-visible", retained: true };
      this.awaiting = undefined;
      this.set(line);
      return { shown: true, retained: true };
    }
    if (offer.expiresAt === null) {
      if (probeId !== undefined || candidates !== undefined || offer.pluginId !== PREDICTOR_ID || !offer.turnId) {
        return { shown: false, reason: "unsupported" };
      }
      if (live?.sessionId !== offer.sessionId) {
        // Never borrow the visible editor's model, attachments, draft or slot.
        this.groups.clear({ sessionId: offer.sessionId });
        this.cache.save(offer.sessionId, { text: offer.text, turnId: offer.turnId, modelKey: offer.modelKey });
        return { shown: false, reason: "session-not-visible" };
      }
      if (offer.modelKey && handle?.modelKey && offer.modelKey !== handle.modelKey) {
        return { shown: false, reason: "stale-turn" };
      }
    }
    if (!live || (live.composing && offer.expiresAt !== null)) return { shown: false, reason: "unsupported" };
    if (live.sessionId !== offer.sessionId) return { shown: false, reason: "session-not-visible" };
    if (probe && !sameDraft(probe, live)) return { shown: false, reason: "stale-turn" };
    const hidden = hasInput(live);
    if ((hidden && offer.expiresAt !== null) || !allowsReferences(offer.expiresAt, live.references, live.pasting)) {
      return { shown: false, reason: "draft-not-empty" };
    }
    if (offer.expiresAt === null && offer.turnId) {
      this.cache.save(offer.sessionId, { text: offer.text, turnId: offer.turnId, modelKey: handle?.modelKey });
    } else if (this.current?.expiresAt === null || this.awaiting) this.cache.clear(offer.sessionId);
    this.awaiting = undefined;
    this.groups.clear({ sessionId: offer.sessionId });
    this.set(this.line(offer, live.revision), hidden);
    return hidden ? { shown: false, reason: "draft-not-empty" } : { shown: true };
  }

  private line(offer: ComposerSuggestionOffer, revision?: number): ComposerSuggestion {
    const { pluginId, sessionId, turnId, candidates, text, expiresAt } = offer;
    return {
      pluginId, sessionId, text, expiresAt,
      ...(turnId ? { turnId } : {}),
      ...(candidates ? { group: { candidates: [...candidates], index: 0, revision } } : {}),
      ...(offer.retainForSession ? { requestId: offer.requestId } : {}),
      ...(offer.controls ? { controls: { ...offer.controls } } : {}),
    };
  }

  private isCurrentGroup(line: ComposerSuggestion, draft: Draft) {
    return line.requestId ? this.groups.current(draft) === line : draft.revision === line.group?.revision;
  }

  cycle(delta: -1 | 1): boolean {
    const line = this.current;
    const group = line?.group;
    if (!line || !group || group.candidates.length < 2) return false;
    const live = this.handles.at(-1)?.read();
    if (!live || live.sessionId !== line.sessionId || !empty(live) ||
        !this.isCurrentGroup(line, live) || line.expiresAt === null || (!line.requestId && line.expiresAt <= now())) {
      this.dismiss();
      return false;
    }
    const count = group.candidates.length;
    const index = (group.index + delta + count) % count;
    const next = { ...line, text: group.candidates[index]!, group: { ...group, index } };
    if (line.requestId) this.groups.updateSelection(next);
    this.set(next);
    return true;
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
      (suggestion.expiresAt !== null && !suggestion.requestId && suggestion.expiresAt <= now()) ||
      !handle ||
      !draft ||
      (suggestion.group && (draft.pasting || draft.references.length || !this.isCurrentGroup(suggestion, draft))) ||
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
    const sessionId = this.current?.sessionId ?? this.handles.at(-1)?.read()?.sessionId;
    if (sessionId) this.groups.clear({ sessionId });
    if (this.current?.expiresAt === null) this.cache.clear(this.current.sessionId);
    this.set(null);
  }

  /** A host-ordered clear: one plugin, one session, or everything. */
  clear(filter: ComposerSuggestionFilter = {}): void {
    this.groups.clear(filter);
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
    if (next && next.expiresAt !== null && !next.requestId) {
      // A lifetime the shell already spent is not a suggestion any more.
      const remaining = next.expiresAt - now();
      this.timer = setTimeout(
        () => {
          if (this.current === next) this.set(null);
        },
        Math.max(0, remaining),
      );
    }
    for (const listener of [...this.listeners]) listener();
  }
}

/** The app window's suggestion slot. */
export const composerSuggestion = new ComposerSuggestionBridge();
