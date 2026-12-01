import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, PluginMarketSource } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Input } from "../ui";
import { SettingsMenuSelect } from "../settings/SettingsMenuSelect";

type MarketplaceSourceProps = {
  settings: AppSettings;
  onSourceRefreshed: (source: string) => void;
};

/**
 * Which catalogue the market reads from, and the write that follows a change.
 *
 * The picker and the custom-URL row are two halves of one setting, so they
 * share this rather than each carrying its own copy of the persistence path.
 */
function useMarketSource({ settings, onSourceRefreshed }: MarketplaceSourceProps) {
  const { t } = useTranslation();
  const showToast = useAppStore((s) => s.showToast);
  const source: PluginMarketSource = settings.pluginMarketSource ?? "official";

  const applySource = async (patch: Partial<AppSettings>) => {
    try {
      const nextSettings = { ...settings, ...patch };
      await api.setSettings(nextSettings);
      useAppStore.setState({ settings: nextSettings });

      // Keep settings.set free of network waits; refreshing after persistence
      // also makes the marketplace list reflect the newly selected source.
      const meta = await api.marketRefresh(true);
      onSourceRefreshed(meta.sourceUrl ?? "");
      showToast(
        t("plugins.marketRefreshed", {
          count: meta.pluginCount,
          defaultValue: `Marketplace refreshed (${meta.pluginCount} plugins)`,
        }),
        { variant: "success" },
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    }
  };

  return { t, source, applySource };
}

/**
 * The source picker. It sits in the page toolbar beside the refresh button:
 * the two are halves of one decision — refresh pulls from whichever catalogue
 * this picks — so a heading of its own only pushed the pair apart.
 */
export function MarketplaceSourceSelect({ settings, onSourceRefreshed }: MarketplaceSourceProps) {
  const { t, source, applySource } = useMarketSource({ settings, onSourceRefreshed });

  return (
    <div className="plugins-market-source">
      <SettingsMenuSelect
        label={t("settings.marketProvider")}
        value={source}
        onChange={(id) =>
          void applySource({
            pluginMarketSource: id as PluginMarketSource,
          })
        }
        options={[
          { id: "official", label: t("settings.marketProviderOfficial") },
          { id: "github", label: t("settings.marketProviderGithub") },
          { id: "mirror", label: t("settings.marketProviderMirror") },
          { id: "custom", label: t("settings.marketProviderCustom") },
        ]}
      />
    </div>
  );
}

/**
 * The custom catalogue address. Only a custom source has anything left to
 * configure, so this stays in the panel and renders for that one choice.
 */
export function MarketplaceCustomSourceRow({
  settings,
  onSourceRefreshed,
}: MarketplaceSourceProps) {
  const { t, source, applySource } = useMarketSource({ settings, onSourceRefreshed });
  const [customUrl, setCustomUrl] = useState(settings.pluginMarketCustomUrl ?? "");

  useEffect(() => {
    setCustomUrl(settings.pluginMarketCustomUrl ?? "");
  }, [settings.pluginMarketCustomUrl]);

  if (source !== "custom") return null;

  const commitCustomUrl = () => {
    const next = customUrl.trim();
    if (next === (settings.pluginMarketCustomUrl ?? "")) return;
    void applySource({ pluginMarketCustomUrl: next });
  };

  return (
    <div className="plugins-market-settings">
      <div className="plugins-market-settings-row">
        <div className="plugins-market-settings-copy">
          <div className="settings-row-title">{t("settings.marketCustomUrl")}</div>
          <div className="settings-row-desc">{t("settings.marketCustomUrlDesc")}</div>
        </div>
        <div className="plugins-market-settings-control">
          <Input
            type="url"
            value={customUrl}
            placeholder={t("settings.marketCustomUrlPlaceholder")}
            aria-label={t("settings.marketCustomUrl")}
            onChange={(event) => setCustomUrl(event.target.value)}
            onBlur={commitCustomUrl}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitCustomUrl();
            }}
          />
        </div>
      </div>
    </div>
  );
}
