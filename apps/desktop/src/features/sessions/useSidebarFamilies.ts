import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PluginSummary, SessionSummary } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { buildFamilies, createLinkReader, eligibleSidebarIds, type Parents } from "../../lib/sidebar-families";

export function useSidebarLinks(sessions: SessionSummary[], plugins: PluginSummary[],
  pinned: ReadonlySet<string>, archived: (session: SessionSummary) => boolean) {
  const eligible = useMemo(() => eligibleSidebarIds(sessions, plugins, pinned, archived),
    [sessions, plugins, pinned, archived]);
  const [parents, setParents] = useState<Parents>(() => new Map());
  const reader = useRef<ReturnType<typeof createLinkReader> | null>(null);
  useEffect(() => {
    const links = createLinkReader(api.getSessionCollaborationLinks, setParents);
    reader.current = links;
    return () => { links.dispose(); reader.current = null; };
  }, []);
  useEffect(() => { reader.current?.update([...eligible]); }, [eligible]);
  return { eligible, parents };
}

type Section = "pinned" | "projects" | "sessions";
type Destination = { section: Section; project?: string };

// Reveal once per navigation (or pin relocation), never on streaming updates.
export function useSidebarDestination(selected: string | null | undefined,
  locate: (id: string) => Destination | undefined, open: (destination: Destination) => void) {
  const [pin, setPin] = useState<{ id: string; selection: typeof selected }>();
  const focus = pin?.selection === selected ? pin : undefined;
  const id = focus?.id ?? selected;
  const destination = id ? locate(id) : undefined;
  const section = destination?.section;
  const project = destination?.project;
  useLayoutEffect(() => {
    if (pin && pin.selection !== selected) setPin(undefined);
  }, [pin, selected]);
  useLayoutEffect(() => {
    if (!id || !section) return;
    open({ section, project });
    // History lists own scrolling once their ancestors have mounted.
    const shortcut = section === "pinned" && !project;
    if (!focus && !shortcut) return;
    const frame = requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
      if (shortcut) row?.scrollIntoView({ block: "nearest" });
      if (focus) {
        const menu = row?.querySelector<HTMLElement>('[data-action="session-menu"]');
        (menu ?? document.querySelector<HTMLElement>('[data-action="session-sort"]'))?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [id, section, project, focus]);
  return { target: id, restorePinFocus: (id: string) => setPin({ id, selection: selected }) };
}

export function useSidebarFamilyTree(items: SessionSummary[], links: ReturnType<typeof useSidebarLinks>,
  attention: (id: string) => "failed" | "permission" | undefined, target?: string | null) {
  const { roots, nodes } = useMemo(() => buildFamilies(items, links.parents, links.eligible, attention),
    [items, links.parents, links.eligible, attention]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const match = target ? nodes.get(target) : undefined;
  const ancestors: string[] = [];
  for (let parent = match?.parent; parent; parent = parent.parent) ancestors.push(parent.session.id);
  const route = match ? JSON.stringify([target, ancestors]) : "";
  useLayoutEffect(() => {
    if (!route) return;
    if (ancestors.length) setExpanded(current => new Set([...current, ...ancestors]));
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-sidebar-session-row="${CSS.escape(target!)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [route]);
  function toggle(id: string) {
    setExpanded(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
  return { roots, expanded, toggle };
}
