import Value from "typebox/value";
import Type from "typebox";

/** Only presentation identities; no transcript, workspace paths, or credentials. */
export const SidebarSnapshotSchema = Type.Object({
  version: Type.Literal(1),
  pinned: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 20000 }),
  projects: Type.Array(Type.Object({
    key: Type.String({ minLength: 1, maxLength: 2000 }),
    name: Type.String({ maxLength: 240 }),
    pinned: Type.Boolean(),
    sessionIds: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 20000 }),
  }, { additionalProperties: false }), { maxItems: 2000 }),
  sessions: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 20000 }),
}, { additionalProperties: false });
export type SidebarSnapshot = Type.Static<typeof SidebarSnapshotSchema>;

/** A published sidebar must never disclose sessions absent from this principal's catalog. */
export function filterSidebarSnapshot(snapshot: SidebarSnapshot, allowed: ReadonlySet<string>): SidebarSnapshot {
  const visible = (ids: string[]) => [...new Set(ids)].filter(id => allowed.has(id));
  return { version: 1, pinned: visible(snapshot.pinned), projects: snapshot.projects.map(project => ({ ...project, sessionIds: visible(project.sessionIds) })), sessions: visible(snapshot.sessions) };
}

export function isSidebarSnapshot(value: unknown): value is SidebarSnapshot {
  return Value.Check(SidebarSnapshotSchema, value);
}
