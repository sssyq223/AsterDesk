import { sidebarEntryViews } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import { pluginViewIcon, pluginViewInitial } from "../../lib/plugin-view-icons";
import { useAppStore } from "../../stores/app-store";

export function SidebarPluginEntries() {
  const { t } = useTranslation();
  const views = useAppStore(s => s.pluginViews);
  const current = useAppStore(s => s.page === "pluginView" ? s.pluginViewRef : null);
  const entries = sidebarEntryViews(views);
  if (!entries.length) return null;

  return (
    <div className="sidebar-plugin-entries no-drag" role="group" aria-label={t("nav.pluginEntries")}>
      {entries.map(view => {
        const Icon = pluginViewIcon(view.icon);
        const active = current === view.ref;
        return (
          <button
            key={view.ref}
            type="button"
            className="sidebar-primary-action"
            data-nav="plugin-view"
            data-ref={view.ref}
            aria-current={active ? "page" : undefined}
            title={view.title + " · " + view.pluginName}
            onClick={() => {
              const state = useAppStore.getState();
              if (!active) state.openPluginPage(view.ref);
              else if (state.canNavBack()) state.navBack();
              else state.setPage("chat");
            }}
          >
            {Icon ? <Icon size={14} aria-hidden /> : (
              <span className="sidebar-plugin-initial" aria-hidden>{pluginViewInitial(view.title)}</span>
            )}
            <span className="sidebar-plugin-label">{view.title}</span>
          </button>
        );
      })}
    </div>
  );
}
