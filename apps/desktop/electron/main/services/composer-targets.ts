import type { VisibleSelection } from "./visible-session";
import { randomUUID } from "node:crypto";
import type {
  PluginComposerSuggestCandidatesInput, PluginComposerSuggestionRegenerate,
  PluginComposerSuggestionTargetInput,
} from "@asterdesk/plugin-sdk";
import type { ComposerSuggestionOffer, ComposerSuggestionOutcome } from "./composer-suggestion";

export type ComposerProbe = PluginComposerSuggestionTargetInput & {
  kind: "probe";
  requestId: string;
  pluginId: string;
};
type Owner = {
  pluginId: string;
  runtimeId: string;
  current: (background?: boolean) => boolean;
  regenerate?: (event: PluginComposerSuggestionRegenerate) => boolean;
};
const TARGET_TTL_MS = 60_000;
type Recheck = () => Promise<boolean>;
export type BindRetained = (pluginId: string, snapshot: VisibleSelection) => Promise<Recheck | null>;
export type RetainedDelivery = {
  owner: Owner;
  recheck: Recheck;
  turnId: string;
  deadline: number;
  controls?: PluginComposerSuggestCandidatesInput["controls"];
};
type Target = {
  probe: ComposerProbe;
  owner: Owner;
  snapshot: VisibleSelection;
  deadline: number;
  phase: "probing" | "ready" | "delivering";
  answer?: (empty: boolean) => void;
  recheck?: Recheck;
};

