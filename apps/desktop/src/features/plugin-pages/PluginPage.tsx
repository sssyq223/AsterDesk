import { useTranslation } from "react-i18next";
import { IconPlug } from "../../components/icons";
import { PluginViewTab } from "../../components/workpanel/PluginViewTab";
import { WorkTabEmpty } from "../../components/workpanel/WorkTabEmpty";
import { useBlockingOverlayActive } from "../../lib/blocking-overlay";
import { isRemoteProjectPath } from "../../lib/sidebar-session-groups";
import { pluginViewPageKey } from "../../lib/plugin-view-context";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { useAppStore } from "../../stores/app-store";

export function PluginPage({ viewRef, searchOpen = false }: { viewRef: string | null; searchOpen?: boolean }) {
  const { t } = useTranslation();
  const view = useAppStore(s => s.pluginViews.find(item => item.placement === "sidebar" && item.ref === viewRef));
  const blocked = useBlockingOverlayActive();
  const sessionId = useAppStore(s => view?.scope === "global"
    ? undefined : s.activeSessionId ?? undefined);
  const pageKey = useAppStore(s => {
    if (!view || view.scope === "global") return "global";
    if (isRemoteProjectPath(s.workspace?.path) || (view.scope === "project" && !s.workspace?.path)) return null;
    return pluginViewPageKey(view.scope, sessionId, s);
  });
  if (!view) return <WorkTabEmpty icon={IconPlug} title={t("nav.pluginEntries")} body={t("nav.pluginPageUnavailable")} />;
  const Icon = pluginViewIcon(view.icon) ?? IconPlug;
  return (
    <section className="plugin-page" aria-label={view.title} data-plugin-page={view.ref}>
      <header className="plugin-page-header">
        <Icon size={16} aria-hidden />
        <h2 title={view.title}>{view.title}</h2>
        <span title={view.pluginName}>{view.pluginName}</span>
      </header>
      {pageKey === null ? (
        <WorkTabEmpty icon={Icon} title={view.title} body={t(view.scope === "project"
          ? "nav.pluginPageNeedsProject" : "nav.pluginPageNeedsSession")} />
      ) : (
        <PluginViewTab
          key={view.ref}
          standalone
          tabId={`sidebar:${view.ref}:${pageKey}`}
          pluginId={view.pluginId}
          viewId={view.viewId}
          title={view.title}
          icon={view.icon}
          scope={view.scope}
          pageKey={pageKey}
          sessionId={sessionId}
          blocked={searchOpen || blocked}
        />
      )}
    </section>
  );
}
