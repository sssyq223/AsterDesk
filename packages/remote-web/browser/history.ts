export type HistoryMessage = { id: string; role: string; turnId?: string; status?: string; steering?: boolean; parentToolCallId?: string; toolCallId?: string };
export type HistoryTurn<M> = { turnId: string; request?: M; partialBefore: boolean; partialAfter: boolean; steps?: number; durationMs?: number };
export type HistoryGroup<M> = { turnId?: string; request: M | null; responses: M[]; history?: HistoryTurn<M> };

/** A transport page may begin inside a turn. Its header never becomes a page item. */
export function groupHistoryTurns<M extends HistoryMessage>(values: M[], headers: HistoryTurn<M>[] = []): HistoryGroup<M>[] {
  const metadata = new Map(headers.map(header => [header.turnId, header]));
  const groups: HistoryGroup<M>[] = [], byTurn = new Map<string, HistoryGroup<M>>(), byRequest = new Map<string, HistoryGroup<M>>(), byTool = new Map<string, HistoryGroup<M>>();
  let current: HistoryGroup<M> | undefined;
  for (const message of values) {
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
    if (request) group.request = message;
    else group.responses.push(message);
    if (group.request) byRequest.set(group.request.id, group);
    if (message.toolCallId) byTool.set(message.toolCallId, group);
    if (!message.parentToolCallId) current = group;
  }
  return groups;
}
