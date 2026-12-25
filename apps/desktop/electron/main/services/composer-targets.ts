import { randomUUID } from "node:crypto";
import type { ComposerSuggestionOffer, ComposerSuggestionOutcome } from "./composer-suggestion";

export type ComposerProbe = {
  kind: "probe";
  requestId: string;
  pluginId: string;
  sessionId: string;
  turnId: string;
};
type Owner = { pluginId: string; current: () => boolean };
type Target = {
  probe: ComposerProbe;
  snapshot: { sessionId: string };
  deadline: number;
  phase: "probing" | "ready" | "delivering";
  answer?: (empty: boolean) => void;
};

/** One target per plugin. No draft, project path or transcript is stored. */
export function createComposerTargets(deps: {
  active: () => { sessionId: string } | null;
  latest: (sessionId: string) => string | undefined;
  allowed: (pluginId: string) => Promise<boolean>;
  send: (probe: ComposerProbe) => void;
  offer: (offer: ComposerSuggestionOffer) => Promise<ComposerSuggestionOutcome>;
  now: () => number;
  timeoutMs: number;
}) {
  const targets = new Map<string, Target>();
  function remove(target: Target) {
    const id = target.probe.pluginId;
    if (targets.get(id) === target) targets.delete(id);
    target.answer?.(false);
  }
  function invalidate(pluginId?: string, sessionId?: string) {
    for (const entry of targets.values()) {
      if ((!pluginId || entry.probe.pluginId === pluginId) &&
          (!sessionId || entry.probe.sessionId === sessionId)) remove(entry);
    }
  }
  function valid(target: Target, owner: Owner) {
    return targets.get(owner.pluginId) === target && owner.current() &&
      deps.active() === target.snapshot && deps.now() < target.deadline &&
      deps.latest(target.probe.sessionId) === target.probe.turnId;
  }
  async function probe(owner: Owner, sessionId: string, turnId: string) {
    const snapshot = deps.active();
    if (!snapshot || snapshot.sessionId !== sessionId || deps.latest(sessionId) !== turnId || !owner.current()) return null;
    invalidate(owner.pluginId);
    for (const entry of targets.values()) {
      if (entry.deadline <= deps.now() || entry.snapshot !== snapshot) remove(entry);
    }
    if (targets.size >= 64) return null;
    const requestId = randomUUID();
    const entry: Target = {
      probe: { kind: "probe", requestId, pluginId: owner.pluginId, sessionId, turnId },
      snapshot, deadline: deps.now() + 60_000, phase: "probing",
    };
    targets.set(owner.pluginId, entry);
    try {
      if (!await deps.allowed(owner.pluginId) || !valid(entry, owner)) return null;
      const empty = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => entry.answer?.(false), deps.timeoutMs);
        timer.unref?.();
        entry.answer = (value) => {
          clearTimeout(timer);
          entry.answer = undefined;
          resolve(value);
        };
        deps.send(entry.probe);
      });
      if (!empty || !valid(entry, owner)) return null;
      entry.phase = "ready";
      return requestId;
    } finally {
      if (entry.phase === "probing") remove(entry);
    }
  }
  function settle(requestId: string, empty: boolean) {
    for (const entry of targets.values()) {
      if (entry.probe.requestId !== requestId || !entry.answer) continue;
      entry.answer(empty);
      return true;
    }
    return false;
  }
  async function deliver(owner: Owner, token: string, candidates: string[], ttlMs: number): Promise<ComposerSuggestionOutcome> {
    const entry = targets.get(owner.pluginId);
    if (!entry || entry.phase !== "ready" || entry.probe.requestId !== token) {
      return { shown: false, reason: "stale-turn" };
    }
    // Reserve before awaiting scope checks; parallel submissions cannot both win.
    entry.phase = "delivering";
    try {
      if (!valid(entry, owner) || !await deps.allowed(owner.pluginId) || !valid(entry, owner)) {
        return { shown: false, reason: "session-not-visible" };
      }
      const { sessionId, turnId, pluginId } = entry.probe;
      return deps.offer({ pluginId, sessionId, turnId, probeId: token, candidates, text: candidates[0], ttlMs });
    } finally {
      remove(entry);
    }
  }
  return { probe, settle, deliver, invalidate };
}
