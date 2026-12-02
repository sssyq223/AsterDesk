import { Button, TooltipButton, cx } from "../components/ui";
import { IconCloudDown, IconDownload, IconMore, IconPlug } from "../components/icons";
import { AnchoredMenu } from "../components/settings/AnchoredMenu";
import { SearchField } from "../features/plugins/presentation";
import { InstalledPluginsPanel } from "../features/plugins/InstalledPluginsPanel";
import { MarketplacePanel } from "../features/plugins/MarketplacePanel";
import { PluginDetailSheet } from "../features/plugins/PluginDetailSheet";
import { PluginDialogs } from "../features/plugins/PluginDialogs";
import { usePluginsPage } from "../features/plugins/usePluginsPage";
import { MarketplaceSourceSelect } from "../components/plugins/MarketplaceSourceSettings";

export function PluginsPage({ embedded = false }: { embedded?: boolean }) {
  const page = usePluginsPage();
  const {
    t,
    tab,
    setTab,
    refreshMarket,
    query,
    setQuery,
    headerMenu,
    setHeaderMenu,
    overflowActions,
    stats,
    plugins,
    installedQuery,
    filteredInstalled,
    setInstalledQuery,
    marketLoading,
    market,
    settings,
    setMarketSource,
  } = page;

  return (
    <div className={embedded ? undefined : "thread-scroll"}>
      <div className={cx(!embedded && "page-frame", "plugins-page")}>
        {/* Embedded in settings the section title already names the page, so the
            header shell must not render: an empty one still costs the page gap
            and pushed the toolbar off the shared title rhythm. */}
        {!embedded && (
          <div className="page-header plugins-page-header">
            <div className="plugins-title-block">
              <span className="plugins-title-icon" aria-hidden>
                <IconPlug size={14} />
              </span>
              <div className="plugins-title-copy">
                <h1 className="page-title">{t("plugins.title")}</h1>
              </div>
            </div>
          </div>
        )}

        {/* Two rows: search on the left with the page actions on the right,
            then the catalogue tabs on a line of their own. */}
        <div className="plugins-toolbar">
          <div className="plugins-toolbar-row">
            <div className="plugins-toolbar-search">
              {tab === "installed" ? (
                plugins.length ? (
                  <SearchField
                    value={installedQuery}
                    onChange={setInstalledQuery}
                    placeholder={t("plugins.searchInstalled")}
                  />
                ) : null
              ) : (
                <SearchField
                  value={query}
                  onChange={setQuery}
                  placeholder={t("plugins.marketSearchPlaceholder")}
                />
              )}
            </div>
            <div className="plugins-toolbar-actions">
          {tab === "market" && settings ? (
            <MarketplaceSourceSelect
              settings={settings}
              onSourceRefreshed={(source) => {
                setMarketSource(source);
                void refreshMarket(query);
              }}
            />
          ) : null}
          {tab === "market" ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void refreshMarket(query, { refreshRemote: true })}
            >
              <IconCloudDown size={14} />
              {t("plugins.refreshMarket")}
            </Button>
          ) : tab === "installed" ? (
            <Button variant="primary" size="sm" onClick={() => setTab("market")}>
              <IconDownload size={14} />
              {t("plugins.browseMarket")}
            </Button>
          ) : null}
          <AnchoredMenu
            className="plugins-menu-wrap"
            open={headerMenu}
            onClose={() => setHeaderMenu(false)}
            menuClassName="plugins-menu is-end"
            label={t("plugins.moreActions")}
            role="menu"
            align="end"
            trigger={(ref) => (
              <TooltipButton
                ref={ref}
                type="button"
                className="plugins-icon-btn plugins-header-menu"
                ariaLabel={t("plugins.moreActions")}
                tooltip={t("plugins.moreActions")}
                aria-haspopup="menu"
                aria-expanded={headerMenu}
                onClick={() => setHeaderMenu((open) => !open)}
              >
                <IconMore size={16} />
              </TooltipButton>
            )}
          >
                {overflowActions.map((action) => (
                  <button
                    key={action.key}
                    type="button"
                    role="menuitem"
                    data-action={action.key}
                    onClick={() => {
                      setHeaderMenu(false);
                      void action.run();
                    }}
                  >
                    {t(`plugins.${action.key}`)}
                  </button>
                ))}
          </AnchoredMenu>
            </div>
          </div>
            <div className="plugins-segment" role="tablist" aria-label={t("plugins.title")}>
              <button
                type="button"
                role="tab"
                id="plugins-tab-installed"
                aria-selected={tab === "installed"}
                aria-controls="plugins-panel-installed"
                className={cx("plugins-segment-btn", tab === "installed" && "active")}
                onClick={() => setTab("installed")}
              >
                {t("plugins.tabInstalled")}
                <span className="plugins-segment-count">{stats.total}</span>
              </button>
              <button
                type="button"
                role="tab"
                id="plugins-tab-market"
                aria-selected={tab === "market"}
                aria-controls="plugins-panel-market"
                className={cx("plugins-segment-btn", tab === "market" && "active")}
                onClick={() => setTab("market")}
              >
                {t("plugins.tabMarket")}
                {market.length ? (
                  <span className="plugins-segment-count">{market.length}</span>
                ) : null}
              </button>
            </div>
        </div>
        {tab === "installed" ? (
          <InstalledPluginsPanel {...page} />
        ) : (
          <MarketplacePanel {...page} />
        )}
      </div>

      <PluginDetailSheet {...page} />
      <PluginDialogs {...page} />
    </div>
  );
}
