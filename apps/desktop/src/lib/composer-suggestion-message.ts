type Owner = { requestId: string; pluginId: string; sessionId: string; retainForSession?: boolean };
type Controls = { navigate?: boolean; regenerate?: boolean };
export type ComposerSuggestionMessage =
  | { kind: "clear"; pluginId?: string; sessionId?: string }
  | (Owner & { kind: "probe"; turnId: string; replaceRequestId?: string })
  | (Owner & {
      kind: "offer"; turnId?: string; modelKey?: string; text: string; expiresAt: number | null;
      probeId?: string; candidates?: string[]; controls?: Controls;
    });

function present(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function controlsValid(value: unknown): value is Controls {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, flag]) => (key === "navigate" || key === "regenerate") && typeof flag === "boolean");
}

/** Never reinterpret a malformed group as a single line or a scoped clear as a global one. */
export function composerSuggestionMessage(payload: unknown): ComposerSuggestionMessage | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { kind, pluginId, sessionId, requestId, turnId, probeId, candidates, controls, text,
    expiresAt, modelKey, retainForSession, replaceRequestId } = payload as Record<string, unknown>;
  if (kind === "clear") {
    if ((pluginId !== undefined && !present(pluginId)) || (sessionId !== undefined && !present(sessionId))) return null;
    return { kind, ...(pluginId ? { pluginId } : {}), ...(sessionId ? { sessionId } : {}) };
  }
  if (!present(pluginId) || !present(sessionId) || !present(requestId) ||
      (retainForSession !== undefined && typeof retainForSession !== "boolean")) return null;
  const owner = { pluginId, sessionId, requestId, ...(retainForSession ? { retainForSession: true } : {}) };
  if (kind === "probe") {
    if (!present(turnId) || controls !== undefined ||
        (replaceRequestId !== undefined && (!retainForSession || !present(replaceRequestId)))) return null;
    return { kind, ...owner, turnId, ...(replaceRequestId ? { replaceRequestId } : {}) };
  }
  if (kind !== "offer" || typeof text !== "string" || replaceRequestId !== undefined ||
      (expiresAt !== null && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)))) return null;
  const offer = { ...owner, text, expiresAt, ...(present(modelKey) ? { modelKey } : {}) };
  if (probeId !== undefined || candidates !== undefined || retainForSession || controls !== undefined) {
    if (!present(probeId) || !present(turnId) || expiresAt === null ||
        !Array.isArray(candidates) || !candidates.length || candidates.length > 3 || candidates[0] !== text ||
        !Array.from(candidates).every(line => present(line) && line.trim()) ||
        (controls !== undefined && (!retainForSession || !controlsValid(controls)))) return null;
    return { kind, ...offer, turnId, probeId, candidates, ...(controls ? { controls } : {}) };
  }
  return { kind, ...offer, ...(present(turnId) ? { turnId } : {}) };
}
