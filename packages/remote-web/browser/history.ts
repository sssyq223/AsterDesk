export type HistoryMessage = { id: string; role: string; turnId?: string; historyTurnId?: string; status?: string; steering?: boolean; parentToolCallId?: string; toolCallId?: string };
export type HistoryTurn<M> = { turnId: string; liveTurnId?: string; request?: M; partialBefore: boolean; partialAfter: boolean; steps?: number; durationMs?: number; toolActions?: string[] };
export type HistoryGroup<M> = { turnId?: string; request: M | null; responses: M[]; history?: HistoryTurn<M> };

/** A transport page may begin inside a turn. Its header never becomes a page item. */
export function groupHistoryTurns<M extends HistoryMessage>(values: M[], headers: HistoryTurn<M>[] = []): HistoryGroup<M>[] {
  const metadata = new Map(headers.map(header => [header.turnId, header]));
  // Queued live turns and persisted pages can name the same request differently.
  const requests = new Map(headers.flatMap(header => header.request ? [[header.request.id, header.turnId] as const] : []));
  const aliases = new Map<string, string>();
  for (const header of headers) {
    if (header.liveTurnId && header.liveTurnId !== header.turnId) aliases.set(header.liveTurnId, header.turnId);
  }
  for (const message of values) {
    const canonical = message.historyTurnId || requests.get(message.id);
    if (message.turnId && canonical && message.turnId !== canonical) aliases.set(message.turnId, canonical);
  }
  const canonicalTurn = (id: string | undefined) => {
    const seen = new Set<string>();
    while (id && aliases.has(id) && !seen.has(id)) { seen.add(id); id = aliases.get(id); }
    return id;
  };
  const groups: HistoryGroup<M>[] = [], byTurn = new Map<string, HistoryGroup<M>>(), byRequest = new Map<string, HistoryGroup<M>>(), byTool = new Map<string, HistoryGroup<M>>();
  let current: HistoryGroup<M> | undefined;
  for (const value of values) {
    const turnId = canonicalTurn(value.historyTurnId || value.turnId);
    const message = turnId === value.turnId ? value : { ...value, turnId };
    if (!message.parentToolCallId && message.role === "user" && message.status === "queued") continue;
    const header = message.turnId ? metadata.get(message.turnId) : undefined;
    const request = message.role === "user" && !message.parentToolCallId && !message.steering;
    let group = (message.parentToolCallId ? byTool.get(message.parentToolCallId) : undefined)
      ?? (message.turnId ? byTurn.get(message.turnId) : undefined)
      ?? (header?.request ? byRequest.get(header.request.id) : undefined);
    if (!group && !request && (!message.turnId || !current?.turnId || current.turnId === message.turnId)) group = current;
    // Explicit ownership starts a distinct turn even when its request is outside the page.
    if (group && header?.request && group.request?.id !== header.request.id && !message.parentToolCallId) group = undefined;
    if (!group) {
      group = { ...(message.turnId ? { turnId: message.turnId } : {}), request: header?.request ?? null, responses: [], ...(header ? { history: header } : {}) };
      groups.push(group);
    }
    if (message.turnId) byTurn.set(message.turnId, group);
    if (header) { group.history = header; if (!group.request) group.request = header.request ?? null; }
    // The header's request (or first known request) owns the turn. Persisted
    // in-turn user messages can omit steering, but must remain visible responses.
    if (request && (!group.request || group.request.id === message.id)) group.request = message;
    else group.responses.push(message);
    if (group.request) byRequest.set(group.request.id, group);
    if (message.toolCallId) byTool.set(message.toolCallId, group);
    if (!message.parentToolCallId) current = group;
  }
  return groups;
}
