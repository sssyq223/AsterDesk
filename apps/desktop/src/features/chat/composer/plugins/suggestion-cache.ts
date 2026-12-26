import type { ComposerDraftHandle, ComposerSuggestion, ComposerSuggestionFilter } from "./suggestion-bridge";

type Draft = NonNullable<ReturnType<ComposerDraftHandle["read"]>>;
type Stamp = Pick<Draft, "sessionId" | "draftKey" | "projectPath" | "revision">;
export type SuggestionProbe = {
  requestId: string;
  pluginId: string;
  sessionId: string;
  turnId: string;
  retainForSession?: boolean;
  replaceRequestId?: string;
};
type Target = SuggestionProbe & Stamp;
type Session = Stamp & { line?: ComposerSuggestion };
const LIMIT = 64;

function matches(owner: { pluginId: string; sessionId: string }, filter: ComposerSuggestionFilter) {
  return (!filter.sessionId || filter.sessionId === owner.sessionId) &&
    (!filter.pluginId || filter.pluginId === owner.pluginId);
}

export function sameDraft(stamp: Stamp, draft: Draft) {
  return stamp.sessionId === draft.sessionId && stamp.draftKey === draft.draftKey &&
    stamp.projectPath === draft.projectPath && stamp.revision === draft.revision;
}

/** Renderer-only. Pending and delivered groups share the same bounded set of
 * owners. Neither the editor handle nor any draft content is retained. */
export class SuggestionCache {
  private readonly sessions = new Map<string, Session>();
  private readonly targets = new Map<string, Target>();

  get retainedOwners(): ReadonlyMap<string, Stamp> {
    return this.sessions;
  }
  revision(sessionId: string) {
    return this.sessions.get(sessionId)?.revision ?? 0;
  }

  /** Switching editors drops ordinary probes, but not retained ones. */
  leave() {
    for (const [id, target] of this.targets) if (!target.retainForSession) this.targets.delete(id);
  }

  current(draft: Draft) {
    const session = this.sessions.get(draft.sessionId);
    if (!session) return;
    if (!sameDraft(session, draft)) {
      this.clear({ sessionId: draft.sessionId });
      return;
    }
    // Touch on activation, never on a background completion.
    this.sessions.delete(draft.sessionId);
    this.sessions.set(draft.sessionId, session);
    return session.line;
  }

  private canReplace(probe: SuggestionProbe) {
    if (probe.replaceRequestId === undefined) return true;
    const line = this.sessions.get(probe.sessionId)?.line;
    return probe.retainForSession && !!line && line.requestId === probe.replaceRequestId &&
      line.pluginId === probe.pluginId && line.turnId === probe.turnId;
  }

  issue(probe: SuggestionProbe, draft: Draft) {
    const { sessionId, revision, draftKey, projectPath } = draft;
    this.current(draft);
    if (!this.canReplace(probe)) return false;
    const stamp = { sessionId, revision, draftKey, projectPath };
    if (probe.retainForSession && !this.sessions.has(sessionId)) {
      if (this.sessions.size >= LIMIT) this.clear({ sessionId: this.sessions.keys().next().value! });
      this.sessions.set(sessionId, stamp);
    }
    for (const [id, prior] of this.targets) {
      if (prior.pluginId === probe.pluginId && prior.sessionId === sessionId) this.targets.delete(id);
    }
    if (this.targets.size >= LIMIT) this.targets.delete(this.targets.keys().next().value!);
    this.targets.set(probe.requestId, { ...probe, ...stamp });
    return true;
  }

  take(id: string) {
    const target = this.targets.get(id);
    this.targets.delete(id);
    return target && this.canReplace(target) ? target : undefined;
  }

  updateSelection(line: ComposerSuggestion) {
    const session = this.sessions.get(line.sessionId);
    if (session && session.line?.requestId === line.requestId) session.line = line;
  }

  save(line: ComposerSuggestion) {
    const session = this.sessions.get(line.sessionId);
    if (!session) return false;
    session.line = line;
    this.clearTargets({ sessionId: line.sessionId });
    return true;
  }

  private clearTargets(filter: ComposerSuggestionFilter, retainedOnly = false) {
    for (const [id, target] of this.targets) {
      if ((!retainedOnly || target.retainForSession) && matches(target, filter)) this.targets.delete(id);
    }
  }

  clear(filter: ComposerSuggestionFilter, retainedOnly = false) {
    this.clearTargets(filter, retainedOnly);
    if (filter.sessionId && !filter.pluginId) {
      this.sessions.delete(filter.sessionId);
      return;
    }
    for (const [sessionId, session] of this.sessions) {
      if (filter.sessionId && filter.sessionId !== sessionId) continue;
      if (!filter.pluginId) this.sessions.delete(sessionId);
      else if (session.line?.pluginId === filter.pluginId) delete session.line;
    }
  }
}
