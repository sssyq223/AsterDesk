import { useState } from "react";
import { Button, TooltipButton, cx } from "../../components/ui";
import {
  IconCircleAlert,
  IconCloudDown,
  IconMore,
  IconPlug,
  IconReview,
  IconSearch,
  IconTrash,
} from "../../components/icons";
import { ScopeControl } from "../../components/extensions/ScopeControl";
import { AnchoredMenu } from "../../components/settings/AnchoredMenu";
import type { ActivationScope } from "@asterdesk/shared";
import { TEMPLATE_IDS, monogram } from "./model";
import { PermissionChips } from "./presentation";
import type { PluginsPageModel } from "./usePluginsPage";
import { api } from "../../lib/api";

/**
 * Installed plugins read as the same tile grid the market uses.
 *
 * A row forced every action onto one horizontal line — update, scope, panel,
 * settings, menu — so each plugin needed a full-width band. The card gives the
 * plugin a fixed footprint, puts enable/disable in the switch where a toggle is
 * expected, and keeps the capability readout behind a dialog.
 *
 * Grouping follows the market's single grid rather than one grid per status:
 * status sections left every small group with its own one-column grid, which is
 * the same vertical stack the row layout had. Ordering carries the grouping
 * instead, and each card states its own state.
 */
export function InstalledPluginsPanel({
  t,
  plugins,
  setTab,
  loadDev,
  setTemplatePick,
  installedGroups,
  installedQuery,
  setInstalledQuery,
  rowMenu,
  setRowMenu,
  busyId,
  queueInstall,
  projects,
  currentProjectPath,
  run,
  refreshPlugins,
  reloadingId,
  reloadPlugin,
  setSettingsPlugin,
  servicesByPlugin,
  openDetail,
  selectedId,
}: PluginsPageModel) {
  const rows = installedGroups.flatMap((group) => group.rows);

  return (
    <div
      id="plugins-panel-installed"
      role="tabpanel"
      aria-labelledby="plugins-tab-installed"
      className="plugins-panel"
    >
      {plugins.length === 0 ? (
        <div className="plugins-empty">
          <span className="plugins-empty-icon" aria-hidden>
            <IconPlug size={18} />
          </span>
          <p className="plugins-empty-title">{t("plugins.empty")}</p>
          <div className="plugins-empty-actions">
            <Button variant="primary" onClick={() => setTab("market")}>
              {t("plugins.browseMarket")}
            </Button>
            <Button variant="secondary" onClick={() => void loadDev()}>
              {t("plugins.loadDev")}
            </Button>
            <Button variant="secondary" onClick={() => setTemplatePick(TEMPLATE_IDS[0])}>
              {t("plugins.newFromTemplate")}
            </Button>
          </div>
        </div>
      ) : rows.length === 0 ? (
        <div className="plugins-empty">
          <span className="plugins-empty-icon" aria-hidden>
            <IconSearch size={18} />
          </span>
          <p className="plugins-empty-title">{t("plugins.noMatches")}</p>
          <div className="plugins-empty-actions">
            <Button variant="secondary" onClick={() => setInstalledQuery("")}>
              {t("plugins.clearSearch")}
            </Button>
          </div>
        </div>
      ) : (
        <div
          className="plugins-card-grid"
          role="list"
          aria-label={t("plugins.tabInstalled")}
        >
          {rows.map((plugin) => {
            const broken = plugin.status === "error" || plugin.status === "load_error";
            const menuOpen = rowMenu === plugin.id;
            const update = plugin.updateAvailable;
            const busy = busyId === plugin.id;
            return (
              <div
                key={plugin.id}
                role="listitem"
                className={cx(
                  "plugins-card",
                  "plugins-card-owned",
                  selectedId === plugin.id && "active",
                  !plugin.enabled && "off",
                  broken && "broken",
                  menuOpen && "menu-open",
                )}
              >
                <button
                  type="button"
                  className="plugins-card-hit"
                  aria-label={t("plugins.viewDetailsOf", { name: plugin.name })}
                  onClick={() => void openDetail(plugin.id)}
                >
                  <span className="plugins-card-head">
                    <span className="plugins-card-glyph" aria-hidden>
                      {broken ? <IconCircleAlert size={16} /> : monogram(plugin.name)}
                    </span>
                    <span className="plugins-card-ident">
                      <span className="plugins-card-title">
                        <span className="plugins-card-name">{plugin.name}</span>
                        {/* Provenance sits on the name line the way the market
                            card puts its verified badge there. */}
                        {plugin.source === "dev" ? (
                          <span className="plugins-tag">{t("plugins.tagLocal")}</span>
                        ) : null}
                        {plugin.bundled ? (
                          <span className="plugins-tag">{t("plugins.tagBundled")}</span>
                        ) : null}
                      </span>
                      <span className="plugins-card-meta">
                        <span className="plugins-row-id">{plugin.id}</span>
                        <span className="plugins-dot" aria-hidden>
                          ·
                        </span>
                        <span>v{plugin.version}</span>
                      </span>
                    </span>
                  </span>

                  {plugin.errorMessage ? (
                    <span className="plugins-row-error">{plugin.errorMessage}</span>
                  ) : null}

                  {/* Same reading order as a market card: what it does, then the
                      permissions it asks for. High-risk grants are the red chips,
                      so they belong on the tile rather than behind a dialog. */}
                  {plugin.description ? (
                    <span className="plugins-card-desc">{plugin.description}</span>
                  ) : null}
                  <PermissionChips permissions={plugin.permissions} />
                </button>

                {/* The switch keeps the top-right corner the market card gives
                    its CTA, but sits outside the hit target: a button cannot
                    nest inside a button, so the corner is positioned instead. */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={plugin.enabled}
                  aria-label={
                    plugin.enabled ? t("plugins.disable") : t("plugins.enable")
                  }
                  className={cx(
                    "settings-toggle",
                    "plugins-card-switch",
                    plugin.enabled && "on",
                    busy && "is-busy",
                  )}
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      if (plugin.enabled) await api.disablePlugin(plugin.id);
                      else await api.enablePlugin(plugin.id);
                      await refreshPlugins();
                    })
                  }
                >
                  <span className="settings-toggle-thumb" />
                </button>

                {/* Scope and actions share the foot so the card keeps its shape;
                    a separate scope row made every tile read half-empty. */}
                <div className="plugins-card-foot">
                  <ScopeControl
                    target={plugin}
                    label={plugin.name}
                    compact
                    projects={projects}
                    currentProjectPath={currentProjectPath}
                    onSetEnabled={(enabled) =>
                      run(async () => {
                        if (enabled) await api.enablePlugin(plugin.id);
                        else await api.disablePlugin(plugin.id);
                        await refreshPlugins();
                      })
                    }
                    onSetScope={(scope: ActivationScope) =>
                      run(async () => {
                        await api.setPluginScope(plugin.id, scope);
                        await refreshPlugins();
                      })
                    }
                  />
                  <div className="plugins-row-actions">
                    {/* An update used to be announced by a page-wide banner.
                        The card that owns the update carries the action, so the
                        banner has nothing left to say. */}
                    {update ? (
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          queueInstall({
                            id: plugin.id,
                            name: plugin.name,
                            version: update.version,
                            permissions: plugin.permissions ?? [],
                            newPermissions: update.permissionDiff ?? [],
                          })
                        }
                      >
                        {busy ? t("plugins.updating") : t("plugins.updateNow")}
                      </Button>
                    ) : null}
                    <AnchoredMenu
                      open={menuOpen}
                      onClose={() => setRowMenu(null)}
                      menuClassName="plugins-menu is-end"
                      label={t("plugins.rowActions", { name: plugin.name })}
                      role="menu"
                      align="end"
                      trigger={(ref) => (
                        <TooltipButton
                          ref={ref}
                          type="button"
                          className="plugins-icon-btn"
                          tooltip={t("plugins.rowActions", { name: plugin.name })}
                          ariaLabel={t("plugins.rowActions", { name: plugin.name })}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          onClick={() =>
                            setRowMenu((cur) => (cur === plugin.id ? null : plugin.id))
                          }
                        >
                          <IconMore size={15} />
                        </TooltipButton>
                      )}
                    >
                      {plugin.source === "dev" ? (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={busy || reloadingId === plugin.id}
                          onClick={() => {
                            setRowMenu(null);
                            void reloadPlugin(plugin.id);
                          }}
                        >
                          <IconReview size={14} />
                          {t("plugins.reload")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setRowMenu(null);
                          void run(async () => {
                            await api.setPluginAutoUpdate(plugin.id, !plugin.autoUpdate);
                            await refreshPlugins();
                          });
                        }}
                      >
                        <IconCloudDown size={14} />
                        {plugin.autoUpdate
                          ? t("plugins.disableAutoUpdate")
                          : t("plugins.enableAutoUpdate")}
                      </button>
                      {plugin.ui?.panel || plugin.ui?.settingsView || plugin.settings?.length ? (
                        <>
                          <div className="plugins-menu-sep" />
                          {plugin.ui?.panel ? (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setRowMenu(null);
                                void run(() => api.openPluginPanel(plugin.id));
                              }}
                            >
                              {t("plugins.openPanel")}
                            </button>
                          ) : null}
                          {plugin.ui?.settingsView || plugin.settings?.length ? (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setRowMenu(null);
                                if (!plugin.ui?.settingsView || !plugin.enabled) setSettingsPlugin(plugin);
                                else void run(async () => {
                                  try {
                                    const result = await api.openPluginSettings(plugin.id);
                                    if (!result.opened) setSettingsPlugin(plugin);
                                  } catch (error) {
                                    setSettingsPlugin(plugin);
                                    throw error;
                                  }
                                });
                              }}
                            >
                              {t("plugins.openSettings")}
                            </button>
                          ) : null}
                        </>
                      ) : null}
                      {/* A bundled plugin belongs to the application: the host
                          refuses the removal, so the action is not offered
                          (ADR 0104, ADR 0241). */}
                      {plugin.bundled ? null : (
                        <>
                          <div className="plugins-menu-sep" />
                          <button
                            type="button"
                            role="menuitem"
                            className="danger"
                            onClick={() => {
                              setRowMenu(null);
                              void run(async () => {
                                await api.uninstallPlugin(plugin.id);
                                await refreshPlugins();
                              });
                            }}
                          >
                            <IconTrash size={14} />
                            {t("plugins.uninstall")}
                          </button>
                        </>
                      )}
                    </AnchoredMenu>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
