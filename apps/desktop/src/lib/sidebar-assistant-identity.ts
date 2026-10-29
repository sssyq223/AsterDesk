/** Assistant identities have a dedicated entry; their workers remain ordinary sessions. */
export function assistantIdentityIds(snapshot: {
  primarySessionId?: string;
  sessions: readonly { sessionId: string }[];
}): ReadonlySet<string> {
  return new Set([
    ...snapshot.sessions.map(session => session.sessionId),
    ...(snapshot.primarySessionId ? [snapshot.primarySessionId] : []),
  ]);
}

export function ordinarySidebarSessions<T extends { id: string }>(
  sessions: readonly T[], assistantIds: ReadonlySet<string>,
): T[] {
  return sessions.filter(session => !assistantIds.has(session.id));
}
