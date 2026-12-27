import { useMemo, type ReactNode } from "react";
import { groupSidebarSessionsByTime } from "../../lib/sidebar-session-groups";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@asterdesk/shared";
import { FAMILY_PAGE_SIZE, visibleFamilyRows } from "../../lib/sidebar-families";
import { useFamilyPage, type useSidebarLinks } from "./useSidebarFamilies";

export function SidebarFamilies({ items, pinned, links, target, hidden, attention, renderRow }: {
  items: SessionSummary[];
  pinned?: ReadonlySet<string>;
  links: ReturnType<typeof useSidebarLinks>;
  target?: string | null;
  hidden: boolean;
  attention: (id: string) => "failed" | "permission" | undefined;
  renderRow: (session: SessionSummary) => ReactNode;
}) {
  const { t } = useTranslation();
  const history = useMemo(() => {
    if (hidden) return [];
    if (!pinned) return items;
    return groupSidebarSessionsByTime(items.filter(session => !pinned.has(session.id)))
      .flatMap(group => group.sessions);
  }, [hidden, items, pinned]);
  const { roots, limit, expanded, toggle, more } = useFamilyPage(history, links, attention, target);
  if (hidden) return null;
  return <>
    {visibleFamilyRows(roots, limit, expanded).map(({ node, depth }) => {
      const { session, children } = node;
      if (!depth && !children.length) return renderRow(session);
      const open = expanded.has(session.id);
      const failed = node.failed - Number(attention(session.id) === "failed");
      const pending = node.permission - Number(attention(session.id) === "permission");
      const title = [t("nav.familyChildren", { count: children.length }),
        pending ? t("nav.familyPending", { count: pending }) : "",
        failed ? t("nav.familyFailed", { count: failed }) : ""].filter(Boolean).join(" · ");
      return <div className="sidebar-family-row" key={session.id} style={{ marginInlineStart: Math.min(depth, 4) * 12 }}>
        {children.length > 0 && <button type="button" className="sidebar-family-toggle"
          aria-expanded={open} title={title} aria-label={title} onClick={() => toggle(session.id)}>
          <span aria-hidden>{open ? "▾" : "▸"}</span>{children.length}
          {pending > 0 && <span className="family-pending" aria-hidden>!{pending}</span>}
          {failed > 0 && <span className="family-failed" aria-hidden>×{failed}</span>}
        </button>}
        {renderRow(session)}
      </div>;
    })}
    {limit < roots.length && <button className="sidebar-family-more" type="button" onClick={more}>
      {t("nav.loadMoreCount", { count: Math.min(roots.length - limit, FAMILY_PAGE_SIZE) })}
    </button>}
  </>;
}
