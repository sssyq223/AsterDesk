import { isActiveInProject, type PluginSummary, type SessionSummary } from "@asterdesk/shared";

export function eligibleSidebarIds(sessions: SessionSummary[], plugins: PluginSummary[],
  pinned: ReadonlySet<string>, archived: (session: SessionSummary) => boolean) {
  const providers = plugins.filter(plugin => plugin.enabled && plugin.sessionCollaborationSidebar);
  const ids = new Set<string>();
  if (!providers.length) return ids;
  const scopes = new Map<string, boolean>();
  for (const session of sessions) {
    if ((session.source && session.source !== "desktop") || pinned.has(session.id) || archived(session)) continue;
    const path = session.projectPath ?? "";
    if (!scopes.has(path)) scopes.set(path, providers.some(plugin => isActiveInProject(plugin, path)));
    if (scopes.get(path)) ids.add(session.id);
  }
  return ids;
}

export const FAMILY_PAGE_SIZE = 10;
export type Parents = ReadonlyMap<string, string | null>;
type ReadLinks = (sessionIds: string[]) => Promise<{ links: { sessionId: string; creatorSessionId: string }[] }>;

// Creation provenance is immutable. Cache misses too, but only while the
// corresponding sessions remain eligible. Serialize batches across renders.
export function createLinkReader(read: ReadLinks, publish: (parents: Parents) => void) {
  const cache = new Map<string, string | null>();
  let wanted = new Set<string>();
  let pending = new Set<string>();
  let running = false;
  let disposed = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (!disposed && pending.size) {
        const batch: string[] = [];
        for (const id of pending) {
          pending.delete(id);
          batch.push(id);
          if (batch.length === 500) break;
        }
        try {
          const { links } = await read(batch);
          if (disposed) return;
          const byId = new Map(links.map(link => [link.sessionId, link.creatorSessionId]));
          for (const id of batch) {
            if (!wanted.has(id)) continue;
            cache.set(id, byId.get(id) ?? null);
            pending.delete(id);
          }
        } catch {
          if (!disposed) console.warn("Sidebar collaboration links unavailable");
        }
      }
      if (!disposed) publish(new Map(cache));
    } finally {
      running = false;
    }
  }
  return {
    update(ids: string[]) {
      if (disposed) return;
      if (ids.length === wanted.size && ids.every(id => wanted.has(id)) &&
        (running || cache.size === wanted.size)) return;
      wanted = new Set(ids);
      for (const id of cache.keys()) if (!wanted.has(id)) cache.delete(id);
      pending = new Set(ids.filter(id => !cache.has(id)));
      void drain();
    },
    dispose() { disposed = true; pending.clear(); },
  };
}

export interface FamilyNode {
  session: SessionSummary;
  parent?: FamilyNode;
  children: FamilyNode[];
  rootIndex: number;
  failed: number;
  permission: number;
}

// items is one already ordered project (or temporary history). Never follow
// a link out of this list, and leave corrupt cycles as independent rows.
export function buildFamilies(items: SessionSummary[], parents: Parents,
  eligible: ReadonlySet<string>, attention: (id: string) => "failed" | "permission" | undefined) {
  const nodes = new Map<string, FamilyNode>();
  for (const session of items) {
    const status = attention(session.id);
    nodes.set(session.id, { session, children: [], rootIndex: -1,
      failed: Number(status === "failed"), permission: Number(status === "permission") });
  }
  for (const [id, node] of nodes) {
    const creator = parents.get(id);
    if (creator && eligible.has(id) && eligible.has(creator)) node.parent = nodes.get(creator);
  }
  const done = new Set<FamilyNode>();
  for (const node of nodes.values()) {
    if (done.has(node)) continue;
    const path = new Set<FamilyNode>();
    let cursor: FamilyNode | undefined = node;
    while (cursor && !done.has(cursor) && !path.has(cursor)) {
      path.add(cursor);
      cursor = cursor.parent;
    }
    if (cursor && path.has(cursor)) {
      while (cursor?.parent) {
        const next: FamilyNode = cursor.parent;
        cursor.parent = undefined;
        cursor = next;
      }
    }
    for (const item of path) done.add(item);
  }
  const roots: FamilyNode[] = [];
  for (const node of nodes.values()) {
    if (node.parent) node.parent.children.push(node);
    else { node.rootIndex = roots.length; roots.push(node); }
  }
  const ordered = [...roots];
  for (const node of ordered) {
    for (const child of node.children) {
      child.rootIndex = node.rootIndex;
      ordered.push(child);
    }
  }
  for (const node of ordered.reverse()) {
    if (!node.parent) continue;
    node.parent.failed += node.failed;
    node.parent.permission += node.permission;
  }
  return { roots, nodes };
}

export function visibleFamilyRows(roots: FamilyNode[], limit: number, expanded: ReadonlySet<string>) {
  const stack = roots.slice(0, limit).reverse().map(node => ({ node, depth: 0 }));
  const rows: typeof stack = [];
  while (stack.length) {
    const row = stack.pop()!;
    rows.push(row);
    if (!expanded.has(row.node.session.id)) continue;
    for (let i = row.node.children.length - 1; i >= 0; i--) {
      stack.push({ node: row.node.children[i], depth: row.depth + 1 });
    }
  }
  return rows;
}