/** Main keeps authority and opaque IDs, not the draft or candidate content. */
export function createComposerTargets(deps: {
  active: () => VisibleSelection | null;
  latest: (sessionId: string) => string | undefined;
  allowed: (pluginId: string) => Promise<boolean>;
  bindRetained?: BindRetained;
  send: (probe: ComposerProbe) => void;
  offer: (offer: ComposerSuggestionOffer, retained?: RetainedDelivery) => Promise<ComposerSuggestionOutcome>;
  now: () => number;
  timeoutMs: number;
}) {
  const targets = new Map<string, Target>();
  const groups = new Map<string, RetainedDelivery & { requestId: string }>();
  function remove(target: Target) {
    targets.delete(target.probe.requestId);
    target.answer?.(false);
  }
  function invalidateProbes(pluginId?: string, sessionId?: string) {
    for (const entry of targets.values()) {
      if ((!pluginId || entry.probe.pluginId === pluginId) &&
          (!sessionId || entry.probe.sessionId === sessionId)) remove(entry);
    }
  }
  function invalidate(pluginId?: string, sessionId?: string) {
    invalidateProbes(pluginId, sessionId);
    for (const [id, group] of groups) {
      if ((!pluginId || group.owner.pluginId === pluginId) && (!sessionId || id === sessionId)) groups.delete(id);
    }
  }
  // A failed replacement must leave the old group's refresh action usable.
  function accepted(sessionId: string, requestId: string, retained?: RetainedDelivery) {
    groups.delete(sessionId);
    if (!retained?.controls?.regenerate) return;
    if (groups.size >= 64) groups.delete(groups.keys().next().value!);
    groups.set(sessionId, { ...retained, requestId });
  }
  async function regenerate(sessionId: string, requestId: string) {
    const group = groups.get(sessionId);
    const snapshot = deps.active();
    if (!group || group.requestId !== requestId || snapshot?.sessionId !== sessionId) return false;
    const valid = () => groups.get(sessionId) === group && deps.active() === snapshot &&
      deps.latest(sessionId) === group.turnId && group.owner.current();
    if (!valid() || !await group.recheck() || !valid()) return false;
    return group.owner.regenerate?.({ sessionId, turnId: group.turnId, requestId }) ?? false;
  }
  function valid(target: Target) {
    const { sessionId, turnId, requestId, replaceRequestId } = target.probe;
    const background = target.phase === "delivering" && !!target.recheck;
    return targets.get(requestId) === target && target.owner.current(background) &&
      (background || deps.active() === target.snapshot) && deps.now() < target.deadline &&
      deps.latest(sessionId) === turnId && (!replaceRequestId || groups.get(sessionId)?.requestId === replaceRequestId);
  }
  async function probe(owner: Owner, sessionId: string, turnId: string,
    { retainForSession, replaceRequestId }: Pick<ComposerProbe, "retainForSession" | "replaceRequestId"> = {}) {
    const snapshot = deps.active();
    if (!snapshot || snapshot.sessionId !== sessionId || deps.latest(sessionId) !== turnId || !owner.current()) return null;
    const previous = replaceRequestId ? groups.get(sessionId) : undefined;
    if (replaceRequestId !== undefined && (!retainForSession || !previous || previous.requestId !== replaceRequestId ||
        previous.owner.pluginId !== owner.pluginId || previous.owner.runtimeId !== owner.runtimeId ||
        !previous.owner.current() || previous.turnId !== turnId)) return null;
    if (retainForSession && !deps.bindRetained) return null;
    // One ordinary target per plugin. Independently retained sessions can finish out of order.
    for (const entry of targets.values()) {
      if (entry.deadline <= deps.now() || (!entry.probe.retainForSession && entry.snapshot !== snapshot) ||
          (entry.probe.pluginId === owner.pluginId && (entry.probe.sessionId === sessionId ||
            (!retainForSession && !entry.probe.retainForSession)))) remove(entry);
    }
    if (targets.size >= 64) return null;
    const requestId = randomUUID();
    const entry: Target = {
      probe: { kind: "probe", requestId, pluginId: owner.pluginId, sessionId, turnId,
        ...(retainForSession && { retainForSession: true }), ...(replaceRequestId && { replaceRequestId }) },
      snapshot, owner, deadline: deps.now() + TARGET_TTL_MS, phase: "probing",
    };
    targets.set(requestId, entry);
    try {
      if (previous) {
        if (!await previous.recheck()) return null;
        entry.recheck = previous.recheck;
      } else if (retainForSession) {
        const recheck = await deps.bindRetained?.(owner.pluginId, snapshot);
        if (!recheck) return null;
        entry.recheck = recheck;
      } else if (!await deps.allowed(owner.pluginId)) return null;
      if (!valid(entry)) return null;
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
      if (!empty || !valid(entry)) return null;
      if (entry.recheck) entry.deadline = deps.now() + TARGET_TTL_MS;
      entry.phase = "ready";
      return requestId;
    } finally {
      if (entry.phase === "probing") remove(entry);
    }
  }
  function settle(requestId: string, empty: boolean) {
    const entry = targets.get(requestId);
    if (!entry?.answer) return false;
    entry.answer(empty);
    return true;
  }
  async function deliver(owner: Owner, token: string, candidates: string[], ttlMs: number,
    controls?: RetainedDelivery["controls"]): Promise<ComposerSuggestionOutcome> {
    const entry = targets.get(token);
    if (!entry || entry.phase !== "ready" || entry.probe.pluginId !== owner.pluginId || entry.owner.runtimeId !== owner.runtimeId) {
      return { shown: false, reason: "stale-turn" };
    }
    // Reserve before awaiting scope checks; parallel submissions cannot both win.
    entry.phase = "delivering";
    try {
      const { sessionId, turnId, pluginId } = entry.probe;
      const allowed = entry.recheck ?? (() => deps.allowed(pluginId));
      if (!valid(entry) || !await allowed() || !valid(entry)) {
        return { shown: false, reason: "session-not-visible" };
      }
      return deps.offer({ pluginId, sessionId, turnId, probeId: token, candidates, text: candidates[0], ttlMs },
        entry.recheck ? { owner: entry.owner, turnId, recheck: entry.recheck, deadline: entry.deadline, controls } : undefined);
    } finally {
      remove(entry);
    }
  }
  return { probe, settle, deliver, invalidate, invalidateProbes, accepted, regenerate, supportsRetention: !!deps.bindRetained };
}
